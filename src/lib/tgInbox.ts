// Директ Instagram в Telegram: «одно окно» для переписки с клиентами (решение Коли 04.12.2026).
//
//   человек пишет в директ   → в закрытой форум-группе появляется его тема «IG · @ник», сообщения идут туда;
//   менеджер пишет в теме     → текст, фото, видео, голосовые и PDF уходят человеку в директ
//                               (пока открыто окно Instagram — 24 часа);
//   «!» или «/» в начале      → заметка, человеку не уходит;
//   кнопки в шапке темы       → этап лида в CRM;
//   человек ждёт ответа       → напоминание в тему через час и за 4 часа до закрытия окна.
//
// Группа и бот — те же, что у заявок KMotors (@KMOTORS_form_bot, админ группы с «Управлением темами»).
// У бота один вебхук, и он у KMotors: тот сам разбирает свои темы, а сообщения в чужих темах и нажатия кнопок «ls:»
// пересылает сюда — POST /api/v1/telegram/updates (ключ API ядра). Ядро только отправляет в Telegram тем же токеном
// (TG_INBOX_BOT_TOKEN) и никогда не трогает вебхук бота (setWebhook / deleteWebhook) — иначе KMotors оглохнет.
//
// Ничего отсюда не должно ронять приём сообщений Instagram: ошибки Telegram только пишутся в лог,
// а сообщения, которые не удалось скопировать, остаются непомеченными и уходят со следующим опросом.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { one, q, tx } from "./db";
import { STAGES, type Stage } from "./leadRules";
import { removeTemp, saveTemp } from "./storage";
import {
  clip, esc, formatRelay, headerText, IG_LIMIT_MB, mediaCaption, mediaFallback, parseStageCallback, pickTelegramMedia,
  reminderDue, reminderText, stageKeyboard, TG_DOWNLOAD_MB, type RelayMedia, type RelayMessage, type TgMedia,
} from "./tgInboxText";

export * from "./tgInboxText";

/* ───────── Настройка ───────── */

export type InboxConfig = { token: string; chatId: string; workspaceId: string };

/**
 * Настройки из окружения. null — связка выключена (нет токена, группы или бренд не найден).
 * TG_INBOX_BRAND — название или id бренда; можно не задавать, если бренд один.
 */
export async function inboxConfig(): Promise<InboxConfig | null> {
  const token = process.env.TG_INBOX_BOT_TOKEN?.trim();
  const chatId = process.env.TG_INBOX_CHAT_ID?.trim();
  if (!token || !chatId) return null;
  const brands = await q<{ id: string; name: string }>("select id, name from workspaces order by created_at");
  const want = process.env.TG_INBOX_BRAND?.trim().toLowerCase();
  const hit = !want
    ? brands.length === 1 ? brands[0] : undefined
    : brands.find((b) => b.id === want) ??
      brands.find((b) => b.name.trim().toLowerCase() === want) ??
      (brands.filter((b) => b.name.toLowerCase().includes(want)).length === 1 ? brands.find((b) => b.name.toLowerCase().includes(want)) : undefined);
  if (!hit) {
    console.error(`[tg-inbox] бренд не найден: задайте TG_INBOX_BRAND (есть: ${brands.map((b) => b.name).join(", ")})`);
    return null;
  }
  return { token, chatId, workspaceId: hit.id };
}

/* ───────── Telegram Bot API ───────── */

export type TgResult = { ok: boolean; result?: any; description?: string; error_code?: number };

const MB = 1048576;

