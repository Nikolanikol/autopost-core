import { decrypt } from "./crypto";
import { one, q } from "./db";
import { TtlCache } from "./ttlCache";
import { buildAssetsLiteral, buildMetadataLiteral, type BufferMetadata } from "./bufferRules";
import { parseRateLimit, readBlockedBy, retryAfterMs, waitText, windowLabel, type LimitWindow } from "./bufferLimits";

const BUFFER_API_URL = "https://api.buffer.com";

/*
 * Бережём лимиты Buffer: Free — 150 запросов за 15 минут и 600 за сутки на весь аккаунт (все ключи и MCP-подключения вместе).
 * - Чтения кэшируются в таблице buffer_cache, общей для web и воркера: каналы 15 мин, очередь 5 мин, метрики 1 ч.
 * - Если Buffer ответил ошибкой, отдаём последние удачные данные; bufferReadIssue говорит, от какого они времени.
 * - После 429 в Buffer не ходим до Retry-After. Когда в окне остаётся только резерв, чтения откладываем: он для публикаций.
 */
const CHANNELS_TTL_MS = 15 * 60_000;
const POSTS_TTL_MS = 5 * 60_000;
const METRICS_TTL_MS = 60 * 60_000;
const DEFAULT_BLOCK_MS = 15 * 60_000;

/** Одновременные одинаковые чтения делят один запрос. */
const inflight = new TtlCache<any>(2_000);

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

/** Лимит запросов Buffer: исчерпан (429) или остался только резерв для публикаций. `until` — когда можно снова. */
export class BufferRateLimitError extends BufferApiError {
  constructor(message: string, public until: Date) {
    super(message, 429);
  }
}

/* ── Лимиты: что Buffer сообщил в заголовках последнего ответа (свои в каждом процессе; 429 квоту не тратит) ── */

type LimitState = { windows: LimitWindow[]; blockedUntil: number; blockedBy: string | null };
const limits = new Map<string, LimitState>();

function limitState(workspaceId: string) {
  let st = limits.get(workspaceId);
  if (!st) limits.set(workspaceId, (st = { windows: [], blockedUntil: 0, blockedBy: null }));
  return st;
}

function exhaustedMessage(windows: LimitWindow[], windowName: string | null, until: number, now: number) {
  const w = windows.find((x) => x.name === windowName) ?? null;
  const label = windowLabel(w ?? windowName);
  const quota = w?.quota ? ` (${w.quota} запросов)` : "";
  return `исчерпан ${label ? label + " " : ""}лимит Buffer API${quota}, снова можно через ${waitText(until - now)}`;
}

