// Автоответчик на личные сообщения Instagram: сам смотрит диалоги, где последнее слово за клиентом,
// просит Claude подготовить ответ (agent.ts) и отправляет его. Всё спорное передаёт Коле в Telegram.
//
// Включение: AUTOREPLY_ENABLED=1 + ANTHROPIC_API_KEY (бэкенд api) или AUTOREPLY_BACKEND=cli (Claude Code по подписке, scripts/autoreply-bridge.ts). Кому отвечаем: AUTOREPLY_ALLOW="ник1,ник2" или "*".
// Режим AUTOREPLY_MODE=send (по умолчанию) или draft (решение пишется в журнал и Telegram, клиенту не уходит).
import { one, q } from "../db";
import { getTelegram, sendTelegram } from "../notify";
import { ignoreConversation, replyToConversation, replyWindow, syncMessages } from "../messages";
import { decideCli } from "./cli";
import { decide, ungroundedPrice, vatNumbers, type Decision, type TranscriptLine } from "./agent";

const TICK_MS = (Number(process.env.AUTOREPLY_TICK_SEC) || 15) * 1000;
const DEBOUNCE_S = Number(process.env.AUTOREPLY_DEBOUNCE_SEC) || 20; // ждём, пока клиент допишет серию сообщений
const SYNC_EVERY_MS = (Number(process.env.AUTOREPLY_SYNC_SEC) || 60) * 1000; // страховка к вебхуку, пока идёт живой диалог
const IDLE_SYNC_MS = (Number(process.env.AUTOREPLY_IDLE_SYNC_SEC) || 120) * 1000; // и когда тихо: у скрипта на Mac вебхука нет, только опрос
const ACTIVE_MIN = 30;
const MAX_PER_HOUR = Number(process.env.AUTOREPLY_MAX_PER_HOUR) || 20;
const MAX_PER_CONV_DAY = Number(process.env.AUTOREPLY_MAX_PER_CONVERSATION_DAY) || 25;

const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);

export function autoreplyConfig() {
  const allowRaw = (process.env.AUTOREPLY_ALLOW ?? "").trim();
  const allowAll = allowRaw === "*";
  const allow = new Set(allowRaw.split(",").map((s) => s.trim().replace(/^@/, "").toLowerCase()).filter(Boolean));
  return {
    backend: process.env.AUTOREPLY_BACKEND === "cli" ? ("cli" as const) : ("api" as const),
    enabled:
      process.env.AUTOREPLY_ENABLED === "1" &&
      (process.env.AUTOREPLY_BACKEND === "cli" || Boolean(process.env.ANTHROPIC_API_KEY)) &&
      (allowAll || allow.size > 0),
    allowed: (username: string | null) => allowAll || (username != null && allow.has(username.toLowerCase())),
    mode: process.env.AUTOREPLY_MODE === "draft" ? ("draft" as const) : ("send" as const),
    notifyAll: process.env.AUTOREPLY_NOTIFY === "all",
  };
}

async function notifyOwner(workspaceId: string, html: string) {
  try {
    const tg = await getTelegram(workspaceId);
    if (!tg.bot_token_enc || !tg.chat_id) return console.warn("🤖 Telegram не настроен, уведомление пропущено:", html.replace(/<[^>]+>/g, "").slice(0, 160));
    await sendTelegram(tg.bot_token_enc, tg.chat_id, html);
  } catch (e) {
    console.error("🤖 Telegram:", (e as Error).message);
  }
}

const link = (accountId: string) => `${(process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "")}/messages?account=${accountId}`;

function lineFor(m: { direction: string; text: string; attachments: { type: string }[]; sent_at: Date }): TranscriptLine {
  const att = (m.attachments ?? []).map((a) => `[вложение: ${a.type === "unsupported" ? "репост, голосовое или стикер (не видно)" : a.type}]`).join(" ");
  return {
    who: m.direction === "in" ? "client" : "us",
    at: new Date(m.sent_at).toLocaleString("ru-RU", { timeZone: "Asia/Seoul", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }),
    text: [m.text, att].filter(Boolean).join(" ") || "[сообщение без текста]",
  };
}

