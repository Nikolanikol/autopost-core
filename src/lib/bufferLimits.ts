// Лимиты Buffer API: разбор заголовков RateLimit и решения «можно ли сейчас читать». Без сети и БД, покрыто тестами.
// Buffer Free: 150 запросов за 15 минут и 600 за сутки на весь аккаунт — все ключи и MCP-подключения вместе
// (https://developers.buffer.com/guides/api-limits.md). Ответ 429 квоту не тратит и блокировку не продлевает.

export type LimitWindow = {
  name: string;
  /** Длина окна, с (900, 86400, 2592000); null — Buffer не прислал политику. */
  seconds: number | null;
  quota: number | null;
  remaining: number;
  /** Когда окно сбросится, мс от эпохи. */
  resetAt: number;
};

/** Сколько запросов в окне не тратим на чтение: их оставляем публикациям (создать, перенести, удалить пост). */
const READ_RESERVE_BY_SECONDS: Record<number, number> = { 900: 10, 86400: 60, 2592000: 150 };
const READ_RESERVE_BY_NAME: Record<string, number> = { "15m": 10, "24h": 60, "30d": 150 };

/** Записи заголовка вида `"15m"; r=140; t=187, "24h"; r=0; t=23202` → имя и параметры. */
function entries(header: string | null | undefined) {
  if (!header) return [];
  return header
    .split(/,\s*(?=")/)
    .map((part) => {
      const [first, ...params] = part.split(";").map((x) => x.trim());
      const name = first.replace(/^"|"$/g, "");
      const values: Record<string, string> = {};
      for (const p of params) {
        const i = p.indexOf("=");
        if (i > 0) values[p.slice(0, i).trim()] = p.slice(i + 1).trim();
      }
      return { name, values };
    })
    .filter((e) => e.name);
}

/** Окна лимитов из заголовков `RateLimit` (r — осталось, t — секунд до сброса) и `RateLimit-Policy` (q — квота, w — длина окна). */
export function parseRateLimit(ratelimit: string | null | undefined, policy: string | null | undefined, now: number): LimitWindow[] {
  const policies = new Map(entries(policy).map((e) => [e.name, e.values]));
  return entries(ratelimit)
    .filter((e) => e.values.r != null && e.values.t != null && Number.isFinite(Number(e.values.r)) && Number.isFinite(Number(e.values.t)))
    .map((e) => {
      const p = policies.get(e.name);
      const num = (v: string | undefined) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
      return {
        name: e.name,
        seconds: num(p?.w),
        quota: num(p?.q),
        remaining: Number(e.values.r),
        resetAt: now + Number(e.values.t) * 1000,
      };
    });
}

function readReserve(w: LimitWindow) {
  return (w.seconds != null ? READ_RESERVE_BY_SECONDS[w.seconds] : undefined) ?? READ_RESERVE_BY_NAME[w.name] ?? 0;
}

/** Окно, из-за которого чтение сейчас откладываем (осталось не больше резерва и сброс ещё впереди); null — читать можно. */
export function readBlockedBy(windows: LimitWindow[], now: number): LimitWindow | null {
  return windows.filter((w) => w.resetAt > now && w.remaining <= readReserve(w)).sort((a, b) => b.resetAt - a.resetAt)[0] ?? null;
}

/** «суточный», «15-минутный», «30-дневный» — по длине окна, иначе по имени. */
export function windowLabel(w: Pick<LimitWindow, "name" | "seconds"> | string | null | undefined): string {
  const name = typeof w === "string" ? w : w?.name;
  const seconds = typeof w === "object" && w ? w.seconds : null;
  if (seconds === 86400 || name === "24h") return "суточный";
  if (seconds === 900 || name === "15m") return "15-минутный";
  if (seconds === 2592000 || name === "30d") return "30-дневный";
  return name ? `«${name}»` : "";
}

/** «6 ч 27 мин», «3 мин», «меньше минуты». */
export function waitText(ms: number): string {
  const min = Math.ceil(ms / 60_000);
  if (min <= 0) return "меньше минуты";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h} ч ${m} мин` : `${h} ч`) : `${m} мин`;
}

/** Секунды из Retry-After (число секунд или HTTP-дата); null — не разобрать. */
export function retryAfterMs(header: string | null | undefined, now: number): number | null {
  if (!header) return null;
  const n = Number(header);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

const QUEUE_RECHECK_MIN_MS = 5 * 60_000;
const QUEUE_RECHECK_MAX_MS = 60 * 60_000;
const QUEUE_PUBLISH_GRACE_MS = 3 * 60_000;
const QUEUE_STUCK_MS = 15 * 60_000;
const QUEUE_STUCK_RECHECK_MS = 30 * 60_000;

/**
 * Когда воркеру снова спрашивать Buffer об очереди канала. Место освобождается, когда выходит ближайший
 * запланированный пост (+3 мин на публикацию), но не чаще раза в 5 минут и не реже раза в час (ручные удаления в Buffer).
 * Если ближайший пост давно должен был выйти, а всё ещё в очереди — раз в 30 минут, чтобы не долбить Buffer.
 */
export function nextQueueCheck(scheduledDue: number[], now: number): number {
  if (!scheduledDue.length) return now + QUEUE_RECHECK_MAX_MS;
  const earliest = Math.min(...scheduledDue);
  if (earliest + QUEUE_STUCK_MS < now) return now + QUEUE_STUCK_RECHECK_MS;
  const at = earliest + QUEUE_PUBLISH_GRACE_MS;
  return Math.min(Math.max(at, now + QUEUE_RECHECK_MIN_MS), now + QUEUE_RECHECK_MAX_MS);
}
