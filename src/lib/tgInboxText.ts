// «Одно окно» (директ Instagram ↔ темы Telegram): тексты шапки, сообщений и напоминаний, кнопки этапов —
// чистые функции без базы, чтобы их можно было проверять отдельно. Работа с базой и Telegram — в tgInbox.ts.

import { STAGES, type Stage } from "./leadRules";

export const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/* ───────── Тексты: шапка, сообщения, напоминания (чистые функции) ───────── */

export const WINDOW_H = 24;

export function windowLeftH(lastIncomingAt: string | Date | null, now = new Date()): number {
  if (!lastIncomingAt) return 0;
  return Math.max(0, WINDOW_H - (now.getTime() - new Date(lastIncomingAt).getTime()) / 3600e3);
}

const hoursRu = (h: number) => {
  const n = Math.max(1, Math.floor(h));
  const d = n % 10, dd = n % 100;
  return `${n} ${d === 1 && dd !== 11 ? "час" : d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? "часа" : "часов"}`;
};

export type HeaderData = {
  username: string | null;
  participantId: string;
  lead: { id: string; stage: Stage; wants: string | null; next_step: string | null; due_on: string | null } | null;
  lastIncomingAt: string | Date | null;
  baseUrl: string | null;
};

export function headerText(h: HeaderData, now = new Date()): string {
  const who = h.username ? `@${esc(h.username)}` : `id ${esc(h.participantId)}`;
  const lines = [`📷 <b>Instagram · ${who}</b>${h.username ? ` · <a href="https://instagram.com/${encodeURIComponent(h.username)}">профиль</a>` : ""}`];
  if (h.lead) {
    const card = h.baseUrl ? ` · <a href="${esc(h.baseUrl)}/leads?t=all&amp;q=${encodeURIComponent(h.username ?? "")}">карточка</a>` : "";
    lines.push(`🗂 Этап: <b>${STAGES[h.lead.stage]}</b>${card}`);
    if (h.lead.wants) lines.push(`🚗 ${esc(clip(h.lead.wants, 300))}`);
    if (h.lead.next_step) lines.push(`➡️ ${esc(clip(h.lead.next_step, 300))}${h.lead.due_on ? ` · срок ${esc(h.lead.due_on)}` : ""}`);
  } else {
    lines.push("🗂 В лидах пока нет");
  }
  const left = windowLeftH(h.lastIncomingAt, now);
  lines.push(
    left > 0
      ? `⏳ Окно ответа: ещё ${hoursRu(left)}`
      : "⏳ Окно ответа закрыто — ответить можно только из приложения Instagram",
  );
  lines.push("", "<i>Пишите в этой теме — текст, фото, видео и голосовые уйдут в директ. Начните с «!» — заметка, человеку не уйдёт.</i>");
  return lines.join("\n");
}

const KEYBOARD_ROWS: Stage[][] = [["dialog", "calc", "contract"], ["paid", "silent", "lost", "not_lead"]];

/** Кнопки этапов в шапке. callback_data: «ls:<id лида>:<этап>» (до 64 байт). */
export function stageKeyboard(leadId: string | null, current: Stage | null) {
  if (!leadId) return undefined;
  return {
    inline_keyboard: KEYBOARD_ROWS.map((row) =>
      row.map((s) => ({ text: s === current ? `• ${STAGES[s]}` : STAGES[s], callback_data: `ls:${leadId}:${s}` })),
    ),
  };
}

export function parseStageCallback(data: string | undefined): { leadId: string; stage: Stage } | null {
  const m = /^ls:([0-9a-f-]{36}):([a-z_]+)$/.exec(data ?? "");
  if (!m || !(m[2] in STAGES)) return null;
  return { leadId: m[1], stage: m[2] as Stage };
}

export type RelayMessage = {
  direction: "in" | "out";
  source: "webhook" | "poll" | "api";
  text: string;
  attachments: { type: string; url: string | null }[];
};

const ATTACH_LABEL: Record<string, string> = {
  image: "фото", video: "видео", audio: "голосовое", file: "файл", share: "пост", ig_reel: "ролик", reel: "ролик",
  story_mention: "упоминание в истории", unsupported: "вложение, которое API не показывает",
};

export type RelayMedia = { kind: "photo" | "voice" | "video"; url: string };

/** Подпись к фото, голосовому или видео в теме: кто прислал. */
export function mediaCaption(m: Pick<RelayMessage, "direction" | "source">): string {
  return m.direction === "in" ? "👤" : m.source === "api" ? "🖥 отправлено из ядра" : "📱 ответили из Instagram";
}

/** Если файл не удалось показать в теме — хотя бы ссылкой. */
export function mediaFallback(m: Pick<RelayMessage, "direction">, kind: RelayMedia["kind"], url: string): string {
  const label = { photo: "фото", voice: "голосовое", video: "видео" }[kind];
  return `${m.direction === "in" ? "👤 " : ""}📎 ${label} — <a href="${esc(url)}">открыть</a>`;
}

/**
 * Как сообщение выглядит в теме. Фото, голосовые и видео со ссылкой отправляются в тему файлами (media),
 * остальное (пост, ролик, упоминание в истории) — строкой со ссылкой в тексте.
 */
