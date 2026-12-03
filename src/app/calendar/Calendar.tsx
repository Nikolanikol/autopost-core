"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { PlatformIcon, platformName } from "@/components/PlatformIcon";
import { Button } from "@/components/ui";
import { calendarHref, filterPosts, groupByTime } from "@/lib/calendarView";
import { zonedToUtc } from "@/lib/tz";
import { reschedulePostAction } from "../actions";

export type CalDay = { key: string; day: number; inMonth: boolean; isToday: boolean };
/** Цели поста: куда уходит (аккаунт Instagram или канал Buffer) и что с ней сейчас. */
export type CalTarget = {
  /** «@axiskoreancar» или имя канала Buffer */
  label: string;
  /** instagram | threads | youtube | tiktok | … (в нижнем регистре) */
  platform: string;
  /** queued | processing | published | failed | canceled; у постов Buffer — scheduled, у отложенных — pending */
  status: string;
  error: string | null;
  permalink: string | null;
};
/** Метрики опубликованного поста — сумма по целям, у которых они есть; null, пока цифр нет. */
export type CalMetrics = {
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  saves: number | null;
  shares: number | null;
};
export type CalPost = {
  /** uuid поста ядра, «buffer:<id>» — пост в Buffer, «pending:<id>» — ждёт места в очереди Buffer */
  id: string;
  source: "direct" | "buffer" | "pending";
  /** posts.status: draft | scheduled | publishing | published | partial | failed; у Buffer — scheduled, у отложенных — pending */
  status: string;
  at: string;
  day: string;
  time: string;
  /** Начало подписи для чипа в клетке. */
  caption: string;
  /** Полная подпись (до 600 знаков) — для карточки. */
  text: string;
  /** Куда: «@axiskoreancar, @другой» или имя канала Buffer. */
  accounts: string;
  /** Площадки без повторов, в нижнем регистре. */
  platforms: string[];
  /** id аккаунтов ядра или каналов Buffer, к которым относится пост (для фильтра). */
  sourceKeys: string[];
  kind: "reel" | "image" | "carousel" | "text" | null;
  /** Картинка-превью: обложка рилса (options.cover_url) или первая картинка; null, если нет */
  thumb: string | null;
  /** Первое видео поста — для кадра-превью, когда обложки нет */
  video: string | null;
  targets: CalTarget[];
  metrics: CalMetrics | null;
};
export type CalFilter = { id: string; label: string; title: string; platform: string };

const HEAD = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const HEAD_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const WD = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MON_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const MON_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const STATUSES = ["scheduled", "pending", "publishing", "published", "partial", "failed", "draft"];
const ST_PILL: Record<string, string> = { scheduled: "Запланировано", pending: "Ждут очереди Buffer", publishing: "Публикуется", published: "Опубликовано", partial: "Частично", failed: "Ошибки", draft: "Черновики" };
const ST_ONE: Record<string, string> = { draft: "Черновик", scheduled: "Запланирован", pending: "Ждёт очереди", publishing: "Публикуется", published: "Опубликован", partial: "Частично", failed: "Ошибка", canceled: "Отменён" };
const TG_ST: Record<string, string> = { queued: "в очереди", processing: "публикуется", published: "опубликован", failed: "ошибка", scheduled: "в Buffer", pending: "ждёт места в Buffer", canceled: "отменён" };
const KIND: Record<string, string> = { reel: "▶", carousel: "▦", image: "▣", text: "¶" };
const KIND_NAME: Record<string, string> = { reel: "Рилс / видео", carousel: "Карусель" };
const MX: [keyof CalMetrics, string][] = [["views", "просмотры"], ["reach", "охват"], ["likes", "лайки"], ["comments", "комментарии"], ["saves", "сохранения"], ["shares", "репосты"]];
const MAX_VISIBLE = 4;
const CARD_W = 320;

