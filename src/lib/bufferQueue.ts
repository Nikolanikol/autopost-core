// Единая отправка в Buffer с отложенной очередью: если в очереди канала нет места (Free: 10),
// пост хранится в buffer_posts со status='pending', а воркер досылает его позже.
import { BufferApiError, BufferRateLimitError, createBufferPost, hasBufferApiKey, listBufferChannels, listBufferScheduledPosts, type BufferPostAsset, type BufferPostSchedule } from "./bufferApi";
import { nextQueueCheck } from "./bufferLimits";
import type { BufferMetadata } from "./bufferRules";
import { bufferRowKey, decideSend, EXPIRED_MESSAGE, isLimitError, pickPending, queueLimit } from "./bufferQueueRules";
import { one, q } from "./db";
import { emit } from "./notify";

export type BufferRow = {
  id: string;
  workspace_id: string;
  channel_id: string;
  service: string;
  text: string;
  assets: BufferPostAsset[];
  metadata: BufferMetadata | null;
  due_at: Date;
  status: "pending" | "sent" | "failed" | "canceled";
  buffer_post_id: string | null;
  error: string | null;
  attempts: number;
  source_post_id: string | null;
  idempotency_key: string | null;
  created_at: Date;
  sent_at: Date | null;
};

export type ScheduleResult = { row: BufferRow; status: BufferRow["status"]; reused: boolean };

/** Сколько мест занято в очереди канала Buffer; null — не удалось узнать. */
export async function occupiedSlots(workspaceId: string, channelId: string): Promise<number | null> {
  try {
    return (await listBufferScheduledPosts(workspaceId, [channelId])).filter((p) => p.channelId === channelId).length;
  } catch {
    return null;
  }
}

/**
 * Ставит пост в канал Buffer. Для времени (`{at}`) учитывает лимит очереди и более ранние pending;
 * для 'now' и 'queue' отправляет напрямую (запись status='sent' всё равно сохраняется).
 * idempotencyKey (уже с id канала — bufferRowKey) защищает от дубля. Ошибки Buffer, кроме лимита, выбрасываются.
 */
export async function scheduleBufferPost(workspaceId: string, input: {
  channel: { id: string; service: string };
  text: string;
  assets: BufferPostAsset[];
  metadata?: BufferMetadata;
  schedule: BufferPostSchedule;
  sourcePostId?: string | null;
  idempotencyKey?: string | null;
}): Promise<ScheduleResult> {
  const key = input.idempotencyKey ?? null;
  const dueAt = typeof input.schedule === "object" ? new Date(input.schedule.at) : new Date();
  const inserted = await one<BufferRow & { fresh: boolean }>(
    `insert into buffer_posts (workspace_id, channel_id, service, text, assets, metadata, due_at, source_post_id, idempotency_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (workspace_id, channel_id, idempotency_key) where idempotency_key is not null
     do update set status=buffer_posts.status
     returning *, (xmax = 0) as fresh`,
    [workspaceId, input.channel.id, input.channel.service, input.text, JSON.stringify(input.assets), input.metadata ? JSON.stringify(input.metadata) : null, dueAt, input.sourcePostId ?? null, key]
  );
  let row: BufferRow = inserted!;
  if (!inserted!.fresh) {
    // Ключ уже использован: возвращаем запись, ничего не создавая. Ошибочную пробуем отправить заново той же строкой.
    if (row.status !== "failed") return { row, status: row.status, reused: true };
    row = (await one<BufferRow>("update buffer_posts set status='pending', error=null, due_at=$2, text=$3, assets=$4, metadata=$5 where id=$1 returning *",
      [row.id, dueAt, input.text, JSON.stringify(input.assets), input.metadata ? JSON.stringify(input.metadata) : null]))!;
  }

  const finish = async (fields: Partial<Pick<BufferRow, "status" | "buffer_post_id" | "error">> & { sent?: boolean }) => {
    const r = await one<BufferRow>(
      `update buffer_posts set status=coalesce($2,status), buffer_post_id=coalesce($3,buffer_post_id), error=$4,
         attempts=attempts+1, sent_at=case when $5 then now() else sent_at end where id=$1 returning *`,
      [row.id, fields.status ?? null, fields.buffer_post_id ?? null, fields.error ?? null, Boolean(fields.sent)]
    );
    row = r!;
  };

  const timed = typeof input.schedule === "object";
  if (timed) {
    const limit = queueLimit();
    const earlier = Number((await one<{ n: string }>(
      "select count(*) as n from buffer_posts where workspace_id=$1 and channel_id=$2 and status='pending' and id<>$3 and due_at<$4",
      [workspaceId, input.channel.id, row.id, dueAt]
    ))!.n);
    const occupied = earlier > 0 ? null : await occupiedSlots(workspaceId, input.channel.id);
    if (decideSend({ occupied, limit, earlierPending: earlier }) === "pending") return { row, status: "pending", reused: false };
  }
  try {
    const post = await createBufferPost(workspaceId, {
      channelId: input.channel.id, text: input.text, assets: input.assets, schedule: input.schedule, metadata: input.metadata,
    });
    await finish({ status: "sent", buffer_post_id: post.id, sent: true });
    return { row, status: "sent", reused: false };
  } catch (e) {
    const message = (e as Error).message;
    // Нет места в очереди канала или исчерпан лимит запросов Buffer: пост ждёт, воркер дошлёт позже.
    if (timed && (isLimitError(message) || e instanceof BufferRateLimitError)) {
      await finish({ error: message });
      return { row, status: "pending", reused: false };
    }
    await finish({ status: "failed", error: message });
    throw e;
  }
}

