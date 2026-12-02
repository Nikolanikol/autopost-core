/** Чистые функции календаря: подписи, значки и клиентский фильтр уже загруженных постов. */
export type CalPostLike = { sourceKeys: string[] };

export function captionSnippet(text: string | null | undefined, max = 22) {
  const s = (text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Короткое имя канала без названия площадки: «@логин» для прямых, имя для Buffer. */
export function shortChannelName(opts: { username?: string | null; displayName?: string | null; name?: string | null }) {
  if (opts.username) return `@${opts.username}`;
  return opts.displayName || opts.name || "канал";
}

export function filterPosts<T extends CalPostLike>(posts: T[], account: string | null) {
  return account ? posts.filter((p) => p.sourceKeys.includes(account)) : posts;
}

/** Значение ?account= допустимо только если такой источник есть среди фильтров. */
export function validAccount(account: string | null | undefined, ids: string[]) {
  return account && ids.includes(account) ? account : null;
}

export function calendarHref(month: string | null, account: string | null) {
  const p = new URLSearchParams();
  if (month) p.set("m", month);
  if (account) p.set("account", account);
  const qs = p.toString();
  return qs ? `/calendar?${qs}` : "/calendar";
}

/** Группирует посты дня по времени «ЧЧ:ММ» в порядке времени (для разделителей по часам в календаре). */
export function groupByTime<T extends { time: string }>(posts: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const p of [...posts].sort((a, b) => a.time.localeCompare(b.time))) {
    const list = groups.get(p.time);
    if (list) list.push(p); else groups.set(p.time, [p]);
  }
  return [...groups.entries()];
}
