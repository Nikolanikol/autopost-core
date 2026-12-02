"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useTransition } from "react";
import { PlatformIcon } from "@/components/PlatformIcon";
import { Button } from "@/components/ui";
import { calendarHref, filterPosts, groupByTime } from "@/lib/calendarView";
import { zonedToUtc } from "@/lib/tz";
import { reschedulePostAction } from "../actions";

export type CalDay = { key: string; day: number; inMonth: boolean; isToday: boolean };
export type CalPost = {
  id: string;
  status: string;
  at: string;
  day: string;
  time: string;
  /** Начало подписи для карточки. */
  caption: string;
  /** Полный текст подписи и аккаунты — для подсказки. */
  tooltip: string;
  platforms: string[];
  /** id аккаунтов ядра или каналов Buffer, к которым относится пост. */
  sourceKeys: string[];
};
export type CalFilter = { id: string; label: string; title: string; platform: string };

const HEAD = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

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
      <div className={`cal ${pending ? "busy" : ""}`}>
        {HEAD.map((h) => (
          <div key={h} className="cal-head">{h}</div>
        ))}
        {days.map((d) => (
          <div
            key={d.key}
            className={`cal-day ${d.inMonth ? "" : "out"} ${d.isToday ? "today" : ""} ${over === d.key ? "over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(d.key);
            }}
            onDragLeave={() => setOver((o) => (o === d.key ? null : o))}
            onDrop={(e) => drop(d.key, e.dataTransfer.getData("text/post"))}
          >
            <div className="cal-num">{d.day}</div>
            {groupByTime(visible.filter((p) => p.day === d.key)).map(([time, items], gi) => (
              // Посты одного часа — одной группой: заголовок «ЧЧ:ММ» и линия-разделитель между часами.
              <div key={time} className={`cal-slot${gi ? " sep" : ""}`}>
                <div className="cal-time">{time}</div>
                {items.map((p) => (
                  <div
                    key={p.id}
                    className={`cal-post s-${p.status}`}
                    draggable={p.status === "scheduled"}
                    onDragStart={(e) => e.dataTransfer.setData("text/post", p.id)}
                    title={`${p.time} · ${p.tooltip}`}
                  >
                    <span className="cal-icons">
                      {p.platforms.map((pl) => <PlatformIcon key={pl} platform={pl} size={13} />)}
                    </span>
                    <span className="cal-acc">{p.caption}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