/** Вызов Bot API. Объект, а не функции, — чтобы тесты могли подменить отправку. Ничего не бросает. */
export const telegram = {
  async call(token: string, method: string, params: Record<string, unknown>): Promise<TgResult> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      return ((await res.json().catch(() => null)) as TgResult | null) ?? { ok: false, description: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, description: (e as Error).message };
    }
  },

  /** Отправка с файлом (multipart): голосовое, которое Telegram по ссылке не возьмёт. */
  async upload(
    token: string,
    method: string,
    params: Record<string, unknown>,
    file: { field: string; data: Buffer; filename: string; mime: string },
  ): Promise<TgResult> {
    try {
      const form = new FormData();
      for (const [k, v] of Object.entries(params)) if (v != null) form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      form.append(file.field, new Blob([new Uint8Array(file.data)], { type: file.mime }), file.filename);
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
      return ((await res.json().catch(() => null)) as TgResult | null) ?? { ok: false, description: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, description: (e as Error).message };
    }
  },

  /** Скачать файл из сообщения (фото, голосовое, видео). Боту Telegram отдаёт файлы до 20 МБ. */
  async download(token: string, fileId: string): Promise<{ data: Buffer } | { error: string }> {
    const f = await telegram.call(token, "getFile", { file_id: fileId });
    const path = f.ok ? (f.result?.file_path as string | undefined) : undefined;
    if (!path) return { error: f.description ?? "Telegram не отдал файл" };
    try {
      return { data: await media.fetchBytes(`https://api.telegram.org/file/bot${token}/${path}`, TG_DOWNLOAD_MB * MB) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  },
};

const run = promisify(execFile);

/** Скачивание и перекодирование. Объект — чтобы тесты могли подменить. */
export const media = {
  async fetchBytes(url: string, maxBytes: number): Promise<Buffer> {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`скачать не удалось: HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`файл больше ${Math.round(maxBytes / MB)} МБ`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new Error(`файл больше ${Math.round(maxBytes / MB)} МБ`);
    return data;
  },

  /**
   * Перекодировать звук через ffmpeg: m4a (AAC) — для директа Instagram, ogg (Opus) — голосовое для Telegram.
   * Файлы — во временной папке системы, после работы удаляются.
   */
  async convert(data: Buffer, to: "m4a" | "ogg"): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), "tg-inbox-"));
    try {
      const src = join(dir, "in"), dst = join(dir, `out.${to}`);
      await writeFile(src, data);
      const codec = to === "m4a" ? ["-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-movflags", "+faststart"] : ["-c:a", "libopus", "-b:a", "48k", "-ar", "48000"];
      await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vn", "-ac", "1", ...codec, dst], { timeout: 60_000 });
      return await readFile(dst);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};


/** Тему удалили или закрыли руками — надо завести заново. */
function threadGone(r: TgResult): boolean {
  return !r.ok && /thread|topic/i.test(r.description ?? "");
}

/* ───────── Тема человека ───────── */

type ConvRow = {
  id: string;
  participant_id: string;
  participant_username: string | null;
  last_incoming_at: string | null;
  workspace_id: string;
};
type TopicRow = { conversation_id: string; chat_id: string; thread_id: string; header_message_id: string | null };

async function conversation(conversationId: string): Promise<ConvRow | undefined> {
  return one<ConvRow>(
    `select c.id, c.participant_id, c.participant_username, c.last_incoming_at, a.workspace_id
       from ig_conversations c join social_accounts a on a.id = c.account_id where c.id = $1`,
    [conversationId],
  );
}

async function headerFor(conv: ConvRow): Promise<{ text: string; keyboard: ReturnType<typeof stageKeyboard> }> {
  const lead = await one<any>(
    "select id, stage, wants, next_step, to_char(due_on, 'DD.MM') as due_on from leads where conversation_id = $1",
    [conv.id],
  );
  const text = headerText({
    username: conv.participant_username,
    participantId: conv.participant_id,
    lead: lead ?? null,
    lastIncomingAt: conv.last_incoming_at,
    baseUrl: process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || null,
  });
  return { text, keyboard: stageKeyboard(lead?.id ?? null, lead?.stage ?? null) };
}

/** Короткий блок прежней переписки — чтобы в новой теме был контекст. */
async function historyText(conversationId: string, before: Date): Promise<string | null> {
  const rows = await q<{ direction: string; text: string; attachments: any[] }>(
    `select direction, text, attachments from (
       select direction, text, attachments, sent_at from ig_messages
        where conversation_id = $1 and sent_at < $2 order by sent_at desc limit 6) x order by sent_at`,
    [conversationId, before.toISOString()],
  );
  if (!rows.length) return null;
  const line = (r: { direction: string; text: string; attachments: any[] }) =>
    `${r.direction === "in" ? "👤" : "↩️"} ${esc(clip(r.text || (r.attachments?.length ? "[вложение]" : ""), 200))}`;
  return `<b>Раньше в переписке:</b>\n${rows.map(line).join("\n")}`;
}

/**
 * Тема для диалога: существующая или новая (с шапкой и прежней перепиской).
 * Блокировка по диалогу — чтобы вебхук и опрос, пришедшие одновременно, не завели две темы.
 */
async function ensureTopic(cfg: InboxConfig, conv: ConvRow, firstNew: Date): Promise<TopicRow | null> {
  const existing = await one<TopicRow>("select * from tg_inbox_topics where conversation_id = $1", [conv.id]);
  if (existing) return existing;
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`tg-inbox:${conv.id}`]);
    const again = (await c.query<TopicRow>("select * from tg_inbox_topics where conversation_id = $1", [conv.id])).rows[0];
    if (again) return again;
    const name = clip(`IG · ${conv.participant_username ? "@" + conv.participant_username : conv.participant_id}`, 128);
    const created = await telegram.call(cfg.token, "createForumTopic", { chat_id: cfg.chatId, name, icon_color: 16749490 });
    const threadId = created.ok ? (created.result?.message_thread_id as number | undefined) : undefined;
    if (!threadId) {
      console.error(`[tg-inbox] тема не создана: ${created.description ?? "нет ответа"} (бот админ группы с «Управлением темами»?)`);
      return null;
    }
    const h = await headerFor(conv);
    const head = await telegram.call(cfg.token, "sendMessage", {
      chat_id: cfg.chatId, message_thread_id: threadId, text: h.text, parse_mode: "HTML",
      disable_web_page_preview: true, reply_markup: h.keyboard,
    });
    const history = await historyText(conv.id, firstNew);
    if (history)
      await telegram.call(cfg.token, "sendMessage", { chat_id: cfg.chatId, message_thread_id: threadId, text: history, parse_mode: "HTML" });
    const row = (
      await c.query<TopicRow>(
        "insert into tg_inbox_topics (conversation_id, chat_id, thread_id, header_message_id) values ($1,$2,$3,$4) returning *",
        [conv.id, cfg.chatId, threadId, head.ok ? head.result?.message_id ?? null : null],
      )
    ).rows[0];
    return row;
  });
}

/** Обновить шапку (этап, окно ответа). «Не изменилось» — не ошибка. */
export async function refreshHeader(conversationId: string): Promise<void> {
  const cfg = await inboxConfig();
  if (!cfg) return;
  const t = await one<TopicRow>("select * from tg_inbox_topics where conversation_id = $1", [conversationId]);
  const conv = await conversation(conversationId);
  if (!t?.header_message_id || !conv) return;
  const h = await headerFor(conv);
  const r = await telegram.call(cfg.token, "editMessageText", {
    chat_id: t.chat_id, message_id: Number(t.header_message_id), text: h.text, parse_mode: "HTML",
    disable_web_page_preview: true, reply_markup: h.keyboard,
  });
  if (!r.ok && !/not modified/i.test(r.description ?? "")) console.error("[tg-inbox] шапка не обновлена:", r.description);
}

/* ───────── Директ → тема ───────── */

/** Свежие сообщения копируем по одному, старше этого — только в блок «Раньше в переписке». */
const RELAY_MAX_AGE_H = 48;

/** Голосовое из директа → голосовым в теме: скачать, перекодировать в OGG/Opus, загрузить файлом. */
async function voiceToTopic(cfg: InboxConfig, threadId: number, url: string, caption: string): Promise<TgResult> {
  try {
    const ogg = await media.convert(await media.fetchBytes(url, 25 * MB), "ogg");
    return await telegram.upload(cfg.token, "sendVoice", { chat_id: cfg.chatId, message_thread_id: threadId, caption }, {
      field: "voice", data: ogg, filename: "voice.ogg", mime: "audio/ogg",
    });
  } catch (e) {
    return { ok: false, description: (e as Error).message };
  }
}

async function mediaToTopic(cfg: InboxConfig, threadId: number, it: RelayMedia, caption: string): Promise<TgResult> {
  const base = { chat_id: cfg.chatId, message_thread_id: threadId, caption };
  if (it.kind === "photo") return telegram.call(cfg.token, "sendPhoto", { ...base, photo: it.url });
  if (it.kind === "video") return telegram.call(cfg.token, "sendVideo", { ...base, video: it.url });
  return voiceToTopic(cfg, threadId, it.url, caption);
}

async function sendToTopic(cfg: InboxConfig, threadId: number, m: RelayMessage): Promise<TgResult> {
  const f = formatRelay(m);
  let last: TgResult = { ok: true };
  for (const it of f.media) {
    last = await mediaToTopic(cfg, threadId, it, mediaCaption(m));
    if (!last.ok && threadGone(last)) return last;
    if (!last.ok) {
      // Ссылка Instagram протухла, файл не скачался или не перекодировался — хотя бы ссылкой.
      console.error(`[tg-inbox] ${it.kind} не показан в теме:`, last.description);
      last = await telegram.call(cfg.token, "sendMessage", {
        chat_id: cfg.chatId, message_thread_id: threadId, parse_mode: "HTML", text: mediaFallback(m, it.kind, it.url),
      });
    }
  }
  if (f.text)
    last = await telegram.call(cfg.token, "sendMessage", {
      chat_id: cfg.chatId, message_thread_id: threadId, text: f.text, parse_mode: "HTML", disable_web_page_preview: true,
    });
  return last;
}

/**
 * Скопировать в тему всё, что ещё не скопировано. Вызывается после каждого нового сообщения (вебхук, опрос, ответ из ядра).
 * Сообщения сначала «забираются» отметкой (вебхук и опрос не скопируют одно и то же дважды); не ушедшие — отметка снимается.
 */
export async function relayConversation(conversationId: string): Promise<{ relayed: number }> {
  const cfg = await inboxConfig();
  if (!cfg) return { relayed: 0 };
  const conv = await conversation(conversationId);
  if (!conv || conv.workspace_id !== cfg.workspaceId) return { relayed: 0 };

  const claimed = (
    await q<RelayMessage & { id: string; sent_at: string }>(
      `update ig_messages set tg_relayed_at = now() where conversation_id = $1 and tg_relayed_at is null
       returning id, direction, source, text, attachments, sent_at`,
      [conversationId],
    )
  ).sort((a, b) => new Date(a.sent_at).getTime() - new Date(b.sent_at).getTime());
  const fresh = claimed.filter((m) => Date.now() - new Date(m.sent_at).getTime() < RELAY_MAX_AGE_H * 3600e3);
  if (!fresh.length) return { relayed: 0 };

  const release = (ids: string[]) =>
    ids.length ? q("update ig_messages set tg_relayed_at = null where id = any($1::uuid[])", [ids]) : Promise.resolve([]);

  let topic: TopicRow | null = null;
  try {
    topic = await ensureTopic(cfg, conv, new Date(fresh[0].sent_at));
  } catch (e) {
    console.error("[tg-inbox] тема:", (e as Error).message);
  }
  if (!topic) {
    await release(fresh.map((m) => m.id));
    return { relayed: 0 };
  }

  let threadId = Number(topic.thread_id);
  let relayed = 0;
  for (let i = 0; i < fresh.length; i++) {
    const m = fresh[i];
    let r = await sendToTopic(cfg, threadId, m);
    if (threadGone(r)) {
      // Тему удалили руками: заводим новую и повторяем.
      await q("delete from tg_inbox_topics where conversation_id = $1", [conv.id]);
      const again = await ensureTopic(cfg, conv, new Date(m.sent_at)).catch(() => null);
      if (again) {
        threadId = Number(again.thread_id);
        r = await sendToTopic(cfg, threadId, m);
      }
    }
    if (!r.ok) {
      console.error("[tg-inbox] сообщение не скопировано:", r.description);
      await release(fresh.slice(i).map((x) => x.id));
      break;
    }
    relayed++;
  }
  if (relayed && fresh.some((m) => m.direction === "in")) await refreshHeader(conv.id).catch(() => {});
  return { relayed };
}

/**
 * Досылка: всё, что не попало в темы (Telegram был недоступен, тема не создалась), уходит со следующим проходом,
 * не дожидаясь нового сообщения человека. Вызывает worker вместе с напоминаниями.
 */
export async function relayPending(): Promise<{ conversations: number; relayed: number }> {
  const cfg = await inboxConfig();
  if (!cfg) return { conversations: 0, relayed: 0 };
  const rows = await q<{ conversation_id: string }>(
    `select distinct m.conversation_id from ig_messages m
       join ig_conversations c on c.id = m.conversation_id
       join social_accounts a on a.id = c.account_id
      where a.workspace_id = $1 and m.tg_relayed_at is null and m.sent_at > now() - make_interval(hours => $2)`,
    [cfg.workspaceId, RELAY_MAX_AGE_H],
  );
  let relayed = 0;
  for (const r of rows) relayed += (await relayConversation(r.conversation_id).catch(() => ({ relayed: 0 }))).relayed;
  return { conversations: rows.length, relayed };
}

/** Для вызова из приёма сообщений: никогда не бросает. */
export async function relaySafe(conversationId: string): Promise<void> {
  try {
    await relayConversation(conversationId);
  } catch (e) {
    console.error("[tg-inbox] копирование в тему:", (e as Error).message);
  }
}

/* ───────── Тема → директ, кнопки ───────── */

type TgMessage = {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  text?: string;
  caption?: string;
  from?: { id: number; is_bot?: boolean; first_name?: string };
  /** У анонимного админа — сама группа (а from — служебный бот GroupAnonymousBot). */
  sender_chat?: { id: number };
  chat: { id: number };
  [k: string]: unknown;
};

/**
 * Писал человек из группы, а не бот. Анонимный админ («Оставаться анонимным» в правах группы)
 * приходит от служебного бота GroupAnonymousBot с sender_chat = сама группа — это менеджер, его пропускать нельзя.
 */
export function fromManager(m: Pick<TgMessage, "from" | "sender_chat" | "chat">): boolean {
  return !m.from?.is_bot || m.sender_chat?.id === m.chat.id;
}

async function replyInThread(cfg: InboxConfig, m: TgMessage, text: string) {
  await telegram.call(cfg.token, "sendMessage", {
    chat_id: m.chat.id, message_thread_id: m.message_thread_id, text, parse_mode: "HTML",
    reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true },
  });
}

/** Сколько держать временный файл после отправки: Instagram забирает его сразу, запас — на всякий случай. */
const TEMP_KEEP_MS = 10 * 60e3;

/** Файл из сообщения Telegram → директ: скачать, при необходимости перекодировать, отдать Instagram ссылкой. */
async function mediaToDirect(cfg: InboxConfig, conversationId: string, p: TgMedia): Promise<{ ok: boolean; error?: string }> {
  const { replyWindow, sendAttachmentToConversation } = await import("./messages");
  const c = await one<{ last_incoming_at: string | null }>("select last_incoming_at from ig_conversations where id = $1", [conversationId]);
  // Окно проверяем до скачивания: незачем качать и перекодировать то, что Instagram не примет.
  if (!c || !replyWindow(c.last_incoming_at).open) return { ok: false, error: "Окно ответа закрыто" };
  const file = await telegram.download(cfg.token, p.fileId);
  if ("error" in file) return { ok: false, error: `Telegram не отдал файл: ${file.error}` };
  let data = file.data;
  if (p.toM4a) {
    try {
      data = await media.convert(data, "m4a");
    } catch (e) {
      console.error("[tg-inbox] перекодирование:", (e as Error).message);
      return { ok: false, error: "не удалось перекодировать звук" };
    }
  }
  if (data.length > IG_LIMIT_MB[p.type] * MB) return { ok: false, error: `файл больше ${IG_LIMIT_MB[p.type]} МБ — Instagram не примет` };
  const saved = await saveTemp(data, p.ext);
  try {
    return await sendAttachmentToConversation(conversationId, { type: p.type, url: saved.url }, { fromTelegram: true });
  } finally {
    setTimeout(() => void removeTemp(saved.key), TEMP_KEEP_MS).unref();
  }
}

function failureText(error: string | undefined, partly: boolean): string {
  if (/окно ответа закрыто/i.test(error ?? ""))
    return "⚠️ Не ушло: человек писал больше 24 часов назад, Instagram такие ответы не принимает. Ответьте из приложения Instagram — ответ появится здесь.";
  return `⚠️ ${partly ? "Файл ушёл, а подпись — нет" : "Не ушло в директ"}: ${esc(error ?? "ошибка Instagram")}`;
}

/** Сообщение менеджера в теме человека → в директ Instagram: вложение (если есть), потом текст или подпись. */
async function handleTopicMessage(cfg: InboxConfig, m: TgMessage): Promise<void> {
  if (!fromManager(m)) return;
  if (String(m.chat.id) !== cfg.chatId || !m.is_topic_message || !m.message_thread_id) return;
  const t = await one<TopicRow>("select * from tg_inbox_topics where chat_id = $1 and thread_id = $2", [cfg.chatId, m.message_thread_id]);
  if (!t) return; // тема клиента бота KMotors или служебная — не наша
  const body = (m.text ?? m.caption ?? "").trim();
  if (body.startsWith("!") || body.startsWith("/")) return;
  const picked = pickTelegramMedia(m);
  if (picked && "refuse" in picked) {
    await replyInThread(cfg, m, `⚠️ ${esc(picked.refuse)}`);
    return;
  }
  if (!picked && !body) return;

  if (picked) {
    const r = await mediaToDirect(cfg, t.conversation_id, picked);
    if (!r.ok) {
      await replyInThread(cfg, m, failureText(r.error, false));
      return;
    }
  }
  if (body) {
    const { replyToConversation } = await import("./messages");
    const r = await replyToConversation(t.conversation_id, body, { fromTelegram: true });
    if (!r.ok) {
      await replyInThread(cfg, m, failureText(r.error, Boolean(picked)));
      return;
    }
  }
  const react = await telegram.call(cfg.token, "setMessageReaction", {
    chat_id: m.chat.id, message_id: m.message_id, reaction: [{ type: "emoji", emoji: "👍" }],
  });
  if (!react.ok) await replyInThread(cfg, m, "✅ Ушло в директ");
  await refreshHeader(t.conversation_id).catch(() => {});
}

/** Кнопка этапа в шапке → этап лида в CRM. */
async function handleCallback(cfg: InboxConfig, cq: any): Promise<void> {
  const answer = (text: string) => telegram.call(cfg.token, "answerCallbackQuery", { callback_query_id: cq.id, text });
  const p = parseStageCallback(cq.data);
  if (!p || String(cq.message?.chat?.id) !== cfg.chatId) {
    await answer("");
    return;
  }
  const lead = await one<{ workspace_id: string; conversation_id: string | null; stage: Stage }>(
    "select workspace_id, conversation_id, stage from leads where id = $1",
    [p.leadId],
  );
  if (!lead || lead.workspace_id !== cfg.workspaceId) {
    await answer("Лид не найден");
    return;
  }
  if (lead.stage !== p.stage) {
    const { updateLead } = await import("./leads");
    await updateLead(lead.workspace_id, p.leadId, { stage: p.stage });
  }
  await answer(`Этап: ${STAGES[p.stage]}`);
  if (lead.conversation_id) await refreshHeader(lead.conversation_id).catch(() => {});
}

// Апдейты, которые уже разобрали: KMotors может переслать один и тот же повторно (Telegram повторил вебхук).
const seenUpdates = new Set<number>();
function firstTime(updateId: unknown): boolean {
  if (typeof updateId !== "number") return true;
  if (seenUpdates.has(updateId)) return false;
  seenUpdates.add(updateId);
  if (seenUpdates.size > 1000) seenUpdates.delete(seenUpdates.values().next().value!);
  return true;
}

/**
 * Апдейт Telegram, пересланный ботом KMotors: сообщение в теме ядра или нажатие кнопки этапа.
 * Ничего не бросает — пересылающему не нужно знать о наших ошибках.
 */
export async function handleUpdate(update: any): Promise<void> {
  const cfg = await inboxConfig();
  if (!cfg || !firstTime(update?.update_id)) return;
  try {
    if (update?.callback_query) await handleCallback(cfg, update.callback_query);
    else if (update?.message) await handleTopicMessage(cfg, update.message);
  } catch (e) {
    console.error("[tg-inbox] апдейт:", (e as Error).message);
  }
}

/* ───────── Напоминания и запуск ───────── */

/** Напомнить в теме, что человек ждёт ответа. Вызывает worker раз в несколько минут. */
export async function remindWaiting(now = new Date()): Promise<{ sent: number }> {
  const cfg = await inboxConfig();
  if (!cfg) return { sent: 0 };
  const rows = await q<{ id: string; last_incoming_at: string; tg_remind_for: string | null; tg_remind_count: number; thread_id: string }>(
    `select c.id, c.last_incoming_at, c.tg_remind_for, c.tg_remind_count, t.thread_id
       from ig_conversations c
       join tg_inbox_topics t on t.conversation_id = c.id
       join social_accounts a on a.id = c.account_id
       left join leads l on l.conversation_id = c.id
      where a.workspace_id = $1 and c.status = 'new' and c.last_incoming_at > $2::timestamptz - interval '24 hours'
        and coalesce(l.stage, 'contact') not in ('not_lead', 'lost', 'paid')`,
    [cfg.workspaceId, now.toISOString()],
  );
  let sent = 0;
  for (const r of rows) {
    const same = r.tg_remind_for && new Date(r.tg_remind_for).getTime() === new Date(r.last_incoming_at).getTime();
    const count = same ? r.tg_remind_count : 0;
    const waiting = (now.getTime() - new Date(r.last_incoming_at).getTime()) / 3600e3;
    const kind = reminderDue(waiting, count);
    if (!kind) continue;
    const res = await telegram.call(cfg.token, "sendMessage", {
      chat_id: cfg.chatId, message_thread_id: Number(r.thread_id), text: reminderText(kind, waiting),
    });
    if (!res.ok) {
      console.error("[tg-inbox] напоминание не ушло:", res.description);
      continue;
    }
    await q("update ig_conversations set tg_remind_for = last_incoming_at, tg_remind_count = $2 where id = $1", [r.id, kind]);
    sent++;
  }
  return { sent };
}

/**
 * Проверка при запуске worker'а: токен живой, бот — админ группы с «Управлением темами», кто получает апдейты.
 * Только читает (getMe, getChatMember, getWebhookInfo): вебхук принадлежит KMotors, его не трогаем.
 */
export async function checkBot(): Promise<string> {
  const cfg = await inboxConfig();
  if (!cfg) return "выключено: нет TG_INBOX_BOT_TOKEN / TG_INBOX_CHAT_ID";
  const me = await telegram.call(cfg.token, "getMe", {});
  if (!me.ok) return `токен не подошёл: ${me.description}`;
  const member = await telegram.call(cfg.token, "getChatMember", { chat_id: cfg.chatId, user_id: me.result?.id });
  const status = member.result?.status;
  const rights =
    status !== "administrator" ? " ⚠️ бот не админ группы — темы создать не сможет"
    : member.result?.can_manage_topics === false ? " ⚠️ у бота нет права «Управление темами»"
    : "";
  const hook = await telegram.call(cfg.token, "getWebhookInfo", {});
  const url = String(hook.result?.url ?? "");
  const host = url ? (() => { try { return new URL(url).host; } catch { return "?"; } })() : "";
  return `бот @${me.result?.username ?? "?"}${rights}; апдейты получает ${host || "никто (вебхук не задан)"} и пересылает в /api/v1/telegram/updates`;
}
