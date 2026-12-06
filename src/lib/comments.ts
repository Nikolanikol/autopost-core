// Комментарии Instagram и YouTube: приём (вебхук и опрос), правила, ответы, скрытие, личные сообщения.
// Автоответ срабатывает ТОЛЬКО по правилу с галочкой auto и только один раз — при первом появлении комментария.
// YouTube: только опрос, личных сообщений нет, лидов из комментариев не заводим (связаться с автором можно
// только публичным ответом), общие правила бренда (кодовые фразы под Instagram) не применяются — только правила этого аккаунта.
import { answeredAfter, threadAwaits, withMention, type OurThreadReply } from "./commentThreads";
import { decrypt } from "./crypto";
import { one, q } from "./db";
import { leadFromComment } from "./leads";
import { youtubeAccessToken } from "./youtubeAuth";
import { publisherFor } from "@/publishers";

const AUTO_PER_HOUR = Number(process.env.COMMENT_AUTO_PER_HOUR) || 15;
const AUTO_MAX_AGE_MIN = Number(process.env.COMMENT_AUTO_MAX_AGE_MIN) || 120;

export type CommentRow = {
  id: string;
  account_id: string;
  external_id: string;
  media_id: string | null;
  parent_id: string | null;
  username: string | null;
  from_id: string | null;
  text: string;
  status: string;
  matched_rule_id: string | null;
};

export type Rule = {
  id: string;
  name: string;
  keywords: string[];
  action: "reply" | "reply_dm" | "dm" | "hide";
  reply_text: string | null;
  dm_text: string | null;
  auto: boolean;
};

type AccountCtx = { id: string; workspace_id: string; external_id: string; username: string | null; platform: string; token: string };

async function accountCtx(accountId: string): Promise<AccountCtx> {
  const a = await one<any>(
    "select id, workspace_id, external_id, username, platform, token_enc from social_accounts where id=$1 and status='active'",
    [accountId]
  );
  if (!a) throw new Error("Аккаунт не найден или не активен");
  // У YouTube access-токен живёт час: берём действующий (при необходимости он обновится).
  const token = a.platform === "youtube" ? await youtubeAccessToken(a.id) : decrypt(a.token_enc);
  return { id: a.id, workspace_id: a.workspace_id, external_id: a.external_id, username: a.username, platform: a.platform, token };
}

/** Площадка с личными сообщениями под комментарием и правилами бренда (кодовые фразы, лиды). */
const isInstagram = (acc: Pick<AccountCtx, "platform">) => acc.platform === "instagram";

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е");

/** Комментарий написан самим аккаунтом (например, наш ответ, отправленный с телефона). */
function isOwn(acc: Pick<AccountCtx, "username" | "external_id">, c: { username?: string | null; from_id?: string | null }) {
  return Boolean(
    (c.username && acc.username && c.username.toLowerCase() === acc.username.toLowerCase()) || (c.from_id && c.from_id === acc.external_id)
  );
}

/** Наши сообщения в ветке комментария `parentExternalId`: свои комментарии (включая сам родитель, если он наш) и ответы через сервис. */
async function ourThreadReplies(acc: AccountCtx, parentExternalId: string): Promise<OurThreadReply[]> {
  const rows = await q<{ at: Date; targeted: boolean }>(
    `with t as (
       select external_id, username, from_id, commented_at, replied_at, reply_external_id
         from ig_comments where account_id=$1 and (external_id=$2 or parent_id=$2)
     )
     select commented_at as at,
            (external_id = $2 or external_id in (select reply_external_id from t where reply_external_id is not null)) as targeted
       from t where commented_at is not null and (lower(username) = lower($3) or from_id = $4)
     union all
     select replied_at, true from t where replied_at is not null`,
    [acc.id, parentExternalId, acc.username, acc.external_id]
  );
  return rows.map((r) => ({ at: new Date(r.at), targeted: Boolean(r.targeted) }));
}

