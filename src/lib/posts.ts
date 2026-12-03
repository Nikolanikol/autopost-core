import { z } from "zod";
import { one, q, tx } from "./db";
import { enqueueTarget } from "./queue";
import { registerMediaUrl } from "./media";
import { nextFreeSlot } from "./slots";
import { publisherFor, type Issue, type MediaItem } from "@/publishers";

export const CreatePostSchema = z
  .object({
    caption: z.string().max(2200).default(""),
    media_ids: z.array(z.string().uuid()).default([]),
    media_urls: z.array(z.string().url()).default([]),
    targets: z
      .array(
        z.object({
          account_id: z.string().uuid(),
          caption: z.string().max(2200).optional(),
          options: z.record(z.unknown()).default({}),
        })
      )
      .min(1),
    schedule: z
      .union([z.literal("now"), z.literal("next_slot"), z.string().datetime({ offset: true })])
      .default("now"),
    idempotency_key: z.string().max(200).optional(),
  })
  .refine((v) => v.media_ids.length + v.media_urls.length > 0, { message: "Нужно хотя бы одно медиа" });

export type CreatePostInput = z.input<typeof CreatePostSchema>;

export class ValidationError extends Error {
  constructor(public issues: (Issue & { target?: string })[]) {
    super(issues.map((i) => i.message).join("; "));
  }
}

export async function createPost(workspaceId: string, raw: CreatePostInput, source: "ui" | "api" | "generator") {
  const input = CreatePostSchema.parse(raw);

  if (input.idempotency_key) {
    const existing = await one<{ id: string }>(
      "select id from posts where workspace_id=$1 and idempotency_key=$2",
      [workspaceId, input.idempotency_key]
    );
    if (existing) return { post: await getPost(existing.id), created: false };
  }

  const mediaIds = [...input.media_ids];
  for (const url of input.media_urls) {
    try {
      mediaIds.push((await registerMediaUrl(workspaceId, url))!.id);
    } catch (e) {
      throw new ValidationError([{ level: "error", message: `Медиа ${url}: ${(e as Error).message}` }]);
    }
  }
  const media = await q<MediaItem>("select * from media where workspace_id=$1 and id = any($2)", [workspaceId, mediaIds]);
  if (media.length !== mediaIds.length) throw new ValidationError([{ level: "error", message: "Медиа не найдено" }]);
  const ordered = mediaIds.map((id) => media.find((m) => m.id === id)!);

  const accounts = await q<{ id: string; platform: string; username: string; status: string }>(
    "select id, platform, username, status from social_accounts where workspace_id=$1 and id = any($2)",
    [workspaceId, input.targets.map((t) => t.account_id)]
  );
  const issues: (Issue & { target?: string })[] = [];
  for (const t of input.targets) {
    const acc = accounts.find((a) => a.id === t.account_id);
    if (!acc) {
      issues.push({ level: "error", message: `Аккаунт ${t.account_id} не найден`, target: t.account_id });
      continue;
    }
    if (acc.status !== "active")
      issues.push({ level: "error", message: `@${acc.username}: аккаунт требует переподключения`, target: acc.id });
    for (const i of publisherFor(acc.platform).validate(ordered, t.options))
      issues.push({ ...i, message: `@${acc.username}: ${i.message}`, target: acc.id });
  }
  if (issues.some((i) => i.level === "error")) throw new ValidationError(issues);

  let scheduledAt: Date;
  if (input.schedule === "now") scheduledAt = new Date();
  else if (input.schedule === "next_slot") {
    // Слот берётся по первому аккаунту из targets.
    const slot = await nextFreeSlot(workspaceId, input.targets[0].account_id);
    if (!slot)
      throw new ValidationError([
        { level: "error", message: "У аккаунта не настроены слоты расписания (Аккаунты → Слоты)" },
      ]);
    scheduledAt = slot;
  } else scheduledAt = new Date(input.schedule);

  const postId = await tx(async (c) => {
    const { rows } = await c.query(
      `insert into posts (workspace_id, base_caption, status, scheduled_at, source, idempotency_key)
       values ($1,$2,'scheduled',$3,$4,$5) returning id`,
      [workspaceId, input.caption, scheduledAt, source, input.idempotency_key ?? null]
    );
    const id = rows[0].id as string;
    for (const t of input.targets) {
      const r = await c.query(
        `insert into post_targets (post_id, account_id, caption_override, media_ids, options)
         values ($1,$2,$3,$4,$5) returning id`,
        [id, t.account_id, t.caption ?? null, mediaIds, JSON.stringify(t.options)]
      );
      await enqueueTarget({ targetId: r.rows[0].id }, scheduledAt, c);
    }
    return id;
  });

  return { post: await getPost(postId), created: true, warnings: issues };
}

