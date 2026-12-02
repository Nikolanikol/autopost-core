// Чистые правила отложенной очереди Buffer: без БД и сети, покрыты тестами (bufferQueueRules.test.ts).

export const DEFAULT_QUEUE_LIMIT = 10;
/** Воркер не досылает пост, до выхода которого осталось меньше этого времени. */
export const MIN_LEAD_MS = 10 * 60_000;

export function queueLimit(env: string | undefined = process.env.BUFFER_QUEUE_LIMIT) {
  const n = Number(env);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_QUEUE_LIMIT;
}

/** Ключ строки: один ключ вызова create_post на каждый канал отдельно. */
export function bufferRowKey(idempotencyKey: string | null | undefined, channelId: string) {
  const k = idempotencyKey?.trim();
  return k ? `${k}:${channelId}` : null;
}

/** Buffer отказал из-за лимита очереди (формулировка зависит от плана и версии API). */
export function isLimitError(message: string | null | undefined) {
  return /\blimit(s|ed)?\b|too many (scheduled )?posts|queue (is )?full|maximum number/i.test(message ?? "");
}

/** Отправлять сразу или откладывать. occupied = null — занятость неизвестна (список не получен): пробуем отправить. */
export function decideSend(opts: { occupied: number | null; limit: number; earlierPending: number }): "send" | "pending" {
  if (opts.earlierPending > 0) return "pending";
  if (opts.occupied != null && opts.occupied >= opts.limit) return "pending";
  return "send";
}

export type PendingRow = { id: string; channel_id: string; due_at: Date | string };

/**
 * Что делает воркер: по каждому каналу самые ранние pending с запасом по времени — в Buffer
 * (не больше свободных мест), просроченные — в ошибку. Слишком близкие по времени остаются ждать.
 */
export function pickPending<T extends PendingRow>(
  rows: T[],
  free: Record<string, number>,
  now: Date,
  leadMs = MIN_LEAD_MS,
): { send: T[]; expired: T[] } {
  const t = (r: T) => new Date(r.due_at).getTime();
  const sorted = [...rows].sort((a, b) => t(a) - t(b));
  const left = { ...free };
  const send: T[] = [];
  const expired: T[] = [];
  for (const r of sorted) {
    if (t(r) <= now.getTime()) {
      expired.push(r);
      continue;
    }
    if (t(r) <= now.getTime() + leadMs) continue;
    if ((left[r.channel_id] ?? 0) > 0) {
      left[r.channel_id]--;
      send.push(r);
    }
  }
  return { send, expired };
}

export const EXPIRED_MESSAGE = "не отправлено: очередь Buffer была заполнена до времени публикации";
export const PENDING_NOTE = "отложен: в очереди Buffer нет места, воркер отправит, когда освободится";
