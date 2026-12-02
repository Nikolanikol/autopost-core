import { decrypt } from "./crypto";
import { one } from "./db";
import { TtlCache } from "./ttlCache";
import { buildAssetsLiteral, buildMetadataLiteral, type BufferMetadata } from "./bufferRules";

const BUFFER_API_URL = "https://api.buffer.com";

/** Кэш чтения на 60 с: экономит лимиты Buffer Free (150 запросов / 15 мин) и ускоряет календарь. Записи сбрасывают кэш рабочего пространства. */
const readCache = new TtlCache<any>(60_000);
const invalidateBufferCache = (workspaceId: string) => readCache.invalidate(`${workspaceId}:`);

export type BufferService = string;

export type BufferChannel = {
  id: string;
  name: string;
  displayName: string | null;
  service: string;
  organizationId: string;
  isDisconnected: boolean;
  isQueuePaused: boolean;
};

export type BufferOrganization = { id: string; name: string };

export type BufferPostMetric = { type: string; name: string; value: number; unit: string };
export type BufferAggregateMetrics = {
  metrics: BufferPostMetric[];
  metricsUpdatedAt: string | null;
};

export class BufferApiError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

async function apiKey(workspaceId: string, override?: string) {
  if (override?.trim()) return override.trim();
  const row = await one<{ settings: Record<string, any> }>("select settings from workspaces where id=$1", [workspaceId]);
  const encrypted = row?.settings?.buffer?.api_key_enc;
  const key = encrypted ? decrypt(String(encrypted)) : process.env.BUFFER_API_KEY?.trim();
  if (!key) throw new BufferApiError("Buffer API key не настроен: добавьте его в разделе «Каналы»", 503);
  return key;
}

export async function hasBufferApiKey(workspaceId: string) {
  const row = await one<{ settings: Record<string, any> }>("select settings from workspaces where id=$1", [workspaceId]);
  return Boolean(row?.settings?.buffer?.api_key_enc || process.env.BUFFER_API_KEY?.trim());
}

async function graphQL<T>(workspaceId: string, query: string, keyOverride?: string): Promise<T> {
  const key = await apiKey(workspaceId, keyOverride);
  let response: Response;
  try {
    response = await fetch(BUFFER_API_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new BufferApiError(`Не удалось связаться с Buffer API: ${(error as Error).message}`);
  }

  const payload = (await response.json().catch(() => null)) as
    | { data?: T; errors?: { message?: string }[] }
    | null;
  if (!response.ok) throw new BufferApiError(`Buffer API вернул HTTP ${response.status}`);
  if (payload?.errors?.length) {
    throw new BufferApiError(payload.errors.map((error) => error.message || "GraphQL error").join("; "));
  }
  if (!payload?.data) throw new BufferApiError("Buffer API вернул пустой ответ");
  return payload.data;
}

export function listBufferChannels(workspaceId: string, keyOverride?: string): Promise<{ organizations: BufferOrganization[]; channels: BufferChannel[] }> {
  // С чужим ключом (проверка при подключении) кэш не используем.
  if (keyOverride) return fetchBufferChannels(workspaceId, keyOverride);
  return readCache.get(`${workspaceId}:channels`, () => fetchBufferChannels(workspaceId));
}

async function fetchBufferChannels(workspaceId: string, keyOverride?: string): Promise<{ organizations: BufferOrganization[]; channels: BufferChannel[] }> {
  const orgData = await graphQL<{ account: { organizations: BufferOrganization[] } }>(workspaceId, `
    query ListBufferOrganizations {
      account { organizations { id name } }
    }
  `, keyOverride);
  const organizations = orgData.account?.organizations ?? [];
  const channelGroups = await Promise.all(
    organizations.map(async (organization) => {
      const data = await graphQL<{ channels: BufferChannel[] }>(workspaceId, `
        query ListBufferChannels {
          channels(input: { organizationId: ${JSON.stringify(organization.id)} }) {
            id name displayName service organizationId isDisconnected isQueuePaused
          }
        }
      `, keyOverride);
      return data.channels ?? [];
    })
  );
  return { organizations, channels: channelGroups.flat() };
}

/** Сводные показатели отправленных Buffer-постов за период (API может возвращать разные метрики по каналам). */
export async function getBufferAggregatedMetrics(workspaceId: string, input: {
  organizationId: string;
  channelId: string;
  startDateTime: string;
  endDateTime: string;
}): Promise<BufferAggregateMetrics> {
  const data = await graphQL<{ aggregatedPostMetrics: BufferAggregateMetrics }>(workspaceId, `
    query BufferAggregatedPostMetrics {
      aggregatedPostMetrics(input: {
        organizationId: ${graphQLString(input.organizationId)}
        channelIds: [${graphQLString(input.channelId)}]
        startDateTime: ${graphQLString(input.startDateTime)}
        endDateTime: ${graphQLString(input.endDateTime)}
      }) {
        metrics { type name value unit }
        metricsUpdatedAt
      }
    }
  `);
  return data.aggregatedPostMetrics;
}

export type BufferPostAsset = { url: string; kind: "image" | "video"; /** Кадр обложки видео, мс (Instagram, TikTok, Pinterest). */ thumbnailOffsetMs?: number };
export type BufferPostSchedule = "queue" | "now" | { at: string };

function graphQLString(value: string) {
  return JSON.stringify(value);
}

export async function createBufferPost(workspaceId: string, input: {
  channelId: string;
  text: string;
  assets: BufferPostAsset[];
  schedule: BufferPostSchedule;
  /** Параметры площадки канала (YouTube, TikTok); передавать только для сервиса этого канала. */
  metadata?: BufferMetadata;
}) {
  const mode = input.schedule === "queue" ? "addToQueue" : input.schedule === "now" ? "shareNow" : "customScheduled";
  const dueAt = typeof input.schedule === "object" ? `dueAt: ${graphQLString(input.schedule.at)}` : "";
  const assetsInput = buildAssetsLiteral(input.assets);
  const metadataInput = buildMetadataLiteral(input.metadata);

  const data = await graphQL<{
    createPost:
      | { __typename: "PostActionSuccess"; post: { id: string; dueAt: string | null; status: string } }
      | { __typename: "MutationError" | "InvalidInputError"; message: string };
  }>(workspaceId, `
    mutation CreateBufferPost {
      createPost(input: {
        text: ${graphQLString(input.text)}
        channelId: ${graphQLString(input.channelId)}
        schedulingType: automatic
        mode: ${mode}
        ${dueAt}
        ${assetsInput}
        ${metadataInput}
      }) {
        __typename
        ... on PostActionSuccess { post { id dueAt status } }
        ... on MutationError { message }
        ... on InvalidInputError { message }
      }
    }
  `);

  if (data.createPost.__typename !== "PostActionSuccess") {
    throw new BufferApiError(data.createPost.message || "Buffer не принял публикацию", 422);
  }
  invalidateBufferCache(workspaceId);
  return data.createPost.post;
}

/** Отправляет один материал в выбранные каналы, сохраняя частичные ошибки по каждому каналу. */
export async function createBufferPostsForChannels(workspaceId: string, input: {
  channelIds: string[];
  text: string;
  assets: BufferPostAsset[];
  schedule: BufferPostSchedule;
}) {
  const { channels } = await listBufferChannels(workspaceId);
  return Promise.all([...new Set(input.channelIds)].map(async (channelId) => {
    const channel = channels.find((item) => item.id === channelId && !item.isDisconnected);
    if (!channel) return { channel_id: channelId, ok: false as const, error: "Канал Buffer не найден или отключён" };
    if (channel.isQueuePaused) return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false as const, error: "Очередь канала приостановлена" };
    if (["youtube", "tiktok"].includes(channel.service.toLowerCase()) && !input.assets.some((asset) => asset.kind === "video")) {
      return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false as const, error: `${channel.service} требует видео` };
    }
    if (input.assets.some((asset) => !asset.url.startsWith("https://"))) {
      return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false as const, error: "Медиа Buffer должны быть доступны по публичному HTTPS URL" };
    }
    try {
      const post = await createBufferPost(workspaceId, {
        channelId: channel.id,
        text: input.text,
        assets: input.assets,
        schedule: input.schedule,
      });
      return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: true as const, post };
    } catch (error) {
      return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false as const, error: (error as Error).message };
    }
  }));
}