async function finish(logId: string, d: { decision: string; text?: string; reason?: string; sent?: boolean; dec?: Decision }) {
  await q(
    `update ig_autoreply_log set decision=$2, reply_text=$3, reason=$4, sent=$5, model=$6, input_tokens=$7, output_tokens=$8 where id=$1`,
    [logId, d.decision, d.text ?? null, d.reason ?? null, d.sent ?? false, d.dec?.model ?? null, d.dec?.inputTokens ?? null, d.dec?.outputTokens ?? null]
  );
}

async function handle(c: any, cfg: ReturnType<typeof autoreplyConfig>) {
  const claim = await one<{ id: string }>(
    "insert into ig_autoreply_log (conversation_id, incoming_at) values ($1,$2) on conflict do nothing returning id",
    [c.id, c.last_incoming_at]
  );
  if (!claim) return;
  const logId = claim.id;
  const who = `@${c.participant_username ?? "?"}`;

  try {
    // Перед ответом подтягиваем свежую переписку: вебхука на Mac нет, история в базе могла отстать
    // (в том числе от ответов, которые Коля или другой процесс отправили руками).
    await syncMessages(c.account_id).catch((e) => console.error("🤖 опрос сообщений:", (e as Error).message));
    const cur = await one<any>("select status, last_incoming_at from ig_conversations where id=$1", [c.id]);
    if (!cur || cur.status !== "new" || new Date(cur.last_incoming_at).getTime() !== new Date(c.last_incoming_at).getTime())
      return await finish(logId, { decision: "skip", reason: "после обновления переписки ответ уже не нужен или пришло новое сообщение" });

    const w = replyWindow(c.last_incoming_at);
    if (!w.open) return await finish(logId, { decision: "skip", reason: "окно ответа закрыто" });

    const sentToday = await one<{ n: string }>(
      "select count(*) as n from ig_autoreply_log where conversation_id=$1 and sent and created_at > now() - interval '24 hours'",
      [c.id]
    );
    if (Number(sentToday?.n ?? 0) >= MAX_PER_CONV_DAY) {
      await notifyOwner(c.workspace_id, `⚠️ <b>${esc(who)}</b>: автоответчик остановлен, ${MAX_PER_CONV_DAY} ответов за сутки. Откройте диалог.\n${link(c.account_id)}`);
      return await finish(logId, { decision: "handoff", reason: "лимит ответов на диалог за сутки" });
    }

    const msgs = await q<any>(
      "select direction, text, attachments, sent_at from (select * from ig_messages where conversation_id=$1 order by sent_at desc limit 30) m order by sent_at",
      [c.id]
    );
    const weRepliedBefore = msgs.some((m: any) => m.direction === "out");
    const dec = await (cfg.backend === "cli" ? decideCli : decide)({ username: c.participant_username ?? "?", lines: msgs.map(lineFor), hoursLeft: w.hoursLeft, weRepliedBefore });
    console.log(`🤖 ${who}: ${dec.action} (${dec.inputTokens}+${dec.outputTokens} ток.)`);

    let { action, text, reason } = dec;
    if (action === "reply") {
      const bad = ungroundedPrice(text, dec.prices) ?? (vatNumbers(text) ? "В тексте названы проценты возврата НДС" : null);
      if (bad) {
        action = "handoff";
        reason = `Проверка текста: ${bad}. Черновик: ${text}`;
        text = "";
      } else if (!text) {
        action = "handoff";
        reason = "Модель не написала текст ответа";
      }
    }

    // Пока думали, мог прийти новый вопрос или Коля ответил руками — тогда это решение устарело.
    const fresh = await one<any>("select status, last_incoming_at from ig_conversations where id=$1", [c.id]);
    if (!fresh || fresh.status !== "new" || new Date(fresh.last_incoming_at).getTime() !== new Date(c.last_incoming_at).getTime())
      return await finish(logId, { decision: "skip", reason: "пока готовили ответ, диалог изменился", dec });

    let sent = false;
    let err = "";
    if (text && (action === "reply" || action === "handoff") && cfg.mode === "send") {
      const r = await replyToConversation(c.id, text);
      sent = r.ok;
      if (!r.ok) err = r.error ?? "ошибка отправки";
    }

    if (action === "skip") await ignoreConversation(c.id); // вернётся в «новые» при следующем сообщении клиента

    if (action === "handoff") {
      const last = msgs.filter((m: any) => m.direction === "in").at(-1);
      await notifyOwner(
        c.workspace_id,
        `🙋 <b>Нужен человек: ${esc(who)}</b>\nПричина: ${esc(reason || "не указана")}\nПоследнее: «${esc((last?.text ?? "[вложение]").slice(0, 300))}»` +
          (sent ? `\nКлиенту ушло: «${esc(text)}»` : "") +
          `\n${link(c.account_id)}`
      );
    } else if (action === "reply" && cfg.notifyAll) {
      await notifyOwner(c.workspace_id, `🤖 ${cfg.mode === "draft" ? "Черновик" : "Ответил"} ${esc(who)}:\n${esc(text)}`);
    }
    if (err) await notifyOwner(c.workspace_id, `❌ ${esc(who)}: ответ не ушёл — ${esc(err)}\n${link(c.account_id)}`);

    await finish(logId, { decision: err ? "error" : action, text, reason: err || reason, sent, dec });
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    console.error(`🤖 ${who}:`, msg);
    await finish(logId, { decision: "error", reason: msg.slice(0, 500) }).catch(() => {});
    await notifyOwner(c.workspace_id, `❌ Автоответчик упал на ${esc(who)}: ${esc(msg.slice(0, 300))}\n${link(c.account_id)}`);
  }
}

