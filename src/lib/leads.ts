// Лиды: кто обратился, откуда пришёл, на каком этапе и что делаем дальше.
// Заходят сами: кодовая фраза в комментарии (правило), сообщение в директ, заявка из бота или сайта (API v1, POST /api/v1/leads).
// Один человек — один лид в бренде: узнаём его по диалогу, по id внешней заявки или по нику в канале.
// Сами меняются только две вещи: «контакт / молчит → диалог», когда человек ответил в директе, и «молчит → контакт»,
// когда он снова написал кодовую фразу. Остальное (расчёт, договор, оплата, суммы) ставит человек.
import { one, q } from "./db";
import {
  cleanUsername, FILTERS, guessFromPhrase, likePattern, stageAfterIncoming, STAGES, todayIn,
  type Channel, type Lead, type LeadFilter, type LeadInput, type ListedLead, type Stage,
} from "./leadRules";

export * from "./leadRules";

/* ───────── База ───────── */

const COLS = `l.id, l.workspace_id, l.account_id, l.channel, l.username, l.display_name, l.platform, l.source, l.source_label,
  l.media_permalink, l.code_phrase, l.segment, l.wants, l.stage, l.next_step, to_char(l.due_on, 'YYYY-MM-DD') as due_on,
  l.product, l.deal_amount::float8 as deal_amount, l.revenue::float8 as revenue, l.notes, l.comment_id, l.conversation_id,
  l.external_ref, l.created_at, l.updated_at`;

async function workspaceTimezone(workspaceId: string): Promise<string> {
  return (await one<{ timezone: string }>("select timezone from workspaces where id=$1", [workspaceId]))?.timezone ?? "Europe/Moscow";
}

/** Сегодня в часовом поясе бренда (YYYY-MM-DD): срок для нового лида. */
export async function brandToday(workspaceId: string): Promise<string> {
  return todayIn(await workspaceTimezone(workspaceId));
}

export async function leadLog(leadId: string, event: string, detail: unknown = {}) {
  await q("insert into lead_log (lead_id, event, detail) values ($1,$2,$3)", [leadId, event, JSON.stringify(detail ?? {})]);
}

/** Тот же человек уже есть? Сначала по диалогу, потом по внешней заявке, потом по нику в канале. */
async function findLead(workspaceId: string, i: LeadInput): Promise<Lead | undefined> {
  if (i.conversation_id) {
    const r = await one<Lead>(`select ${COLS} from leads l where l.conversation_id=$1`, [i.conversation_id]);
    if (r) return r;
  }
  if (i.external_ref) {
    const r = await one<Lead>(`select ${COLS} from leads l where l.workspace_id=$1 and l.source=$2 and l.external_ref=$3`, [
      workspaceId, i.source ?? "manual", i.external_ref,
    ]);
    if (r) return r;
  }
  const username = cleanUsername(i.username);
  if (username) {
    return one<Lead>(`select ${COLS} from leads l where l.workspace_id=$1 and l.channel=$2 and lower(l.username)=lower($3)`, [
      workspaceId, i.channel ?? "instagram", username,
    ]);
  }
  return undefined;
}

/**
 * Создать лид или дополнить существующего (того же человека). У существующего заполняются только пустые поля
 * и ссылки на комментарий, диалог и заявку; этап, следующий шаг и суммы не трогаем — их ведёт человек.
 */