function fmt(n: number) {
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "").replace(".", ",")} тыс.`;
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function whenLabel(p: CalPost) {
  const [y, m, d] = p.day.split("-").map(Number);
  return `${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${d} ${MON_GEN[m - 1]} · ${p.time}`;
}

function PostCard({ post, rect, onEnter, onLeave }: { post: CalPost; rect: DOMRect; onEnter: () => void; onLeave: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // Обложка не загрузилась (ссылка протухла, файл удалён) — показываем кадр видео или значок, а не «битую» картинку.
  const [imgFailed, setImgFailed] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const vw = window.innerWidth, vh = window.innerHeight, h = el.offsetHeight, w = Math.min(CARD_W, vw - 16), g = 8;
    let left = rect.right + g, top = rect.top;
    if (left + w > vw - g) left = rect.left - w - g;
    if (left < g) {
      // узкий экран: под чипом, а если не влезает — над ним
      left = Math.max(g, Math.min(vw - w - g, rect.left));
      top = rect.bottom + 6 + h > vh - g ? rect.top - h - 6 : rect.bottom + 6;
    }
    top = Math.max(g, Math.min(top, vh - h - g));
    setPos({ left, top });
  }, [rect, post.id]);

  const mx = post.metrics ? MX.filter(([k]) => post.metrics![k] != null) : [];
  return (
    <div
      ref={ref}
      id={`cal-card-${post.id}`}
      role="tooltip"
      className={`cal-card st-${post.status}`}
      style={{ left: pos?.left ?? rect.right, top: pos?.top ?? rect.top, visibility: pos ? "visible" : "hidden" }}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <div className="cal-card-media">
        {post.thumb && !imgFailed ? (
          <img src={post.thumb} alt="" onError={() => setImgFailed(true)} />
        ) : post.video ? (
          // #t=0.1 — чтобы браузер (особенно Safari) показал кадр, а не чёрный прямоугольник
          <video src={`${post.video}#t=0.1`} muted playsInline preload="metadata" />
        ) : (
          <span>{KIND[post.kind ?? ""] ?? "▣"}</span>
        )}
      </div>
      <div className="cal-card-body">
        <div className="cal-card-top">
          <span className="cal-card-when">{whenLabel(post)}</span>
          <span className="cal-card-st">{ST_ONE[post.status] ?? post.status}</span>
        </div>
        {post.targets.length > 0 && (
          <div className="cal-tgs">
            {post.targets.map((t, i) => (
              <div className="cal-tg" key={i}>
                <PlatformIcon platform={t.platform} size={14} />
                <span className="cal-tg-l" title={`${platformName(t.platform)} · ${t.label}`}>{t.label}</span>
                <span className={`cal-tg-s ${t.status}`}>{TG_ST[t.status] ?? t.status}</span>
                {t.permalink && <a href={t.permalink} target="_blank" rel="noreferrer" aria-label="Открыть публикацию">↗</a>}
                {t.error && <div className="cal-tg-e">{t.error}</div>}
              </div>
            ))}
          </div>
        )}
        {post.text && <p className="cal-cap">{post.text}</p>}
        {mx.length > 0 && (
          <div className="cal-mx">
            {mx.map(([k, label]) => (
              <span key={k}>{label} <b>{fmt(post.metrics![k] as number)}</b></span>
            ))}
          </div>
        )}
        {post.status === "scheduled" && <div className="cal-hint">Перетащите на другой день, чтобы перенести</div>}
        {post.status === "pending" && <div className="cal-hint">Ждёт места в очереди Buffer и уйдёт автоматически; перенести нельзя</div>}
      </div>
    </div>
  );
}

