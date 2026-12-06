// YouTube Data API v3: только комментарии канала — чтение, ответ, скрытие на проверку.
// Ролики на YouTube публикуются через Buffer, поэтому публикация здесь намеренно не работает.
// Квота проекта Google по умолчанию — 10 000 единиц в сутки (обнуляется в полночь по тихоокеанскому времени):
// страница списка комментариев стоит 1 единицу, ответ и смена статуса — по 50.
import {
  PlatformError,
  type CommentItem,
  type ErrorClass,
  type Issue,
  type PollResult,
  type Publisher,
} from "./types";

export const YT_API = "https://www.googleapis.com/youtube/v3";

/** Ошибка YouTube: reason из error.errors[0].reason (quotaExceeded, commentsDisabled, forbidden …). */
export class YouTubeError extends PlatformError {
  constructor(message: string, status: number, public reason: string) {
    super(message, status, undefined, undefined, status === 0 || status >= 500);
  }
}

/** Понятные причины вместо английских сообщений API. */
const REASONS: Record<string, string> = {
  quotaExceeded: "исчерпан дневной лимит YouTube API, он обнулится в полночь по тихоокеанскому времени",
  rateLimitExceeded: "слишком много запросов подряд, повторите через минуту",
  userRateLimitExceeded: "слишком много запросов подряд, повторите через минуту",
  commentsDisabled: "комментарии под этим видео выключены",
  commentNotFound: "комментарий не найден: скорее всего, его удалили",
  parentCommentNotFound: "комментарий не найден: скорее всего, его удалили",
  parentCommentIsPrivate: "отвечать на этот комментарий нельзя",
  commentTextTooLong: "ответ слишком длинный",
  processingFailure: "YouTube не смог обработать запрос, попробуйте ещё раз",
  insufficientPermissions: "у подключения нет прав на комментарии, переподключите YouTube",
  forbidden: "YouTube не разрешает это действие этому каналу",
  ineligibleAccount: "этот аккаунт Google не может писать комментарии от имени канала",
};

export async function ytApi<T = any>(
  token: string,
  method: "GET" | "POST",
  path: string,
  params: Record<string, string>,
  body?: unknown
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${YT_API}/${path}?${new URLSearchParams(params)}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new YouTubeError(`YouTube: сеть: ${(e as Error).message}`, 0, "network");
  }
  // Смена статуса комментария отвечает пустым телом.
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason: string = data?.error?.errors?.[0]?.reason ?? data?.error?.status ?? "http_error";
    throw new YouTubeError(`YouTube: ${REASONS[reason] ?? data?.error?.message ?? `HTTP ${res.status}`}`, res.status, reason);
  }
  return data as T;
}

/* ── Разбор ответов API (чистые функции, покрыты тестами) ── */

export type YtComment = {
  id: string;
  snippet?: {
    authorDisplayName?: string;
    authorChannelId?: { value?: string };
    textDisplay?: string;
    textOriginal?: string;
    publishedAt?: string;
    moderationStatus?: string;
    parentId?: string;
    videoId?: string;
  };
};
export type YtThread = {
  id: string;
  snippet?: { videoId?: string; topLevelComment?: YtComment; totalReplyCount?: number };
  replies?: { comments?: YtComment[] };
};

