// Лиды: справочники (этапы, сегменты, продукты, площадки), типы и чистые помощники — без базы,
// чтобы их можно было брать на клиентских страницах и в тестах. Работа с базой — в leads.ts.

export const STAGES = {
  contact: "Контакт",
  dialog: "Диалог",
  calc: "Расчёт",
  contract: "Договор",
  paid: "Оплата",
  silent: "Молчит",
  lost: "Отказ",
  not_lead: "Не клиент",
} as const;
export const SEGMENTS = {
  buyer: "Покупатель машины",
  owner: "Машина уже есть",
  report: "Отчёт по VIN",
  law: "Вопрос о законе",
  other: "Другое",
} as const;
export const PRODUCTS = {
  korea: "Привоз из Кореи",
  japan: "Привоз из Японии",
  china: "Привоз из Китая",
  report: "Отчёт $6",
  order: "Под заказ: мото, трактор",
  customs: "Помощь с оформлением",
} as const;
export const PLATFORMS = {
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
  threads: "Threads",
  telegram: "Telegram",
  site: "Сайт",
  other: "Другое",
} as const;
export const CHANNELS = { instagram: "Instagram", telegram: "Telegram", site: "Сайт", other: "Другое" } as const;
export const SOURCES = {
  comment: "Кодовая фраза",
  dm: "Написал в директ",
  bot: "Заявка из бота",
  site: "Форма на сайте",
  manual: "Вручную",
} as const;

export type Stage = keyof typeof STAGES;
export type Segment = keyof typeof SEGMENTS;
export type Product = keyof typeof PRODUCTS;
export type Platform = keyof typeof PLATFORMS;
export type Channel = keyof typeof CHANNELS;
export type Source = keyof typeof SOURCES;

/** Этапы, на которых с человеком ещё работаем. */
export const ACTIVE_STAGES: Stage[] = ["contact", "dialog", "calc", "contract"];

/** Вкладки списка: страница «Лиды» и MCP list_leads. */
export type LeadFilter = "active" | "overdue" | "paid" | "closed" | "not_lead" | "all";
export const FILTERS: Record<LeadFilter, { label: string; sql: string }> = {
  active: { label: "В работе", sql: "l.stage in ('contact','dialog','calc','contract')" },
  overdue: { label: "Просрочено", sql: "l.stage in ('contact','dialog','calc','contract') and l.due_on < $TODAY" },
  paid: { label: "Оплатили", sql: "l.stage = 'paid'" },
  closed: { label: "Молчат и отказ", sql: "l.stage in ('silent','lost')" },
  not_lead: { label: "Не клиенты", sql: "l.stage = 'not_lead'" },
  all: { label: "Все", sql: "l.stage <> 'not_lead'" },
};

export type LeadInput = {
  account_id?: string | null;
  channel?: Channel;
  username?: string | null;
  display_name?: string | null;
  platform?: Platform;
  source?: Source;
  source_label?: string | null;
  media_permalink?: string | null;
  code_phrase?: string | null;
  segment?: Segment | null;
  wants?: string | null;
  stage?: Stage;
  next_step?: string | null;
  due_on?: string | null;
  product?: Product | null;
  deal_amount?: number | null;
  revenue?: number | null;
  notes?: string | null;
  comment_id?: string | null;
  conversation_id?: string | null;
  external_ref?: string | null;
};

export type Lead = {
  id: string;
  workspace_id: string;
  account_id: string | null;
  channel: Channel;
  username: string | null;
  display_name: string | null;
  platform: Platform;
  source: Source;
  source_label: string | null;
  media_permalink: string | null;
  code_phrase: string | null;
  segment: Segment | null;
  wants: string | null;
  stage: Stage;
  next_step: string | null;
  due_on: string | null; // YYYY-MM-DD
  product: Product | null;
  deal_amount: number | null;
  revenue: number | null;
  notes: string | null;
  comment_id: string | null;
  conversation_id: string | null;
  external_ref: string | null;
  created_at: Date;
  updated_at: Date;
};

/** Лид в списке: плюс ролик из комментария и состояние диалога в директе. */
export type ListedLead = Lead & {
  comment_text: string | null;
  conversation_status: string | null;
  last_incoming_at: Date | null;
};