/** Перед запросом: после 429 ждём до Retry-After; чтения не тратят последний резерв окна. */
function checkLimits(workspaceId: string, write: boolean, now = Date.now()) {
  const st = limits.get(workspaceId);
  if (!st) return;
  if (st.blockedUntil > now) throw new BufferRateLimitError(exhaustedMessage(st.windows, st.blockedBy, st.blockedUntil, now), new Date(st.blockedUntil));
  if (write) return;
  const w = readBlockedBy(st.windows, now);
  if (w) {
    const left = w.quota ? `осталось ${w.remaining} из ${w.quota}` : `осталось ${w.remaining}`;
    throw new BufferRateLimitError(
      `${windowLabel(w)} лимит Buffer API почти исчерпан (${left}): чтение отложено на ${waitText(w.resetAt - now)}, запросы оставлены для публикаций`,
      new Date(w.resetAt)
    );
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

type Call = { keyOverride?: string; write?: boolean };

async function graphQL<T>(workspaceId: string, query: string, call: Call = {}): Promise<T> {
  // С чужим ключом (проверка при подключении) лимиты этого рабочего пространства не учитываем.
  const tracked = !call.keyOverride;
  if (tracked) checkLimits(workspaceId, Boolean(call.write));
  const key = await apiKey(workspaceId, call.keyOverride);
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

  const now = Date.now();
  const windows = parseRateLimit(response.headers.get("ratelimit"), response.headers.get("ratelimit-policy"), now);
  if (tracked && windows.length) limitState(workspaceId).windows = windows;

  const payload = (await response.json().catch(() => null)) as
    | { data?: T; errors?: { message?: string; extensions?: { code?: string; window?: string } }[] }
    | null;
  if (response.status === 429) {
    const windowName = payload?.errors?.find((e) => e.extensions?.window)?.extensions?.window ?? null;
    const until = now + (retryAfterMs(response.headers.get("retry-after"), now) ?? DEFAULT_BLOCK_MS);
    if (tracked) Object.assign(limitState(workspaceId), { blockedUntil: until, blockedBy: windowName });
    console.warn(`[buffer] 429: окно ${windowName ?? "?"}, ждём до ${new Date(until).toISOString()}`);
    throw new BufferRateLimitError(exhaustedMessage(windows, windowName, until, now), new Date(until));
  }
  if (!response.ok) throw new BufferApiError(`Buffer API вернул HTTP ${response.status}`);
  if (payload?.errors?.length) {
    throw new BufferApiError(payload.errors.map((error) => error.message || "GraphQL error").join("; "));
  }
  if (!payload?.data) throw new BufferApiError("Buffer API вернул пустой ответ");
  return payload.data;
}

/* ── Кэш чтений в базе ── */

type ReadIssue = { message: string; dataAt: Date };
const readIssues = new Map<string, Map<string, ReadIssue>>();

function setIssue(workspaceId: string, key: string, issue: ReadIssue | null) {
  let m = readIssues.get(workspaceId);
  if (!m) readIssues.set(workspaceId, (m = new Map()));
  if (issue) m.set(key, issue);
  else m.delete(key);
}

/**
 * Почему показаны не свежие данные Buffer: последняя ошибка чтения и время данных из кэша (самых старых среди keys).
 * null — данные свежие.
 */
export function bufferReadIssue(workspaceId: string, keys: string[] = ["channels", "posts"]): ReadIssue | null {
  const m = readIssues.get(workspaceId);
  if (!m) return null;
  const found = keys.map((k) => m.get(k)).filter((x): x is ReadIssue => Boolean(x));
  return found.sort((a, b) => a.dataAt.getTime() - b.dataAt.getTime())[0] ?? null;
}

async function cachedRead<T>(workspaceId: string, key: string, opts: { ttlMs: number; allowStale?: boolean }, load: () => Promise<T>): Promise<T> {
  const allowStale = opts.allowStale ?? true;
  return inflight.get(`${workspaceId}:${key}:${opts.ttlMs}:${allowStale}`, async () => {
    const row = await one<{ data: T; fetched_at: Date; expired: boolean }>(
      "select data, fetched_at, expired from buffer_cache where workspace_id=$1 and key=$2",
      [workspaceId, key]
    );
    if (row && !row.expired && Date.now() - new Date(row.fetched_at).getTime() < opts.ttlMs) {
      setIssue(workspaceId, key, null);
      return row.data;
    }
    try {
      const data = await load();
      await q(
        `insert into buffer_cache (workspace_id, key, data, fetched_at, expired) values ($1,$2,$3,now(),false)
         on conflict (workspace_id, key) do update set data=excluded.data, fetched_at=excluded.fetched_at, expired=false`,
        [workspaceId, key, JSON.stringify(data)]
      );
      setIssue(workspaceId, key, null);
      return data;
    } catch (e) {
      if (allowStale && row && e instanceof BufferApiError) {
        setIssue(workspaceId, key, { message: e.message, dataAt: new Date(row.fetched_at) });
        return row.data;
      }
      throw e;
    }
  });
}

/** После записи в Buffer очередь перечитываем при следующем обращении; прежние данные остаются запасными. */
async function expirePosts(workspaceId: string) {
  inflight.invalidate(`${workspaceId}:posts:`);
  await q("update buffer_cache set expired=true where workspace_id=$1 and key='posts'", [workspaceId]);
}

/** Новый ключ или отключение Buffer: кэш и лимиты прежнего аккаунта больше не нужны. */
export async function clearBufferCache(workspaceId: string) {
  inflight.invalidate(`${workspaceId}:`);
  limits.delete(workspaceId);
  readIssues.delete(workspaceId);
  await q("delete from buffer_cache where workspace_id=$1", [workspaceId]);
}

/** Организации и каналы Buffer (кэш 15 мин; maxAgeMs — потребовать свежее, например на странице «Каналы»). */
export function listBufferChannels(
  workspaceId: string,
  keyOverride?: string,
  opts: { maxAgeMs?: number } = {}
): Promise<{ organizations: BufferOrganization[]; channels: BufferChannel[] }> {
  // С чужим ключом (проверка при подключении) кэш не используем.
  if (keyOverride) return fetchBufferChannels(workspaceId, keyOverride);
  return cachedRead(workspaceId, "channels", { ttlMs: opts.maxAgeMs ?? CHANNELS_TTL_MS }, () => fetchBufferChannels(workspaceId));
}

async function fetchBufferChannels(workspaceId: string, keyOverride?: string): Promise<{ organizations: BufferOrganization[]; channels: BufferChannel[] }> {
  const orgData = await graphQL<{ account: { organizations: BufferOrganization[] } }>(workspaceId, `
    query ListBufferOrganizations {
      account { organizations { id name } }
    }
  `, { keyOverride });
  const organizations = orgData.account?.organizations ?? [];
  const channelGroups = await Promise.all(
    organizations.map(async (organization) => {
      const data = await graphQL<{ channels: BufferChannel[] }>(workspaceId, `
        query ListBufferChannels {
          channels(input: { organizationId: ${JSON.stringify(organization.id)} }) {
            id name displayName service organizationId isDisconnected isQueuePaused
          }
        }
      `, { keyOverride });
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
  // Buffer обновляет метрики примерно раз в сутки — часового кэша хватает. Старые периоды подчищаем.
  const key = `metrics:${input.channelId}:${input.startDateTime}:${input.endDateTime}`;
  return cachedRead(workspaceId, key, { ttlMs: METRICS_TTL_MS }, async () => {
    const metrics = await fetchBufferAggregatedMetrics(workspaceId, input);
    await q("delete from buffer_cache where workspace_id=$1 and key like 'metrics:%' and fetched_at < now() - interval '3 days'", [workspaceId]);
    return metrics;
  });
}

async function fetchBufferAggregatedMetrics(workspaceId: string, input: {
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
  `, { write: true });

  if (data.createPost.__typename !== "PostActionSuccess") {
    throw new BufferApiError(data.createPost.message || "Buffer не принял публикацию", 422);
  }
  await expirePosts(workspaceId);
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

/**
 * Запланированные Buffer-публикации — источник событий Buffer в общем календаре и занятости очереди.
 * Одна выборка на все каналы (кэш 5 мин), фильтр по channelIds — уже из неё.
 * maxAgeMs — потребовать свежее; allowStale=false — при ошибке не подставлять старые данные (воркеру они вредны).
 */
export async function listBufferScheduledPosts(
  workspaceId: string,
  channelIds: string[],
  opts: { maxAgeMs?: number; allowStale?: boolean } = {}
): Promise<BufferScheduledPost[]> {
  if (channelIds.length === 0) return [];
  const all = await cachedRead(workspaceId, "posts", { ttlMs: opts.maxAgeMs ?? POSTS_TTL_MS, allowStale: opts.allowStale }, () =>
    fetchBufferScheduledPosts(workspaceId)
  );
  const want = new Set(channelIds);
  return all.filter((p) => want.has(p.channelId));
}

async function fetchBufferScheduledPosts(workspaceId: string): Promise<BufferScheduledPost[]> {
  const { organizations, channels } = await listBufferChannels(workspaceId);
  const results = await Promise.all(organizations.map(async (organization) => {
    const ids = channels.filter((c) => c.organizationId === organization.id && !c.isDisconnected).map((c) => graphQLString(c.id));
    if (!ids.length) return [];
    const data = await graphQL<{
      posts: { edges: { node: BufferScheduledPost }[] };
    }>(workspaceId, `
      query ListScheduledBufferPosts {
        posts(first: 100, input: {
          organizationId: ${graphQLString(organization.id)}
          sort: [{ field: dueAt, direction: asc }]
          filter: { status: [scheduled], channelIds: [${ids.join(", ")}] }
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
  `, { write: true });
  if (data.editPost.__typename !== "PostActionSuccess") {
    throw new BufferApiError(data.editPost.message || "Buffer не перенёс публикацию", 422);
  }
  await expirePosts(workspaceId);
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
  `, { write: true });
  if (data.deletePost.__typename !== "DeletePostSuccess") {
    throw new BufferApiError(data.deletePost.message || "Buffer не удалил публикацию", 422);
  }
  await expirePosts(workspaceId);
  return data.deletePost.id;
}