export async function upsertLead(workspaceId: string, input: LeadInput): Promise<{ lead: Lead; created: boolean }> {
  const i = { ...input, username: cleanUsername(input.username) };
  const existing = await findLead(workspaceId, i);
  if (existing) {
    await q(
      `update leads l set
         account_id      = coalesce(l.account_id, $2),
         username        = coalesce(l.username, case when $3::text is not null and not exists (
                             select 1 from leads o where o.workspace_id=l.workspace_id and o.channel=l.channel and lower(o.username)=lower($3) and o.id<>l.id
                           ) then $3 end),
         display_name    = coalesce(l.display_name, $4),
         source_label    = coalesce(l.source_label, $5),
         media_permalink = coalesce(l.media_permalink, $6),
         code_phrase     = coalesce(l.code_phrase, $7),
         segment         = coalesce(l.segment, $8),
         wants           = coalesce(l.wants, $9),
         product         = coalesce(l.product, $10),
         comment_id      = coalesce(l.comment_id, $11),
         conversation_id = coalesce(l.conversation_id, case when $12::uuid is not null and not exists (
                             select 1 from leads o where o.conversation_id=$12 and o.id<>l.id) then $12 end),
         external_ref    = coalesce(l.external_ref, case when $13::text is not null and not exists (
                             select 1 from leads o where o.workspace_id=l.workspace_id and o.source=l.source and o.external_ref=$13 and o.id<>l.id) then $13 end),
         updated_at      = now()
       where l.id=$1`,
      [
        existing.id, i.account_id ?? null, i.username, i.display_name ?? null, i.source_label ?? null, i.media_permalink ?? null,
        i.code_phrase ?? null, i.segment ?? null, i.wants ?? null, i.product ?? null, i.comment_id ?? null, i.conversation_id ?? null,
        i.external_ref ?? null,
      ]
    );
    await leadLog(existing.id, "merged", { source: i.source ?? "manual", comment_id: i.comment_id, conversation_id: i.conversation_id, external_ref: i.external_ref });
    return { lead: (await getLead(workspaceId, existing.id))!, created: false };
  }

  const row = await one<{ id: string }>(
    `insert into leads (workspace_id, account_id, channel, username, display_name, platform, source, source_label, media_permalink,
                        code_phrase, segment, wants, stage, next_step, due_on, product, deal_amount, revenue, notes,
                        comment_id, conversation_id, external_ref)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::date,$16,$17,$18,$19,$20,$21,$22)
     on conflict do nothing returning id`,
    [
      workspaceId, i.account_id ?? null, i.channel ?? "instagram", i.username, i.display_name ?? null, i.platform ?? "instagram",
      i.source ?? "manual", i.source_label ?? null, i.media_permalink ?? null, i.code_phrase ?? null, i.segment ?? null,
      i.wants ?? null, i.stage ?? "contact", i.next_step ?? null, i.due_on ?? null, i.product ?? null, i.deal_amount ?? null,
      i.revenue ?? null, i.notes ?? null, i.comment_id ?? null, i.conversation_id ?? null, i.external_ref ?? null,
    ]
  );
  if (!row) {
    // Одновременно пришли вебхук и опрос: лид уже создан параллельно — дополняем его.
    const again = await findLead(workspaceId, i);
    if (!again) throw new Error("Не удалось сохранить лид");
    return upsertLead(workspaceId, input);
  }
  await leadLog(row.id, "created", { source: i.source ?? "manual", stage: i.stage ?? "contact" });
  return { lead: (await getLead(workspaceId, row.id))!, created: true };
}

export async function getLead(workspaceId: string, id: string): Promise<Lead | undefined> {
  return one<Lead>(`select ${COLS} from leads l where l.id=$1 and l.workspace_id=$2`, [id, workspaceId]);
}

const EDITABLE = [
  "channel", "username", "display_name", "platform", "source_label", "media_permalink", "code_phrase", "segment", "wants",
  "stage", "next_step", "due_on", "product", "deal_amount", "revenue", "notes",
] as const;
export type LeadPatch = Partial<Pick<LeadInput, (typeof EDITABLE)[number]>>;

/** Изменить поля лида. Переданный null очищает поле; не переданные поля не меняются. Смена этапа пишется в историю. */
export async function updateLead(workspaceId: string, id: string, patch: LeadPatch): Promise<Lead> {
  const cur = await getLead(workspaceId, id);
  if (!cur) throw new Error("Лид не найден в этом бренде");
  const sets: string[] = [];
  const vals: unknown[] = [id, workspaceId];
  for (const k of EDITABLE) {
    if (!(k in patch)) continue;
    let v = (patch as Record<string, unknown>)[k];
    if (k === "username") v = cleanUsername(v as string | null);
    if (typeof v === "string") v = v.trim() || null;
    if ((k === "channel" || k === "platform" || k === "stage") && v == null) continue; // обязательные поля не очищаем
    vals.push(v ?? null);
    sets.push(`${k}=$${vals.length}${k === "due_on" ? "::date" : ""}`);
  }
  if (!sets.length) return cur;
  if (patch.username && cleanUsername(patch.username)) {
    const clash = await one(
      "select 1 from leads where workspace_id=$1 and channel=$2 and lower(username)=lower($3) and id<>$4",
      [workspaceId, patch.channel ?? cur.channel, cleanUsername(patch.username), id]
    );
    if (clash) throw new Error(`Лид с ником @${cleanUsername(patch.username)} уже есть`);
  }
  await q(`update leads set ${sets.join(", ")}, updated_at=now() where id=$1 and workspace_id=$2`, vals);
  if (patch.stage && patch.stage !== cur.stage) await leadLog(id, "stage", { from: cur.stage, to: patch.stage, by: "manual" });
  else await leadLog(id, "updated", { fields: Object.keys(patch) });
  return (await getLead(workspaceId, id))!;
}