/* ───────── Мелкие помощники (чистые, покрыты тестами) ───────── */

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е");

/** «@Nick » → «Nick»; пусто → null. */
export function cleanUsername(s: string | null | undefined): string | null {
  const v = (s ?? "").trim().replace(/^@+/, "").trim();
  return v || null;
}

/** Метка deep-link бота (`?start=ig_morning`) → площадка, откуда пришёл человек. Пустая метка — написал боту сам. */
export function platformFromLabel(label: string | null | undefined): Platform {
  const head = (label ?? "").trim().split("_")[0].toLowerCase();
  if (!head) return "telegram";
  const map: Record<string, Platform> = {
    ig: "instagram", tt: "tiktok", yt: "youtube", th: "threads", tg: "telegram",
    car: "site", sold: "site", part: "site", website: "site",
  };
  return map[head] ?? "other";
}

/** Сегмент и продукт по кодовой фразе: «ХОЧУ ОТЧЁТ» — отчёт по VIN, «ХОЧУ РАСЧЁТ» — покупатель, «ПАМЯТКА» — вопрос о законе. */
export function guessFromPhrase(phrase: string | null | undefined): { segment: Segment | null; product: Product | null } {
  const t = norm(phrase ?? "");
  if (/отчет|vin/.test(t)) return { segment: "report", product: "report" };
  if (/расчет|рассчет|посчита/.test(t)) return { segment: "buyer", product: null };
  if (/памятк/.test(t)) return { segment: "law", product: null };
  return { segment: null, product: null };
}

/** Сегодняшняя дата в часовом поясе бренда, YYYY-MM-DD. */
export function todayIn(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * Менять ли этап, когда человек написал в директ.
 * Контакт и «молчит» → диалог, если это ответ нам: мы писали раньше (в диалоге или личным сообщением по комментарию)
 * или лид появился не из директа (кодовая фраза, ручной, бот). Первое сообщение незнакомца — это ещё контакт.
 */
export function stageAfterIncoming(lead: { stage: Stage; source: Source }, weWroteBefore: boolean): Stage | null {
  if (lead.stage !== "contact" && lead.stage !== "silent") return null;
  if (lead.source !== "dm" || weWroteBefore) return "dialog";
  return lead.stage === "silent" ? "contact" : null;
}

/** Поиск по нику, имени, «что хочет» и заметкам: % и _ в запросе — обычные символы. */
export function likePattern(search: string): string {
  return "%" + search.trim().replace(/^@+/, "").replace(/[\\%_]/g, (m) => "\\" + m) + "%";
}

/* ───────── Личные данные: в лидах не храним ───────── */

const MONEY = /\d[\d\s.,]*\s*(₽|руб|млн|тыс|\$|₩|вон|usd|krw)/gi;
const PHONE_OR_DOC = /\+?\d(?:[\s\-()]*\d){9,}/g; // 10+ цифр подряд с пробелами, дефисами, скобками
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g;

/** Что из личного нашлось в тексте: телефон или номер документа (10+ цифр, не сумма), e-mail. */
export function findPersonal(...texts: (string | null | undefined)[]): "phone" | "email" | null {
  const t = texts.filter(Boolean).join("\n");
  if (EMAIL.test(t)) return (EMAIL.lastIndex = 0), "email";
  EMAIL.lastIndex = 0;
  const hit = PHONE_OR_DOC.test(t.replace(MONEY, ""));
  PHONE_OR_DOC.lastIndex = 0;
  return hit ? "phone" : null;
}

/** Заявка из бота или с сайта: телефоны, номера документов и e-mail заменяем на «[скрыто]», а не теряем всю заявку. */
export function redactPersonal(text: string | null | undefined): string | null {
  if (!text) return text ?? null;
  const moneyKept: string[] = [];
  const masked = text.replace(MONEY, (m) => `\u0000${moneyKept.push(m) - 1}\u0000`);
  return masked
    .replace(EMAIL, "[скрыто]")
    .replace(PHONE_OR_DOC, "[скрыто]")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => moneyKept[Number(i)]);
}