/**
 * Пересчитать статусы ответов в ветке после опроса (когда известны все наши ответы в ней):
 * - «ignored» → «new», если ответ пришёл после нашего и мы на него не ответили (кроме пропущенных вручную);
 * - «new» и «ignored» → «replied», если после него мы ответили в ветке с телефона или напрямую через API
 *   (отвеченный не должен висеть в «Пропущенных», даже если его пропускали вручную).
 */
async function reconcileThread(acc: AccountCtx, parentExternalId: string): Promise<{ opened: number; closed: number }> {
  const ours = await ourThreadReplies(acc, parentExternalId);
  if (!ours.length) return { opened: 0, closed: 0 };
  const rows = await q<{ id: string; status: string; username: string | null; from_id: string | null; commented_at: Date; manual: boolean }>(
    `select c.id, c.status, c.username, c.from_id, c.commented_at,
            exists (select 1 from comment_log l where l.comment_id=c.id and l.action='ignore') as manual
       from ig_comments c
      where c.account_id=$1 and c.parent_id=$2 and c.status in ('new','ignored') and c.commented_at is not null`,
    [acc.id, parentExternalId]
  );
  const open: string[] = [];
  const close: string[] = [];
  const closeSkipped: string[] = [];
  for (const r of rows) {
    if (isOwn(acc, r)) continue;
    const at = new Date(r.commented_at);
    if (answeredAfter(at, ours)) (r.status === "new" ? close : closeSkipped).push(r.id);
    else if (r.status === "ignored" && !r.manual && threadAwaits(at, ours)) open.push(r.id);
  }
  const move = (ids: string[], from: string, to: string) =>
    ids.length ? q("update ig_comments set status=$3, updated_at=now() where id = any($1::uuid[]) and status=$2", [ids, from, to]) : null;
  await move(open, "ignored", "new");
  await move(close, "new", "replied");
  await move(closeSkipped, "ignored", "replied");
  return { opened: open.length, closed: close.length + closeSkipped.length };
}

/** Подстановки в шаблонах: {username} → @автор. */
export function render(tpl: string | null | undefined, c: { username?: string | null }) {
  return (tpl ?? "").replace(/\{username\}/gi, c.username ? `@${c.username}` : "").replace(/\s+/g, " ").trim();
}

/**
 * Первое подходящее правило: аккаунтное раньше общего, дальше по приоритету. Ключевое слово «*» — любой комментарий.
 * accountOnly — только правила этого аккаунта (YouTube: общие правила бренда написаны под Instagram).
 */
export async function findRule(workspaceId: string, accountId: string, text: string, accountOnly = false): Promise<Rule | null> {
  const rules = await q<Rule & { account_id: string | null }>(
    `select id, name, keywords, action, reply_text, dm_text, auto, account_id from comment_rules
      where workspace_id=$1 and active and (account_id=$2 or (account_id is null and not $3::boolean))
      order by (account_id is null), priority, created_at`,
    [workspaceId, accountId, accountOnly]
  );
  const t = norm(text);
  return rules.find((r) => r.keywords.some((k) => k.trim() === "*" || (k.trim() && t.includes(norm(k.trim()))))) ?? null;
}

async function log(commentId: string, action: string, ok: boolean, detail: unknown, auto: boolean) {
  await q("insert into comment_log (comment_id, action, ok, detail, auto) values ($1,$2,$3,$4,$5)", [
    commentId, action, ok, JSON.stringify(detail ?? {}), auto,
  ]);
}