export async function getPost(id: string) {
  const post = await one("select * from posts where id=$1", [id]);
  if (!post) return null;
  const targets = await q(
    `select t.id, t.status, t.permalink, t.external_id, t.last_error, t.attempts, t.published_at, t.options,
            t.caption_override, a.platform, a.username, a.id as account_id
       from post_targets t join social_accounts a on a.id = t.account_id
      where t.post_id=$1 order by a.platform`,
    [id]
  );
  return { ...post, targets };
}

/** Пересчитывает статус поста из статусов его целей (идея Mixpost/Postiz). */
export async function refreshPostStatus(postId: string) {
  const rows = await q<{ status: string }>("select status from post_targets where post_id=$1", [postId]);
  const post = await one<{ scheduled_at: Date | null }>("select scheduled_at from posts where id=$1", [postId]);
  const s = rows.map((r) => r.status);
  const count = (x: string) => s.filter((v) => v === x).length;
  let status: string;
  if (s.length === 0 || count("canceled") === s.length) status = "canceled";
  else if (count("queued") + count("processing") > 0)
    status = count("processing") > 0 || (post?.scheduled_at && post.scheduled_at <= new Date()) ? "publishing" : "scheduled";
  else if (count("failed") === 0) status = "published";
  else status = count("published") > 0 ? "partial" : "failed";
  await q("update posts set status=$2, updated_at=now() where id=$1", [postId, status]);
  return status;
}

export async function retryTarget(targetId: string) {
  const t = await one<{ post_id: string }>(
    `update post_targets set status='queued', last_error=null, updated_at=now()
      where id=$1 and status='failed' returning post_id`,
    [targetId]
  );
  if (!t) return false;
  await enqueueTarget({ targetId });
  await refreshPostStatus(t.post_id);
  return true;
}

export async function cancelPost(postId: string) {
  await q("update post_targets set status='canceled', updated_at=now() where post_id=$1 and status='queued'", [postId]);
  return refreshPostStatus(postId);
}

/**
 * Перенос поста. Новая задача ставится на новое время; старая, сработав,
 * увидит, что время поста ещё не наступило, и пропустит себя.
 */
export async function reschedulePost(postId: string, at: Date) {
  return tx(async (c) => {
    const { rows } = await c.query(
      "update posts set scheduled_at=$2, updated_at=now() where id=$1 and status='scheduled' returning id",
      [postId, at]
    );
    if (rows.length === 0) return false;
    const targets = await c.query("select id from post_targets where post_id=$1 and status='queued'", [postId]);
    for (const t of targets.rows) await enqueueTarget({ targetId: t.id }, at, c);
    return true;
  });
}

export async function listPostsBetween(workspaceId: string, from: Date, to: Date, accountId?: string | null) {
  return q(
    `select p.id, p.status, p.scheduled_at, p.base_caption,
            json_agg(json_build_object('account_id', a.id, 'platform', a.platform, 'username', a.username, 'status', t.status)) as targets
       from posts p join post_targets t on t.post_id = p.id join social_accounts a on a.id = t.account_id
      where p.workspace_id=$1 and p.scheduled_at >= $2 and p.scheduled_at < $3
        and ($4::uuid is null or exists (select 1 from post_targets f where f.post_id = p.id and f.account_id = $4))
      group by p.id order by p.scheduled_at`,
    [workspaceId, from, to, accountId ?? null]
  );
}

export type CalendarTargetRow = {
  account_id: string;
  platform: string;
  username: string;
  status: string;
  last_error: string | null;
  permalink: string | null;
  options: Record<string, unknown>;
  caption_override: string | null;
  media: { id: string; kind: "image" | "video"; public_url: string }[];
  metrics: {
    likes: number | null;
    comments: number | null;
    saves: number | null;
    shares: number | null;
    reach: number | null;
    views: number | null;
  } | null;
};
export type CalendarPostRow = {
  id: string;
  status: string;
  scheduled_at: Date;
  base_caption: string | null;
  targets: CalendarTargetRow[];
};