/** Проверки канала + scheduleBufferPost для нескольких каналов (REST). Результат в формате createBufferPostsForChannels. */
export async function scheduleBufferPostsForChannels(workspaceId: string, input: {
  channels: { id: string; name: string; service: string; isQueuePaused: boolean; isDisconnected: boolean }[];
  channelIds: string[];
  text: string;
  assets: BufferPostAsset[];
  schedule: BufferPostSchedule;
  sourcePostId?: string | null;
  idempotencyKey?: string | null;
}) {
  return Promise.all([...new Set(input.channelIds)].map(async (channelId) => {
    const channel = input.channels.find((c) => c.id === channelId && !c.isDisconnected);
    if (!channel) return { channel_id: channelId, ok: false as const, error: "Канал Buffer не найден или отключён" };
    const base = { channel_id: channel.id, service: channel.service, channel: channel.name };
    if (channel.isQueuePaused) return { ...base, ok: false as const, error: "Очередь канала приостановлена" };
    if (["youtube", "tiktok"].includes(channel.service.toLowerCase()) && !input.assets.some((a) => a.kind === "video"))
      return { ...base, ok: false as const, error: `${channel.service} требует видео` };
    if (input.assets.some((a) => !a.url.startsWith("https://")))
      return { ...base, ok: false as const, error: "Медиа Buffer должны быть доступны по публичному HTTPS URL" };
    try {
      const r = await scheduleBufferPost(workspaceId, {
        channel, text: input.text, assets: input.assets, schedule: input.schedule,
        sourcePostId: input.sourcePostId, idempotencyKey: bufferRowKey(input.idempotencyKey, channel.id),
      });
      return { ...base, ok: true as const, status: r.status, row_id: r.row.id, post: r.row.buffer_post_id ? { id: r.row.buffer_post_id } : null };
    } catch (e) {
      return { ...base, ok: false as const, error: e instanceof BufferApiError || e instanceof Error ? e.message : String(e) };
    }
  }));
}

const MAX_SEND_ATTEMPTS = 3;

/**
 * Когда снова спрашивать Buffer об очереди канала (`${workspace}:${channel}` → мс). Место освобождается, когда выходит
 * ближайший запланированный пост, поэтому раньше этого Buffer не трогаем (раньше проверка шла каждые 5 минут —
 * около 860 запросов в сутки при лимите 600). После перезапуска воркера — одна проверка сразу.
 */
const nextCheckAt = new Map<string, number>();