/** Новый комментарий: сохраняем, подбираем правило, при необходимости отвечаем автоматически. */
export async function ingestComment(
  acc: AccountCtx,
  c: { external_id: string; media_id?: string | null; media_permalink?: string | null; parent_id?: string | null; username?: string | null; from_id?: string | null; text: string; commented_at?: string | null; hidden?: boolean; already_replied?: boolean },
  source: "webhook" | "poll" | "test"
): Promise<{ id: string; created: boolean; status: string } | null> {
  // Свои комментарии не обрабатываем. Ответ в ветке ждёт нас, только если человек продолжает разговор после нашего ответа.
  const status = isOwn(acc, c)
    ? "ignored"
    : c.parent_id
      ? threadAwaits(c.commented_at ? new Date(c.commented_at) : new Date(), await ourThreadReplies(acc, c.parent_id)) ? "new" : "ignored"
      : c.already_replied ? "replied" : "new";
  const row = await one<{ id: string }>(
    `insert into ig_comments (account_id, external_id, media_id, media_permalink, parent_id, username, from_id, text, commented_at, status, hidden, source)
     values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9::timestamptz, now()),$10,$11,$12)
     on conflict (account_id, external_id) do nothing returning id`,
    [acc.id, c.external_id, c.media_id ?? null, c.media_permalink ?? null, c.parent_id ?? null, c.username ?? null, c.from_id ?? null,
     c.text, c.commented_at ?? null, status, Boolean(c.hidden), source]
  );
  if (!row) return null; // уже был — повторно не обрабатываем (вебхуки могут приходить дважды)
  // Правила (и автоответ) — только для комментариев верхнего уровня: в ветке человек отвечает на наш ответ, ему нужен живой ответ.
  if (status !== "new" || c.parent_id) return { id: row.id, created: true, status };

  const ig = isInstagram(acc);
  const rule = await findRule(acc.workspace_id, acc.id, c.text, !ig);
  if (rule) {
    await q("update ig_comments set matched_rule_id=$2, suggested_reply=$3, suggested_dm=$4, updated_at=now() where id=$1", [
      row.id, rule.id, rule.action === "hide" || rule.action === "dm" ? null : render(rule.reply_text, c),
      ig && (rule.action === "reply_dm" || rule.action === "dm") ? render(rule.dm_text, c) : null,
    ]);
    // Кодовая фраза = заявка: заводим лид (правило «скрыть» и правило на любой комментарий «*» лидов не дают).
    // На YouTube лида не заводим: написать автору лично нельзя, он сам придёт в бот по ссылке с меткой yt.
    if (ig && rule.action !== "hide" && !rule.keywords.some((k) => k.trim() === "*") && source !== "test") {
      try {
        await leadFromComment(row.id, rule.name);
      } catch (e) {
        console.error("lead from comment", row.id, (e as Error).message);
      }
    }
    if (rule.auto && source !== "test") await autoRun(acc, row.id, rule);
  }
  return { id: row.id, created: true, status };
}

/** Автоответ с защитой: лимит в час и не более одного ответа одному автору под одним постом за сутки. */
async function autoRun(acc: AccountCtx, commentId: string, rule: Rule) {
  const c = (await one<any>("select * from ig_comments where id=$1", [commentId]))!;
  // Автоответ только на свежие комментарии: старые (например, найденные первым опросом) оставляем человеку.
  const ageMin = c.commented_at ? (Date.now() - new Date(c.commented_at).getTime()) / 60000 : 0;
  if (ageMin > AUTO_MAX_AGE_MIN) {
    await q("update ig_comments set last_error=$2 where id=$1", [commentId, "Автоответ пропущен: комментарий старше " + AUTO_MAX_AGE_MIN + " мин"]);
    return;
  }
  const used = await one<{ n: string }>(
    "select count(*) as n from ig_comments where account_id=$1 and auto_acted and updated_at > now() - interval '1 hour'",
    [acc.id]
  );
  if (Number(used?.n ?? 0) >= AUTO_PER_HOUR) {
    await q("update ig_comments set last_error=$2 where id=$1", [commentId, `Автоответ пропущен: лимит ${AUTO_PER_HOUR} в час`]);
    return;
  }
  if (c.from_id || c.username) {
    const dup = await one(
      `select 1 from ig_comments where account_id=$1 and media_id is not distinct from $2 and id<>$3 and status in ('replied','hidden')
         and (from_id = $4 or username = $5) and updated_at > now() - interval '24 hours' limit 1`,
      [acc.id, c.media_id, commentId, c.from_id, c.username]
    );
    if (dup) {
      await q("update ig_comments set last_error=$2 where id=$1", [commentId, "Автоответ пропущен: этому автору уже отвечали под этим постом"]);
      return;
    }
  }
  await perform(commentId, {
    reply: rule.action === "reply" || rule.action === "reply_dm" ? render(rule.reply_text, c) : undefined,
    dm: isInstagram(acc) && (rule.action === "reply_dm" || rule.action === "dm") ? render(rule.dm_text, c) : undefined,
    hide: rule.action === "hide",
  }, true);
}