export function formatRelay(m: RelayMessage): { text: string | null; media: RelayMedia[] } {
  const head = m.direction === "in" ? "👤 " : m.source === "api" ? "🖥 <i>Отправлено из ядра:</i>\n" : "📱 <i>Ответили из Instagram:</i>\n";
  const KIND: Record<string, RelayMedia["kind"]> = { image: "photo", audio: "voice", video: "video" };
  const media = m.attachments.filter((a) => KIND[a.type] && a.url).map((a) => ({ kind: KIND[a.type], url: a.url! }));
  const other = m.attachments
    .filter((a) => !(KIND[a.type] && a.url))
    .map((a) => `📎 ${ATTACH_LABEL[a.type] ?? a.type}${a.url ? ` — <a href="${esc(a.url)}">открыть</a>` : ""}`);
  const body = [m.text ? esc(clip(m.text, 3500)) : "", ...other].filter(Boolean).join("\n");
  return { text: body ? head + body : null, media };
}

/* ───────── Вложения из темы в директ ───────── */

/** Больше этого бот не может скачать из Telegram. */
export const TG_DOWNLOAD_MB = 20;
/** Лимиты Instagram на вложения в директ. */
export const IG_LIMIT_MB = { image: 8, audio: 25, video: 25, file: 25 } as const;

export type TgMedia = {
  type: "image" | "audio" | "video" | "file";
  fileId: string;
  size: number | null;
  ext: string;
  /** Голосовые Telegram — OGG/Opus, Instagram такой не принимает: перекодируем в M4A (AAC). */
  toM4a: boolean;
};

const UNSUPPORTED_TEXT = "Это в директ не уходит — только текст, фото, видео, голосовые и PDF.";

const mb = (bytes: number) => Math.ceil(bytes / 1048576);

/**
 * Что из сообщения Telegram можно отправить в директ: файл и в каком виде, или причина отказа.
 * null — вложения нет (обычный текст).
 */
export function pickTelegramMedia(m: Record<string, any>): TgMedia | { refuse: string } | null {
  const pick = (): TgMedia | { refuse: string } | null => {
    const f = (x: any, type: TgMedia["type"], ext: string, toM4a = false): TgMedia => ({
      type, fileId: String(x.file_id), size: typeof x.file_size === "number" ? x.file_size : null, ext, toM4a,
    });
    if (Array.isArray(m.photo) && m.photo.length) return f(m.photo[m.photo.length - 1], "image", ".jpg");
    if (m.voice) return f(m.voice, "audio", ".m4a", true);
    if (m.audio) return f(m.audio, "audio", ".m4a", true);
    if (m.video_note) return f(m.video_note, "video", ".mp4");
    if (m.animation) return f(m.animation, "video", ".mp4");
    const VIDEO_EXT: Record<string, string> = { "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm" };
    if (m.video) {
      const ext = VIDEO_EXT[m.video.mime_type ?? "video/mp4"];
      return ext ? f(m.video, "video", ext) : { refuse: "Такое видео Instagram не примет — нужен MP4 или MOV." };
    }
    if (m.document) {
      const mime = String(m.document.mime_type ?? "");
      const IMAGE_EXT: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif" };
      if (IMAGE_EXT[mime]) return f(m.document, "image", IMAGE_EXT[mime]);
      if (VIDEO_EXT[mime]) return f(m.document, "video", VIDEO_EXT[mime]);
      if (mime === "application/pdf") return f(m.document, "file", ".pdf");
      if (mime.startsWith("audio/")) return f(m.document, "audio", ".m4a", true);
      return { refuse: "Такой файл Instagram не принимает — уходят фото, видео, голосовые и PDF." };
    }
    if (m.sticker) return { refuse: "Стикеры в директ не уходят." };
    if (["location", "venue", "contact", "poll", "dice", "game", "story", "paid_media"].some((k) => k in m)) return { refuse: UNSUPPORTED_TEXT };
    return null;
  };
  const r = pick();
  if (!r || "refuse" in r || r.size == null) return r;
  const limit = Math.min(TG_DOWNLOAD_MB, IG_LIMIT_MB[r.type]);
  if (r.size > limit * 1048576)
    return { refuse: `Файл ${mb(r.size)} МБ — сюда можно до ${limit} МБ. Отправьте его из приложения Instagram.` };
  return r;
}

/** Какое напоминание пора отправить: 1 — «ждёт больше часа», 2 — «окно скоро закроется», null — никакое. */
export function reminderDue(hoursWaiting: number, sentAlready: number): 1 | 2 | null {
  const left = WINDOW_H - hoursWaiting;
  if (left <= 0) return null;
  if (sentAlready === 0 && hoursWaiting >= 1) return left <= 4 ? 2 : 1;
  if (sentAlready === 1 && left <= 4) return 2;
  return null;
}

export function reminderText(kind: 1 | 2, hoursWaiting: number): string {
  const left = WINDOW_H - hoursWaiting;
  return kind === 1
    ? `⏰ Ждёт ответа ${hoursRu(hoursWaiting)}. Окно Instagram закроется через ${hoursRu(left)}.`
    : `⏰ Окно Instagram закроется через ${hoursRu(left)} — потом ответить можно будет только из приложения.`;
}