export const videoUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`;

/** Ник без @: в ядре ники хранятся без него (@ подставляется при показе и в упоминаниях). */
const nick = (s?: string | null) => (s ? s.trim().replace(/^@/, "") || null : null);

/** Исходный текст отдаётся не всегда (только автору), поэтому запасной — textDisplay в формате plainText. */
const textOf = (c: YtComment) => c.snippet?.textOriginal || c.snippet?.textDisplay || "";

/** Не виден зрителям: ждёт проверки (YouTube придержал сам или мы скрыли). У опубликованных статуса в ответе нет. */
const held = (c: YtComment) => Boolean(c.snippet?.moderationStatus && c.snippet.moderationStatus !== "published");

export function mapReply(c: YtComment): CommentItem["replies"][number] {
  return {
    id: c.id,
    username: nick(c.snippet?.authorDisplayName),
    from_id: c.snippet?.authorChannelId?.value ?? null,
    text: textOf(c),
    timestamp: c.snippet?.publishedAt ?? null,
    hidden: held(c),
  };
}

export function mapThread(t: YtThread): CommentItem | null {
  const top = t.snippet?.topLevelComment;
  const videoId = t.snippet?.videoId ?? top?.snippet?.videoId;
  if (!top?.id || !videoId) return null;
  return {
    external_id: top.id,
    media_id: videoId,
    media_permalink: videoUrl(videoId),
    parent_id: null,
    username: nick(top.snippet?.authorDisplayName),
    from_id: top.snippet?.authorChannelId?.value ?? null,
    text: textOf(top),
    timestamp: top.snippet?.publishedAt ?? null,
    hidden: held(top),
    replies: (t.replies?.comments ?? []).map(mapReply),
  };
}

const byTime = (a: { timestamp: string | null }, b: { timestamp: string | null }) => (a.timestamp ?? "").localeCompare(b.timestamp ?? "");

/**
 * Склейка опубликованных веток и веток на проверке. Ветка попадает в список «на проверке», если там ждёт
 * хотя бы один комментарий, поэтому одна и та же ветка может прийти дважды: ответы объединяем по id,
 * отметка «на проверке» побеждает.
 */
export function mergeThreads(published: CommentItem[], heldList: CommentItem[]): CommentItem[] {
  const byId = new Map(published.map((c) => [c.external_id, c]));
  for (const h of heldList) {
    const p = byId.get(h.external_id);
    if (!p) {
      byId.set(h.external_id, h);
      continue;
    }
    const replies = new Map(p.replies.map((r) => [r.id, r]));
    for (const r of h.replies) if (r.hidden || !replies.has(r.id)) replies.set(r.id, r);
    byId.set(h.external_id, { ...p, hidden: p.hidden || h.hidden, replies: [...replies.values()].sort(byTime) });
  }
  return [...byId.values()];
}

/** Последняя активность в ветке: сам комментарий или самый свежий ответ. */
export function lastActivity(c: CommentItem): number {
  return Math.max(...[c.timestamp, ...c.replies.map((r) => r.timestamp)].map((t) => (t ? new Date(t).getTime() : 0)));
}

/* ── Канал ── */

export async function myChannel(token: string): Promise<{ id: string; title: string; handle: string | null }> {
  const r = await ytApi<{ items?: { id: string; snippet?: { title?: string; customUrl?: string } }[] }>(token, "GET", "channels", {
    part: "snippet",
    mine: "true",
  });
  const ch = r.items?.[0];
  if (!ch) throw new YouTubeError("У этого аккаунта Google нет канала YouTube. При входе выберите аккаунт канала", 404, "no_channel");
  return { id: ch.id, title: ch.snippet?.title ?? ch.id, handle: nick(ch.snippet?.customUrl) };
}

/* ── Ограничения одного опроса: квота уходит на страницы списка, а не на число комментариев. ── */

const THREAD_PAGES = 10; // до 1000 веток за опрос
const HELD_PAGES = 3;
const MORE_REPLIES_THREADS = 20; // веток с длинными ответами, которые дочитываем за опрос
const REPLY_PAGES = 5;

async function threadsPage(token: string, channelId: string, extra: Record<string, string>, pageToken?: string) {
  return ytApi<{ items?: YtThread[]; nextPageToken?: string }>(token, "GET", "commentThreads", {
    part: "snippet,replies",
    allThreadsRelatedToChannelId: channelId,
    maxResults: "100",
    order: "time",
    textFormat: "plainText",
    ...extra,
    ...(pageToken ? { pageToken } : {}),
  });
}

/** Ветки канала новее `since`, страница за страницей (свежие сверху). */
async function recentThreads(token: string, channelId: string, since: number, extra: Record<string, string>, maxPages: number) {
  const out: YtThread[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const r = await threadsPage(token, channelId, extra, pageToken);
    let older = false;
    for (const t of r.items ?? []) {
      const c = mapThread(t);
      if (!c) continue;
      if (c.timestamp && new Date(c.timestamp).getTime() < since) older = true;
      if (lastActivity(c) >= since) out.push(t);
    }
    pageToken = r.nextPageToken;
    if (!pageToken || older) break;
  }
  return out;
}

/** В ветке приходит не больше 5 ответов: остальные дочитываем отдельно (опубликованные; ждущие проверки придут списком на проверке). */
async function allReplies(token: string, parentId: string): Promise<YtComment[]> {
  const out: YtComment[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < REPLY_PAGES; page++) {
    const r = await ytApi<{ items?: YtComment[]; nextPageToken?: string }>(token, "GET", "comments", {
      part: "snippet",
      parentId,
      maxResults: "100",
      textFormat: "plainText",
      ...(pageToken ? { pageToken } : {}),
    });
    out.push(...(r.items ?? []));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

const NOT_FOR_POSTING = "YouTube-аккаунт подключён только для комментариев: ролики на YouTube публикуются через Buffer (buffer_channels)";

export const youtube: Publisher = {
  platform: "youtube",

  validate(): Issue[] {
    return [{ level: "error", message: NOT_FOR_POSTING }];
  },

  async start(): Promise<{ containerId: string | null }> {
    throw new YouTubeError(NOT_FOR_POSTING, 400, "not_supported");
  },

  async poll(): Promise<PollResult> {
    return { state: "error", message: NOT_FOR_POSTING };
  },

  async finish(): Promise<{ externalId: string; permalink: string | null }> {
    throw new YouTubeError(NOT_FOR_POSTING, 400, "not_supported");
  },

  classifyError(e): ErrorClass {
    if (!(e instanceof YouTubeError)) return "retry";
    if (e.status === 401 || ["invalid_grant", "authError", "insufficientPermissions"].includes(e.reason)) return "reauth";
    if (["quotaExceeded", "rateLimitExceeded", "userRateLimitExceeded"].includes(e.reason) || e.status === 429) return "rate_limit";
    if (e.isTransient || e.reason === "processingFailure") return "retry";
    return "fatal";
  },

  async verifyAccount(externalId, token) {
    const ch = await myChannel(token);
    if (externalId && ch.id !== externalId) throw new YouTubeError(`Токен от другого канала (${ch.title})`, 400, "wrong_channel");
    return { username: ch.handle ?? ch.title };
  },

  async listRecentComments(channelId, token, { sinceDays }) {
    const since = Date.now() - sinceDays * 86400e3;
    const published = await recentThreads(token, channelId, since, {}, THREAD_PAGES);
    // Длинные ветки: дочитываем ответы, которых не хватает (ограничено, чтобы опрос не съедал квоту).
    let more = 0;
    for (const t of published) {
      const total = t.snippet?.totalReplyCount ?? 0;
      if (total <= (t.replies?.comments?.length ?? 0) || more >= MORE_REPLIES_THREADS) continue;
      more++;
      t.replies = { comments: await allReplies(token, t.snippet!.topLevelComment!.id) };
    }
    // Придержанные YouTube (и скрытые нами) обычным запросом не приходят — их видит только владелец.
    const heldThreads = await recentThreads(token, channelId, since, { moderationStatus: "heldForReview" }, HELD_PAGES);
    const map = (list: YtThread[]) => list.map(mapThread).filter((c): c is CommentItem => c !== null);
    return mergeThreads(map(published), map(heldThreads));
  },

  async replyToComment(commentId, text, token) {
    // YouTube держит один уровень ответов: commentId — всегда комментарий верхнего уровня (ядро так и передаёт).
    const r = await ytApi<{ id: string }>(token, "POST", "comments", { part: "snippet" }, { snippet: { parentId: commentId, textOriginal: text } });
    return { id: r.id };
  },

  async hideComment(commentId, hide, token) {
    // «Скрыть» = отправить на проверку: зрители не видят, а вернуть можно. Статус rejected обратно не возвращается.
    await ytApi(token, "POST", "comments/setModerationStatus", { id: commentId, moderationStatus: hide ? "heldForReview" : "published" });
  },
};