/* ───────── Автоматический приход ───────── */

/** Кодовая фраза в комментарии (правило нашло слово): новый лид или отметка у знакомого. */
export async function leadFromComment(commentId: string, ruleName: string): Promise<{ id: string; created: boolean } | null> {
  const c = await one<any>(
    `select c.id, c.account_id, c.username, c.text, c.media_permalink, a.workspace_id
       from ig_comments c join social_accounts a on a.id=c.account_id where c.id=$1`,
    [commentId]
  );
  if (!c || !cleanUsername(c.username)) return null;
  const tz = await workspaceTimezone(c.workspace_id);
  const guess = guessFromPhrase(ruleName);
  const { lead, created } = await upsertLead(c.workspace_id, {
    account_id: c.account_id,
    channel: "instagram",
    platform: "instagram",
    source: "comment",
    username: c.username,
    media_permalink: c.media_permalink,
    code_phrase: ruleName,
    segment: guess.segment,
    product: guess.product,
    wants: String(c.text ?? "").slice(0, 300) || null,
    comment_id: c.id,
    stage: "contact",
    next_step: `Ответить по правилу «${ruleName}» и отправить сообщение в директ`,
    due_on: todayIn(tz),
  });
  if (!created) {
    await leadLog(lead.id, "comment", { comment_id: c.id, rule: ruleName });
    if (lead.stage === "silent") {
      await q("update leads set stage='contact', next_step=$2, due_on=$3::date, updated_at=now() where id=$1", [
        lead.id, `Снова написал «${ruleName}»: ответить по правилу`, todayIn(tz),
      ]);
      await leadLog(lead.id, "stage", { from: "silent", to: "contact", by: "comment" });
    }
  }
  return { id: lead.id, created };
}

/**
 * Человек написал в директ (новое входящее в диалоге): лид создаётся при первом сообщении незнакомца,
 * а у знакомого (кодовая фраза, ручной, наш контакт) этап «контакт / молчит» сменяется на «диалог».
 */
export async function leadFromConversation(conversationId: string): Promise<{ id: string; created: boolean; stage: Stage } | null> {
  const c = await one<any>(
    `select c.id, c.account_id, c.participant_username, c.last_incoming_at, a.workspace_id
       from ig_conversations c join social_accounts a on a.id=c.account_id where c.id=$1`,
    [conversationId]
  );
  if (!c || !c.last_incoming_at) return null;
  const tz = await workspaceTimezone(c.workspace_id);
  const today = todayIn(tz);
  // Окно Instagram — 24 часа от последнего сообщения человека (так же считает replyWindow в messages.ts).
  const windowOpen = Date.now() - new Date(c.last_incoming_at).getTime() < 24 * 3600e3;
  const replyStep = windowOpen ? "Ответить в директе" : "Окно 24 ч закрыто: написать в Telegram или ждать нового сообщения";
  const first = await one<{ text: string }>(
    "select text from ig_messages where conversation_id=$1 and direction='in' and text<>'' order by sent_at limit 1",
    [conversationId]
  );
  const { lead, created } = await upsertLead(c.workspace_id, {
    account_id: c.account_id,
    channel: "instagram",
    platform: "instagram",
    source: "dm",
    username: c.participant_username,
    wants: first?.text ? first.text.slice(0, 300) : null,
    conversation_id: c.id,
    stage: "contact",
    next_step: replyStep,
    due_on: today,
  });
  if (created) return { id: lead.id, created, stage: lead.stage };

  await leadLog(lead.id, "dm_in", { conversation_id: c.id });
  // Писали ли мы человеку раньше его последнего сообщения: в этом диалоге или личным сообщением по комментарию.
  const wrote = await one<{ yes: boolean }>(
    `select (exists (select 1 from ig_messages o where o.conversation_id=$1 and o.direction='out' and o.sent_at < $2::timestamptz)
          or exists (select 1 from ig_comments k where k.id=$3 and k.dm_sent_at is not null and k.dm_sent_at < $2::timestamptz)) as yes`,
    [c.id, new Date(c.last_incoming_at).toISOString(), lead.comment_id]
  );
  const next = stageAfterIncoming(lead, Boolean(wrote?.yes));
  if (next) {
    await q("update leads set stage=$2, next_step=$4, due_on=$3::date, updated_at=now() where id=$1", [lead.id, next, today, replyStep]);
    await leadLog(lead.id, "stage", { from: lead.stage, to: next, by: "dm", old_next_step: lead.next_step, old_due_on: lead.due_on });
    return { id: lead.id, created: false, stage: next };
  }
  return { id: lead.id, created: false, stage: lead.stage };
}