/** Проход воркера: досылает pending в Buffer по мере освобождения мест, просроченные помечает ошибкой и уведомляет. */
export async function topUpBufferQueues(now = new Date()) {
  const workspaces = await q<{ workspace_id: string }>("select distinct workspace_id from buffer_posts where status='pending'");
  const summary = { sent: 0, expired: 0, failed: 0, waiting: 0 };
  const nowMs = now.getTime();
  for (const { workspace_id: ws } of workspaces) {
    try {
      if (!(await hasBufferApiKey(ws))) continue;
      // Строки моложе 2 минут может ещё отправлять сам вызов create_post.
      const rows = await q<BufferRow>("select * from buffer_posts where workspace_id=$1 and status='pending' and created_at < now() - interval '2 minutes' order by due_at, created_at", [ws]);
      if (!rows.length) continue;
      // Имена каналов нужны только для уведомлений — берём из кэша и только когда понадобятся.
      let names: Map<string, string> | null = null;
      const nameOf = async (channelId: string) => {
        if (!names) {
          try {
            names = new Map((await listBufferChannels(ws)).channels.map((c) => [c.id, c.displayName || c.name]));
          } catch {
            names = new Map();
          }
        }
        return names.get(channelId) ?? channelId;
      };
      const fail = async (r: BufferRow, error: string) => {
        await q("update buffer_posts set status='failed', error=$2, attempts=attempts+1 where id=$1 and status='pending'", [r.id, error]);
        await emit(ws, "post.failed", { platform: r.service, username: await nameOf(r.channel_id), error }).catch((e) => console.error("[buffer queue notify]", e?.message ?? e));
      };

      const channelIds = [...new Set(rows.map((r) => r.channel_id))];
      const checkKey = (id: string) => `${ws}:${id}`;
      const due = channelIds.filter((id) => (nextCheckAt.get(checkKey(id)) ?? 0) <= nowMs);
      const free: Record<string, number> = {};
      const limit = queueLimit();
      let scheduled: Awaited<ReturnType<typeof listBufferScheduledPosts>> | null = null;
      if (due.length) {
        try {
          // Свежие данные (не старше минуты) и без подстановки старых: по ним решаем, сколько мест свободно.
          // Один запрос приносит все каналы — дальше данные используем для каждого канала с pending, а не только для due.
          scheduled = await listBufferScheduledPosts(ws, channelIds, { maxAgeMs: 60_000, allowStale: false });
        } catch (e) {
          const retryAt = e instanceof BufferRateLimitError ? e.until.getTime() : nowMs + 15 * 60_000;
          for (const id of channelIds) nextCheckAt.set(checkKey(id), retryAt);
          console.error(`📤 Buffer ${ws}: не удалось получить очередь: ${(e as Error).message}`);
        }
      }
      // Если сейчас не проверяли, каналы считаем полными: отправлять нечего, но просроченные отметим.
      for (const id of channelIds) free[id] = scheduled ? Math.max(0, limit - scheduled.filter((p) => p.channelId === id).length) : 0;

      const { send, expired } = pickPending(rows, free, now);
      for (const r of expired) {
        await fail(r, EXPIRED_MESSAGE);
        summary.expired++;
        console.log(`📤 Buffer ${r.service} ${r.channel_id}: пост ${r.id} просрочен`);
      }
      const blocked = new Set<string>();
      const sentDue = new Map<string, number[]>();
      let rateLimited = false;
      for (const r of send) {
        if (rateLimited) break;
        if (blocked.has(r.channel_id)) continue;
        const row = rows.find((x) => x.id === r.id)!;
        try {
          const post = await createBufferPost(ws, {
            channelId: row.channel_id, text: row.text, assets: row.assets, schedule: { at: new Date(row.due_at).toISOString() }, metadata: row.metadata ?? undefined,
          });
          await q("update buffer_posts set status='sent', buffer_post_id=$2, error=null, attempts=attempts+1, sent_at=now() where id=$1 and status='pending'", [row.id, post.id]);
          sentDue.set(row.channel_id, [...(sentDue.get(row.channel_id) ?? []), new Date(row.due_at).getTime()]);
          summary.sent++;
          console.log(`📤 Buffer ${row.service} ${row.channel_id}: отправлен пост ${row.id} → ${post.id}`);
        } catch (e) {
          const message = (e as Error).message;
          if (e instanceof BufferRateLimitError) {
            // Лимит запросов, а не ошибка поста: попытку не засчитываем, ждём, пока Buffer разрешит.
            rateLimited = true;
            for (const id of channelIds) nextCheckAt.set(checkKey(id), e.until.getTime());
            await q("update buffer_posts set error=$2 where id=$1", [row.id, message]);
          } else if (isLimitError(message)) {
            blocked.add(row.channel_id);
            await q("update buffer_posts set error=$2 where id=$1", [row.id, message]);
          } else if (row.attempts + 1 >= MAX_SEND_ATTEMPTS) {
            await fail(row, message);
            summary.failed++;
          } else {
            await q("update buffer_posts set error=$2, attempts=attempts+1 where id=$1", [row.id, message]);
          }
          console.error(`📤 Buffer ${row.service} ${row.channel_id}: пост ${row.id}: ${message}`);
        }
      }
      // Следующая проверка каждого канала — когда в нём выйдет ближайший пост.
      if (scheduled && !rateLimited) {
        for (const id of channelIds) {
          const dues = [
            ...scheduled.filter((p) => p.channelId === id && p.dueAt).map((p) => Date.parse(p.dueAt!)),
            ...(sentDue.get(id) ?? []),
          ].filter(Number.isFinite);
          nextCheckAt.set(checkKey(id), nextQueueCheck(dues, nowMs));
        }
      }
      summary.waiting += rows.length - send.length - expired.length;
    } catch (e) {
      console.error(`📤 Buffer ${ws}: ${(e as Error).message}`);
    }
  }
  return summary;
}