export function Calendar({
  days, posts, tz, filters, initialAccount, title, note, prev, next,
}: {
  days: CalDay[];
  posts: CalPost[];
  tz: string;
  filters: CalFilter[];
  initialAccount: string | null;
  title: string;
  note: string;
  prev: string;
  next: string;
}) {
  const [account, setAccount] = useState<string | null>(initialAccount);
  const [over, setOver] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [card, setCard] = useState<{ id: string; rect: DOMRect } | null>(null);
  const showT = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hideT = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dragging = useRef(false);
  const canHover = useRef(true);

  // Если сервер перерисовал страницу с другим фильтром в адресе (переход по ссылке) — подхватываем его.
  useEffect(() => setAccount(initialAccount), [initialAccount]);

  function choose(id: string | null) {
    setAccount(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("account", id);
    else url.searchParams.delete("account");
    window.history.replaceState(window.history.state, "", url);
  }

  const visible = useMemo(() => filterPosts(posts, account), [posts, account]);

  const close = useCallback(() => {
    clearTimeout(showT.current);
    clearTimeout(hideT.current);
    setCard(null);
  }, []);
  const keepOpen = () => clearTimeout(hideT.current);
  const scheduleHide = () => {
    clearTimeout(showT.current);
    clearTimeout(hideT.current);
    hideT.current = setTimeout(() => setCard(null), 150);
  };
  function openFor(id: string, el: HTMLElement, delay: number) {
    if (dragging.current) return;
    clearTimeout(showT.current);
    clearTimeout(hideT.current);
    const go = () => setCard({ id, rect: el.getBoundingClientRect() });
    if (delay) showT.current = setTimeout(go, delay);
    else go();
  }

  useEffect(() => {
    canHover.current = window.matchMedia("(hover: hover)").matches;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".cal-post, .cal-card")) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      clearTimeout(showT.current);
      clearTimeout(hideT.current);
    };
  }, [close]);

  function drop(dayKey: string, postId: string) {
    setOver(null);
    const p = posts.find((x) => x.id === postId);
    if (!p || p.day === dayKey) return;
    const [y, m, d] = dayKey.split("-").map(Number);
    const [h, min] = p.time.split(":").map(Number);
    const at = zonedToUtc(y, m, d, h, min, tz);
    start(async () => {
      const r = await reschedulePostAction(postId, at.toISOString());
      setError(r.error ?? null);
    });
  }

  const byDay = useMemo(() => {
    const m = new Map<string, CalPost[]>();
    for (const p of visible) (m.get(p.day) ?? m.set(p.day, []).get(p.day)!).push(p);
    for (const l of m.values()) l.sort((a, b) => a.time.localeCompare(b.time));
    return m;
  }, [visible]);

  // Сводка — по видимым (с учётом фильтра) постам текущего месяца.
  const sum = useMemo(() => {
    const inMonth = new Set(days.filter((d) => d.inMonth).map((d) => d.key));
    const mp = visible.filter((p) => inMonth.has(p.day));
    const st: Record<string, number> = {};
    const pl: Record<string, number> = {};
    for (const p of mp) {
      st[p.status] = (st[p.status] ?? 0) + 1;
      for (const x of p.platforms) pl[x] = (pl[x] ?? 0) + 1;
    }
    return { total: mp.length, st, pl };
  }, [days, visible]);

  const todayKey = days.find((d) => d.isToday)?.key;
  const cardPost = card ? visible.find((p) => p.id === card.id) : undefined;

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>{title}</h1>
        <div className="row" style={{ gap: 8 }}>
          <Link href={calendarHref(prev, account)}><Button className="ghost">←</Button></Link>
          <Link href={calendarHref(null, account)}><Button className="ghost">Сегодня</Button></Link>
          <Link href={calendarHref(next, account)}><Button className="ghost">→</Button></Link>
          <Link href="/posts/new"><Button>+ Пост</Button></Link>
        </div>
      </div>
      {filters.length >= 2 && (
        <div className="row" style={{ gap: 8, margin: "4px 0 12px" }}>
          <button type="button" className={`pill ${!account ? "on" : ""}`} onClick={() => choose(null)}>Все</button>
          {filters.map((f) => (
            <button key={f.id} type="button" className={`pill ${account === f.id ? "on" : ""}`} title={f.title} onClick={() => choose(f.id)}>
              <PlatformIcon platform={f.platform} /> {f.label}
            </button>
          ))}
        </div>
      )}
      <p className="muted small">{note}</p>
      {error && <div className="alert bad">{error}</div>}

      <div className="cal-sum">
        <span className="cal-pill total">{sum.total ? <>Постов в месяце: <b>{sum.total}</b></> : "В этом месяце постов нет"}</span>
        {STATUSES.concat(Object.keys(sum.st).filter((k) => !STATUSES.includes(k))).filter((k) => sum.st[k]).map((k) => (
          <span key={k} className={`cal-pill st-${k}`}><i />{ST_PILL[k] ?? ST_ONE[k] ?? k} <b>{sum.st[k]}</b></span>
        ))}
        {Object.keys(sum.pl).length > 0 && <span className="cal-sep" />}
        {Object.entries(sum.pl).map(([k, n]) => (
          <span key={k} className="cal-pill"><PlatformIcon platform={k} size={13} />{platformName(k)} <b>{n}</b></span>
        ))}
      </div>
      <div className="cal-legend" aria-label="Цвета статусов">
        {STATUSES.map((k) => (
          <span key={k} className={`st-${k}`}><i />{ST_ONE[k]}</span>
        ))}
      </div>

      <div className={`cal ${pending ? "busy" : ""}`}>
        {HEAD.map((h, i) => (
          <div key={h} className={`cal-head ${i >= 5 ? "we" : ""}`}>
            <span className="full">{h}</span>
            <span className="short">{HEAD_SHORT[i]}</span>
          </div>
        ))}
        {days.map((d, i) => {
          const list = byDay.get(d.key) ?? [];
          const open = expanded.has(d.key);
          const shown = open ? list : list.slice(0, MAX_VISIBLE);
          const mon = Number(d.key.slice(5, 7)) - 1;
          const cls = ["cal-day", i % 7 >= 5 && "we", !d.inMonth && "out", d.isToday && "today", todayKey && d.key < todayKey && "past", over === d.key && "over"]
            .filter(Boolean)
            .join(" ");
          return (
            <div
              key={d.key}
              className={cls}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(d.key);
              }}
              onDragLeave={() => setOver((o) => (o === d.key ? null : o))}
              onDrop={(e) => drop(d.key, e.dataTransfer.getData("text/post"))}
            >
              <div className="cal-dh">
                <span className="cal-num">
                  {d.day}
                  {d.day === 1 && <span className="cal-mon"> {MON_SHORT[mon]}</span>}
                </span>
                {d.isToday && <span className="cal-now">сегодня</span>}
                {list.length > 0 && <span className="cal-cnt" title="Постов в этот день">{list.length}</span>}
              </div>
              {groupByTime(shown).map(([time, items], gi) => (
                // Посты одного времени — одной группой: заголовок «ЧЧ:ММ» и линия-разделитель между группами.
                <div key={time} className={`cal-slot${gi ? " sep" : ""}`}>
                  <div className="cal-time">{time}</div>
                  {items.map((p) => {
                    const drag = p.status === "scheduled";
                    return (
                      <div
                        key={p.id}
                        className={`cal-post st-${p.status} ${card?.id === p.id ? "active" : ""}`}
                        tabIndex={0}
                        draggable={drag}
                        aria-describedby={card?.id === p.id ? `cal-card-${p.id}` : undefined}
                        onDragStart={(e) => {
                          dragging.current = true;
                          close();
                          e.dataTransfer.setData("text/post", p.id);
                        }}
                        onDragEnd={() => {
                          dragging.current = false;
                        }}
                        onMouseEnter={(e) => canHover.current && openFor(p.id, e.currentTarget, 120)}
                        onMouseLeave={scheduleHide}
                        onFocus={(e) => canHover.current && openFor(p.id, e.currentTarget, 0)}
                        onBlur={scheduleHide}
                        onClick={(e) => {
                          if (canHover.current) return;
                          if (card?.id === p.id) close();
                          else openFor(p.id, e.currentTarget, 0);
                        }}
                      >
                        {p.thumb && (
                          <img
                            className="cal-thumb"
                            src={p.thumb}
                            alt=""
                            loading="lazy"
                            draggable={false}
                            onError={(e) => (e.currentTarget.style.display = "none")}
                          />
                        )}
                        <span className="cal-icons">
                          {p.platforms.map((pl) => <PlatformIcon key={pl} platform={pl} size={13} />)}
                        </span>
                        {p.kind && KIND_NAME[p.kind] && <span className="cal-kind" title={KIND_NAME[p.kind]}>{KIND[p.kind]}</span>}
                        <span className="cal-acc">{p.caption || p.accounts}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
              {!open && list.length > MAX_VISIBLE && (
                <button type="button" className="cal-more" onClick={() => setExpanded((s) => new Set(s).add(d.key))}>
                  +{list.length - MAX_VISIBLE} ещё
                </button>
              )}
            </div>
          );
        })}
      </div>
      {card && cardPost && <PostCard key={cardPost.id} post={cardPost} rect={card.rect} onEnter={keepOpen} onLeave={scheduleHide} />}
    </>
  );
}