/** Выполнить действия над комментарием. Каждый шаг журналируется; ошибки не теряются. */
export async function perform(
  commentId: string,
  what: { reply?: string; dm?: string; hide?: boolean; unhide?: boolean },
  auto = false
): Promise<{ ok: boolean; errors: string[]; reply_text?: string }> {
  const c = await one<any>("select * from ig_comments where id=$1", [commentId]);
  if (!c) throw new Error("Комментарий не найден");
  const acc = await accountCtx(c.account_id);
  const pub = publisherFor(acc.platform);
  const errors: string[] = [];
  let status: string = c.status;
  const sets: string[] = [];
  const vals: unknown[] = [commentId];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };

  if (what.hide || what.unhide) {
    try {
      if (!pub.hideComment) throw new Error("на этой площадке скрывать нельзя");
      await pub.hideComment(c.external_id, Boolean(what.hide), acc.token);
      set("hidden", Boolean(what.hide));
      if (what.hide) status = "hidden";
      await log(commentId, what.hide ? "hide" : "unhide", true, {}, auto);
    } catch (e) {
      errors.push(`скрыть: ${(e as Error).message}`);
      await log(commentId, "hide", false, { error: (e as Error).message }, auto);
    }
  }
  let replyText: string | undefined;
  if (what.reply?.trim()) {
    // Ответ в ветке: ответить на ответ Instagram и YouTube не дают — пишем в ветку родителя и упоминаем автора.
    const text = c.parent_id ? withMention(what.reply, c.username) : what.reply.trim();
    try {
      if (!pub.replyToComment) throw new Error("на этой площадке отвечать нельзя");
      const r = await pub.replyToComment(c.parent_id ?? c.external_id, text, acc.token);
      set("reply_text", text);
      set("reply_external_id", r.id);
      sets.push("replied_at=now()");
      status = "replied";
      replyText = text;
      await log(commentId, "reply", true, { id: r.id, text, ...(c.parent_id ? { thread_parent: c.parent_id } : {}) }, auto);
    } catch (e) {
      errors.push(`ответ: ${(e as Error).message}`);
      await log(commentId, "reply", false, { error: (e as Error).message }, auto);
    }
  }
  if (what.dm?.trim()) {
    try {
      if (!pub.privateReply)
        throw new Error(acc.platform === "youtube" ? "на YouTube нет личных сообщений" : "на этой площадке нет личных сообщений");
      await pub.privateReply(acc.external_id, c.external_id, what.dm.trim(), acc.token);
      sets.push("dm_sent_at=now()");
      if (status === "new") status = "replied";
      await log(commentId, "dm", true, { text: what.dm.trim() }, auto);
    } catch (e) {
      errors.push(`личное сообщение: ${(e as Error).message}`);
      await log(commentId, "dm", false, { error: (e as Error).message }, auto);
    }
  }
  const anyDone = status !== c.status || sets.length > 0;
  set("status", errors.length && !anyDone ? "failed" : status);
  set("last_error", errors.length ? errors.join(" · ") : null);
  if (auto && !errors.length) sets.push("auto_acted=true");
  await q(`update ig_comments set ${sets.join(", ")}, updated_at=now() where id=$1`, vals);
  return { ok: errors.length === 0, errors, reply_text: replyText };
}

export async function ignoreComment(commentId: string) {
  await q("update ig_comments set status='ignored', updated_at=now() where id=$1", [commentId]);
  await log(commentId, "ignore", true, {}, false);
}