/* ───────── Выдача: страница «Лиды» и MCP ───────── */

function filterSql(filter: LeadFilter, todayParam: string) {
  return FILTERS[filter].sql.replace("$TODAY", todayParam);
}

export async function listLeads(workspaceId: string, filter: LeadFilter, limit: number, offset = 0, search?: string): Promise<ListedLead[]> {
  const tz = await workspaceTimezone(workspaceId);
  const s = search?.trim() ? likePattern(search) : null;
  return q<ListedLead>(
    `select ${COLS}, coalesce(l.media_permalink, k.media_permalink) as media_permalink, k.text as comment_text,
            v.status as conversation_status, v.last_incoming_at
       from leads l
       left join ig_comments k on k.id = l.comment_id
       left join ig_conversations v on v.id = l.conversation_id
      where l.workspace_id = $1 and $4::date is not null and (${filterSql(filter, "$4::date")})
        and ($5::text is null or l.username ilike $5 or l.display_name ilike $5 or l.wants ilike $5 or l.notes ilike $5)
      order by case when l.stage in ('contact','dialog','calc','contract') then 0 else 1 end,
               l.due_on asc nulls last, l.updated_at desc
      limit $2 offset $3`,
    [workspaceId, limit, offset, todayIn(tz), s]
  );
}

/** Сколько лидов во вкладках и на каждом этапе (для шапки страницы и overview). */
export async function countLeads(workspaceId: string): Promise<{ tabs: Record<LeadFilter, number>; stages: Record<Stage, number>; today: string }> {
  const tz = await workspaceTimezone(workspaceId);
  const today = todayIn(tz);
  const tabs = await one<Record<LeadFilter, number>>(
    `select ${(Object.keys(FILTERS) as LeadFilter[]).map((k) => `count(*) filter (where ${filterSql(k, "$2::date")})::int as "${k}"`).join(", ")}
       from leads l where l.workspace_id = $1`,
    [workspaceId, today]
  );
  const rows = await q<{ stage: Stage; n: number }>("select stage, count(*)::int as n from leads where workspace_id=$1 group by stage", [workspaceId]);
  const stages = Object.fromEntries((Object.keys(STAGES) as Stage[]).map((s) => [s, rows.find((r) => r.stage === s)?.n ?? 0])) as Record<Stage, number>;
  return { tabs: tabs ?? { active: 0, overdue: 0, paid: 0, closed: 0, not_lead: 0, all: 0 }, stages, today };
}

/** Какие из этих ников уже лиды (для пометки на страницах комментариев и сообщений): ник в нижнем регистре → лид. */
export async function leadsByUsername(workspaceId: string, usernames: (string | null)[], channel: Channel = "instagram") {
  const names = [...new Set(usernames.map(cleanUsername).filter((u): u is string => Boolean(u)).map((u) => u.toLowerCase()))];
  if (!names.length) return new Map<string, { id: string; stage: Stage }>();
  const rows = await q<{ id: string; stage: Stage; u: string }>(
    "select id, stage, lower(username) as u from leads where workspace_id=$1 and channel=$2 and lower(username) = any($3::text[])",
    [workspaceId, channel, names]
  );
  return new Map(rows.map((r) => [r.u, { id: r.id, stage: r.stage }]));
}