export type BufferScheduledPost = {
  id: string;
  text: string;
  status: string;
  dueAt: string | null;
  channelId: string;
  channel: { id: string; name: string; service: string };
};

/** Запланированные Buffer-публикации — источник событий Buffer в общем календаре. */
export async function listBufferScheduledPosts(workspaceId: string, channelIds: string[]): Promise<BufferScheduledPost[]> {
  if (channelIds.length === 0) return [];
  return readCache.get(`${workspaceId}:posts:${[...channelIds].sort().join(",")}`, () => fetchBufferScheduledPosts(workspaceId, channelIds));
}

async function fetchBufferScheduledPosts(workspaceId: string, channelIds: string[]): Promise<BufferScheduledPost[]> {
  const { organizations } = await listBufferChannels(workspaceId);
  const results = await Promise.all(organizations.map(async (organization) => {
    const ids = channelIds.map(graphQLString).join(", ");
    const data = await graphQL<{
      posts: { edges: { node: BufferScheduledPost }[] };
    }>(workspaceId, `
      query ListScheduledBufferPosts {
        posts(first: 100, input: {
          organizationId: ${graphQLString(organization.id)}
          sort: [{ field: dueAt, direction: asc }]
          filter: { status: [scheduled], channelIds: [${ids}] }
        }) {
          edges { node { id text status dueAt channelId channel { id name service } } }
        }
      }
    `);
    return data.posts.edges.map(({ node }) => node);
  }));
  return results.flat();
}

export async function rescheduleBufferPost(workspaceId: string, postId: string, at: Date) {
  const data = await graphQL<{
    editPost:
      | { __typename: "PostActionSuccess"; post: { id: string; dueAt: string | null; status: string } }
      | { __typename: "MutationError" | "InvalidInputError"; message: string };
  }>(workspaceId, `
    mutation RescheduleBufferPost {
      editPost(input: {
        id: ${graphQLString(postId)}
        mode: customScheduled
        dueAt: ${graphQLString(at.toISOString())}
      }) {
        __typename
        ... on PostActionSuccess { post { id dueAt status } }
        ... on MutationError { message }
        ... on InvalidInputError { message }
      }
    }
  `);
  if (data.editPost.__typename !== "PostActionSuccess") {
    throw new BufferApiError(data.editPost.message || "Buffer не перенёс публикацию", 422);
  }
  invalidateBufferCache(workspaceId);
  return data.editPost.post;
}

export async function deleteBufferPost(workspaceId: string, postId: string) {
  const data = await graphQL<{
    deletePost:
      | { __typename: "DeletePostSuccess"; id: string }
      | { __typename: "MutationError"; message: string };
  }>(workspaceId, `
    mutation DeleteBufferPost {
      deletePost(input: { id: ${graphQLString(postId)} }) {
        __typename
        ... on DeletePostSuccess { id }
        ... on MutationError { message }
      }
    }
  `);
  if (data.deletePost.__typename !== "DeletePostSuccess") {
    throw new BufferApiError(data.deletePost.message || "Buffer не удалил публикацию", 422);
  }
  invalidateBufferCache(workspaceId);
  return data.deletePost.id;
}