/** Посты периода для календаря: цели, последние метрики и медиа — двумя запросами, без N+1. */
export async function listCalendarPosts(
  workspaceId: string,
  from: Date,
  to: Date,
  accountId?: string | null
): Promise<CalendarPostRow[]> {
  const rows = await q<any>(
    `select p.id, p.status, p.scheduled_at, p.base_caption,
            json_agg(json_build_object(
              'account_id', a.id, 'platform', a.platform, 'username', a.username, 'status', t.status,
              'last_error', t.last_error, 'permalink', t.permalink, 'options', t.options,
              'media_ids', t.media_ids, 'caption_override', t.caption_override,
              'metrics', case when m.target_id is null then null else json_build_object(
                'likes', m.likes, 'comments', m.comments, 'saves', m.saves,
                'shares', m.shares, 'reach', m.reach, 'views', m.views) end
            ) order by t.created_at, t.id) as targets
       from posts p
       join post_targets t on t.post_id = p.id
       join social_accounts a on a.id = t.account_id
       left join post_metrics_latest m on m.target_id = t.id
      where p.workspace_id=$1 and p.scheduled_at >= $2 and p.scheduled_at < $3
        and ($4::uuid is null or exists (select 1 from post_targets f where f.post_id = p.id and f.account_id = $4))
      group by p.id order by p.scheduled_at`,
    [workspaceId, from, to, accountId ?? null]
  );
  const ids = new Set<string>();
  for (const r of rows) for (const t of r.targets) for (const id of t.media_ids ?? []) ids.add(id);
  const media = new Map<string, { id: string; kind: "image" | "video"; public_url: string }>();
  if (ids.size > 0) {
    const ms = await q<any>(`select id, kind, public_url from media where id = any($1::uuid[])`, [[...ids]]);
    for (const m of ms) media.set(m.id, m);
  }
  return rows.map((r: any) => ({
    id: r.id,
    status: r.status,
    scheduled_at: r.scheduled_at,
    base_caption: r.base_caption,
    targets: r.targets.map((t: any) => ({
      account_id: t.account_id,
      platform: t.platform,
      username: t.username,
      status: t.status,
      last_error: t.last_error,
      permalink: t.permalink,
      options: t.options ?? {},
      caption_override: t.caption_override,
      media: (t.media_ids ?? []).map((id: string) => media.get(id)).filter(Boolean),
      metrics: t.metrics,
    })),
  }));
}

export async function countPosts(workspaceId: string, accountId?: string | null) {
  const r = await one<{ n: string }>(
    `select count(*) as n from posts p where p.workspace_id=$1
        and ($2::uuid is null or exists (select 1 from post_targets f where f.post_id = p.id and f.account_id = $2))`,
    [workspaceId, accountId ?? null]
  );
  return Number(r?.n ?? 0);
}

export async function listPosts(workspaceId: string, limit = 50, accountId?: string | null, offset = 0) {
  const posts = await q(
    `select * from posts p where p.workspace_id=$1
        and ($3::uuid is null or exists (select 1 from post_targets f where f.post_id = p.id and f.account_id = $3))
      order by coalesce(p.scheduled_at, p.created_at) desc limit $2 offset $4`,
    [workspaceId, limit, accountId ?? null, offset]
  );
  if (posts.length === 0) return [];
  const targets = await q(
    `select t.*, a.platform, a.username,
            pm.likes as m_likes, pm.comments as m_comments, pm.saves as m_saves, pm.reach as m_reach, pm.views as m_views
       from post_targets t join social_accounts a on a.id=t.account_id
       left join post_metrics_latest pm on pm.target_id = t.id
      where t.post_id = any($1)`,
    [posts.map((p) => p.id)]
  );
  const media = await q("select id, kind, public_url from media where id = any($1)", [
    [...new Set(targets.flatMap((t) => t.media_ids))],
  ]);
  return posts.map((p) => ({
    ...p,
    targets: targets.filter((t) => t.post_id === p.id),
    media: media.filter((m) => targets.some((t) => t.post_id === p.id && t.media_ids.includes(m.id))),
  }));
}
