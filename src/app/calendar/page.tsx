import Link from "next/link";
import { defaultWorkspaceId } from "@/lib/db";
import { listPostsBetween } from "@/lib/posts";
import { workspaceTz } from "@/lib/slots";
import { dayKey, wallTime, zonedToUtc } from "@/lib/tz";
import { AccountFilter } from "../AccountFilter";
import { AutoRefresh } from "../AutoRefresh";
import { Calendar, type CalDay, type CalPost } from "./Calendar";
import { Button } from "@/components/ui";
import { BufferApiError, hasBufferApiKey, listBufferChannels, listBufferScheduledPosts } from "@/lib/bufferApi";

export const dynamic = "force-dynamic";

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ m?: string; account?: string }> }) {
  const ws = await defaultWorkspaceId();
  const tz = await workspaceTz(ws);
  const now = wallTime(new Date(), tz);
  const sp = await searchParams;
  const account = sp.account && sp.account.length <= 200 ? sp.account : null;
  const directAccount = account && /^[0-9a-f-]{36}$/i.test(account) ? account : null;
  const bufferAccount = account && !directAccount ? account : null;
  const acc = account ? `&${new URLSearchParams({ account }).toString()}` : "";
  const m = sp.m?.match(/^(\d{4})-(\d{2})$/);
  const year = m ? +m[1] : now.year;
  const month = m ? +m[2] : now.month;

  // Сетка: 6 недель, начиная с понедельника недели, где 1-е число.
  const first = new Date(Date.UTC(year, month - 1, 1));
  const shift = (first.getUTCDay() + 6) % 7;
  const days: CalDay[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(Date.UTC(year, month - 1, 1 - shift + i));
    const key = d.toISOString().slice(0, 10);
    days.push({
      key,
      day: d.getUTCDate(),
      inMonth: d.getUTCMonth() === month - 1,
      isToday: key === dayKey(new Date(), tz),
    });
  }
  const [fy, fm, fd] = days[0].key.split("-").map(Number);
  const [ly, lm, ld] = days[41].key.split("-").map(Number);
  const [rows, hasBuffer] = await Promise.all([
    listPostsBetween(ws, zonedToUtc(fy, fm, fd, 0, 0, tz), zonedToUtc(ly, lm, ld + 1, 0, 0, tz), directAccount),
    hasBufferApiKey(ws),
  ]);
  let bufferChannels: Awaited<ReturnType<typeof listBufferChannels>>["channels"] = [];
  let bufferRows: Awaited<ReturnType<typeof listBufferScheduledPosts>> = [];
  let bufferError: string | null = null;
  if (hasBuffer) {
    try {
      ({ channels: bufferChannels } = await listBufferChannels(ws));
      const activeChannels = bufferChannels.filter((channel) => !channel.isDisconnected);
      bufferRows = await listBufferScheduledPosts(ws, activeChannels.map((channel) => channel.id));
    } catch (e) {
      bufferError = e instanceof BufferApiError ? e.message : "Не удалось синхронизировать календарь Buffer";
    }
  }

  // Отменённые не показываем: при пересоздании поста старая версия остаётся в базе
  // на то же время и в календаре выглядела как дубль.
  const directPosts: CalPost[] = (bufferAccount ? [] : rows).filter((p: any) => p.status !== "canceled").map((p: any) => {
    const w = wallTime(p.scheduled_at, tz);
    return {
      id: p.id,
      status: p.status,
      at: p.scheduled_at.toISOString(),
      day: dayKey(p.scheduled_at, tz),
      time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
      caption: p.base_caption?.slice(0, 80) ?? "",
      accounts: p.targets.map((t: any) => `@${t.username}`).join(", "),
    };
  });
  const channelLabels = new Map(bufferChannels.map((channel) => [channel.id, `${channel.service} · ${channel.displayName || channel.name}`]));
  const bufferPosts: CalPost[] = (directAccount ? [] : bufferRows)
    .filter((p) => p.dueAt && (!bufferAccount || p.channelId === bufferAccount))
    .filter((p) => {
      const key = dayKey(new Date(p.dueAt!), tz);
      return key >= days[0].key && key <= days[41].key;
    })
    .map((p) => {
      const at = new Date(p.dueAt!);
      const w = wallTime(at, tz);
      return {
        id: `buffer:${p.id}`,
        status: "scheduled",
        at: at.toISOString(),
        day: dayKey(at, tz),
        time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
        caption: p.text?.slice(0, 80) ?? "",
        accounts: channelLabels.get(p.channelId) ?? `${p.channel.service} · ${p.channel.name}`,
      };
    });
  const posts = [...directPosts, ...bufferPosts].sort((a, b) => a.at.localeCompare(b.at));

  const prev = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;

  return (
    <>
      <AutoRefresh active={posts.some((p) => p.status === "publishing")} />
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>
          {MONTHS[month - 1]} {year}
        </h1>
        <div className="row" style={{ gap: 8 }}>
          <Link href={`/calendar?m=${prev}${acc}`}><Button className="ghost">←</Button></Link>
          <Link href={account ? `/calendar?account=${account}` : "/calendar"}><Button className="ghost">Сегодня</Button></Link>
          <Link href={`/calendar?m=${next}${acc}`}><Button className="ghost">→</Button></Link>
          <Link href="/posts/new"><Button>+ Пост</Button></Link>
        </div>
      </div>
      <AccountFilter
        workspaceId={ws}
        base="/calendar"
        active={account}
        params={sp.m ? { m: sp.m } : {}}
        extra={bufferChannels.filter((channel) => !channel.isDisconnected).map((channel) => ({
          id: channel.id,
          label: `${channel.service} · ${channel.displayName || channel.name}`,
        }))}
      />
      {bufferError && <div className="alert bad">Календарь Buffer не обновлён: {bufferError}</div>}
      <p className="muted small">
        Часовой пояс: {tz}. Здесь вместе показаны внутренняя очередь и запланированные публикации Buffer. Их можно перетаскивать на другой день.
      </p>
      <Calendar days={days} posts={posts} tz={tz} />
    </>
  );
}