/** Вебхук: value поля comments. */
export async function ingestWebhookComment(igUserId: string, value: any) {
  const a = await one<{ id: string }>("select id from social_accounts where platform='instagram' and external_id=$1 and status='active' limit 1", [igUserId]);
  if (!a || !value?.id) return null;
  const acc = await accountCtx(a.id);
  return ingestComment(
    acc,
    {
      external_id: String(value.id),
      media_id: value.media?.id ? String(value.media.id) : null,
      parent_id: value.parent_id ? String(value.parent_id) : null,
      username: value.from?.username ?? null,
      from_id: value.from?.id ? String(value.from.id) : null,
      text: String(value.text ?? ""),
    },
    "webhook"
  );
}

/** Опрос: подхватывает комментарии, которые не дошли вебхуком, и отмечает те, на которые мы уже ответили. */
export async function syncComments(accountId: string) {
  const acc = await accountCtx(accountId);
  const pub = publisherFor(acc.platform);
  if (!pub.listRecentComments) return { added: 0, marked: 0, thread_new: 0 };
  const list = await pub.listRecentComments(acc.external_id, acc.token, { maxMedia: 30, sinceDays: 14 });
  let added = 0, marked = 0, threadNew = 0;
  for (const c of list) {
    const ours = c.replies.some((r) => isOwn(acc, r));
    const r = await ingestComment(
      acc,
      { external_id: c.external_id, media_id: c.media_id, media_permalink: c.media_permalink, username: c.username, from_id: c.from_id, text: c.text, commented_at: c.timestamp, hidden: c.hidden, already_replied: ours },
      "poll"
    );
    if (r) added++;
    // Мы уже отвечали (например, с телефона или напрямую через API) — не показываем ни в «Новых», ни в «Пропущенных».
    const done = await q(
      "update ig_comments set status='replied', media_permalink=coalesce(media_permalink,$3), updated_at=now() where account_id=$1 and external_id=$2 and status in ('new','ignored') and $4::boolean returning id",
      [acc.id, c.external_id, c.media_permalink, ours && !isOwn(acc, c)]
    );
    marked += done.length;
    await q("update ig_comments set media_permalink=coalesce(media_permalink,$3), hidden=$4 where account_id=$1 and external_id=$2", [
      acc.id, c.external_id, c.media_permalink, c.hidden,
    ]);
    if (!c.replies.length) continue;

    // Ответы в ветке. Сначала наши (чтобы статус чужих считался уже с ними), дальше по времени; известные не трогаем.
    const known = new Set(
      (await q<{ external_id: string }>("select external_id from ig_comments where account_id=$1 and external_id = any($2::text[])", [
        acc.id, c.replies.map((x) => x.id),
      ])).map((r) => r.external_id)
    );
    const fresh = c.replies
      .filter((x) => !known.has(x.id))
      .sort((a, b) => Number(isOwn(acc, b)) - Number(isOwn(acc, a)) || (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
    for (const x of fresh) {
      const r = await ingestComment(
        acc,
        { external_id: x.id, media_id: c.media_id, media_permalink: c.media_permalink, parent_id: c.external_id, username: x.username, from_id: x.from_id ?? null, text: x.text, commented_at: x.timestamp, hidden: x.hidden },
        "poll"
      );
      if (r) added++;
      if (r?.status === "new") threadNew++;
    }
    await q(
      `update ig_comments c set hidden=v.hidden, media_permalink=coalesce(c.media_permalink,$4)
         from unnest($2::text[], $3::boolean[]) as v(external_id, hidden)
        where c.account_id=$1 and c.external_id=v.external_id and c.hidden is distinct from v.hidden`,
      [acc.id, c.replies.map((x) => x.id), c.replies.map((x) => x.hidden), c.media_permalink]
    );
    // Теперь известны все наши ответы в ветке — пересчитываем, кто ждёт ответа.
    const rec = await reconcileThread(acc, c.external_id);
    threadNew += rec.opened;
    marked += rec.closed;
  }
  return { added, marked, thread_new: threadNew };
}

/* ── Выдача: MCP list_comments и страница «Комментарии» ── */

/** Аккаунты, у которых есть раздел комментариев. */
export const COMMENT_PLATFORMS = ["instagram", "youtube"] as const;

export type CommentFilter = "new" | "done" | "all" | "ignored";
/** Комментарий написан самим аккаунтом (наши ответы тоже лежат в ig_comments со статусом «ignored»). */
const OWN_SQL = `exists (select 1 from social_accounts o where o.id = c.account_id
                   and (lower(c.username) = lower(o.username) or c.from_id = o.external_id))`;
const FILTER_SQL: Record<CommentFilter, string> = {
  new: "c.status in ('new','failed')",
  done: "c.status in ('replied','hidden')",
  all: "c.status <> 'ignored'",
  // Пропущенные вручную и чужие ответы в ветках без нас — на них можно ответить по id, как на новые.
  ignored: `c.status = 'ignored' and not ${OWN_SQL}`,
};

export type ListedComment = CommentRow & {
  commented_at: Date | null;
  hidden: boolean;
  media_permalink: string | null;
  suggested_reply: string | null;
  suggested_dm: string | null;
  reply_text: string | null;
  dm_sent_at: Date | null;
  auto_acted: boolean;
  last_error: string | null;
  rule_name: string | null;
  rule_action: string | null;
  rule_auto: boolean | null;
  /** Для ответа в ветке: на чей комментарий отвечают и наш последний ответ в ветке перед этим комментарием. */
  parent_username: string | null;
  parent_text: string | null;
  our_reply_text: string | null;
  our_reply_at: Date | null;
};

/** Комментарии аккаунта (и ответы в ветках, которые ждут нас) — новые сверху, с контекстом ветки. */
export async function listComments(accountId: string, filter: CommentFilter, limit: number, offset = 0) {
  return q<ListedComment>(
    `select c.*, r.name as rule_name, r.action as rule_action, r.auto as rule_auto,
            p.username as parent_username, p.text as parent_text, ours.text as our_reply_text, ours.at as our_reply_at
       from ig_comments c
       join social_accounts a on a.id = c.account_id
       left join comment_rules r on r.id = c.matched_rule_id
       left join ig_comments p on p.account_id = c.account_id and p.external_id = c.parent_id
       left join lateral (
         select o.text, o.at from (
           select x.text, x.commented_at as at from ig_comments x
            where x.account_id = c.account_id and (x.external_id = c.parent_id or x.parent_id = c.parent_id)
              and (lower(x.username) = lower(a.username) or x.from_id = a.external_id)
           union all
           select x.reply_text, x.replied_at from ig_comments x
            where x.account_id = c.account_id and (x.external_id = c.parent_id or x.parent_id = c.parent_id)
              and x.reply_text is not null and x.replied_at is not null
         ) o
         where o.at <= coalesce(c.commented_at, now())
         order by o.at desc limit 1
       ) ours on c.parent_id is not null
      where c.account_id = $1 and (${FILTER_SQL[filter]})
      order by c.commented_at desc nulls last limit $2 offset $3`,
    [accountId, limit, offset]
  );
}

/** Сколько комментариев (вместе с ответами в ветках) в каждой вкладке. */
export async function countComments(accountId: string): Promise<Record<CommentFilter, number>> {
  const r = await one<Record<CommentFilter, number>>(
    `select count(*) filter (where ${FILTER_SQL.new})::int as "new",
            count(*) filter (where ${FILTER_SQL.done})::int as "done",
            count(*) filter (where ${FILTER_SQL.all})::int as "all",
            count(*) filter (where ${FILTER_SQL.ignored})::int as "ignored"
       from ig_comments c where c.account_id = $1`,
    [accountId]
  );
  return r ?? { new: 0, done: 0, all: 0, ignored: 0 };
}