let lastSync = 0;
let running = false;

export async function autoreplyTick() {
  const cfg = autoreplyConfig();
  if (!cfg.enabled || running) return;
  running = true;
  try {
    // Живой диалог: подтягиваем сообщения часто, не дожидаясь 15-минутного опроса.
    const active = await one(
      `select 1 from ig_conversations where status in ('new','replied') and last_message_at > now() - ($1 || ' minutes')::interval limit 1`,
      [String(ACTIVE_MIN)]
    );
    if (Date.now() - lastSync > (active ? SYNC_EVERY_MS : IDLE_SYNC_MS)) {
      lastSync = Date.now();
      const accs = await q<{ id: string }>("select id from social_accounts where platform='instagram' and status='active'");
      for (const a of accs) await syncMessages(a.id).catch((e) => console.error("🤖 опрос сообщений:", (e as Error).message));
    }

    await q("delete from ig_autoreply_log where decision='processing' and created_at < now() - interval '5 minutes'");
    const hour = await one<{ n: string }>("select count(*) as n from ig_autoreply_log where sent and created_at > now() - interval '1 hour'");
    if (Number(hour?.n ?? 0) >= MAX_PER_HOUR) return;

    const rows = await q<any>(
      `select c.*, a.workspace_id from ig_conversations c join social_accounts a on a.id = c.account_id
        where c.status='new' and c.last_incoming_at is not null
          and c.participant_username is distinct from a.username  -- не отвечаем самим себе
          and c.last_incoming_at > now() - interval '24 hours'
          and c.last_incoming_at < now() - ($1 || ' seconds')::interval
          and not exists (select 1 from ig_autoreply_log l where l.conversation_id=c.id and l.incoming_at=c.last_incoming_at)
        order by c.last_incoming_at limit 5`,
      [String(DEBOUNCE_S)]
    );
    for (const c of rows) if (cfg.allowed(c.participant_username)) await handle(c, cfg);
  } catch (e) {
    console.error("🤖 тик автоответчика:", (e as Error).message);
  } finally {
    running = false;
  }
}

export function startAutoreply() {
  const cfg = autoreplyConfig();
  console.log(
    cfg.enabled
      ? `🤖 автоответчик включён (${cfg.backend === "cli" ? "Claude Code по подписке" : "API"}, режим ${cfg.mode}, кому: ${process.env.AUTOREPLY_ALLOW})`
      : "🤖 автоответчик выключен (нужны AUTOREPLY_ENABLED=1, ANTHROPIC_API_KEY и AUTOREPLY_ALLOW)"
  );
  return setInterval(autoreplyTick, TICK_MS);
}
