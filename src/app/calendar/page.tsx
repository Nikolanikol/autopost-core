import { defaultWorkspaceId, q } from "@/lib/db";
import { listPostsBetween } from "@/lib/posts";
import { workspaceTz } from "@/lib/slots";
import { dayKey, wallTime, zonedToUtc } from "@/lib/tz";
import { AutoRefresh } from "../AutoRefresh";
import { Calendar, type CalDay, type CalFilter, type CalPost } from "./Calendar";
import { platformName } from "@/components/PlatformIcon";
import { captionSnippet, shortChannelName, validAccount } from "@/lib/calendarView";
import { BufferApiError, hasBufferApiKey, listBufferChannels, listBufferScheduledPosts } from "@/lib/bufferApi";

export const dynamic = "force-dynamic";

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ m?: string; account?: string }> }) {
  const ws = await defaultWorkspaceId();
  const tz = await workspaceTz(ws);
  const now = wallTime(new Date(), tz);
  const sp = await searchParams;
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
  const [rows, hasBuffer, directAccounts] = await Promise.all([
    listPostsBetween(ws, zonedToUtc(fy, fm, fd, 0, 0, tz), zonedToUtc(ly, lm, ld + 1, 0, 0, tz)),
    hasBufferApiKey(ws),
    q<{ id: string; username: string | null; platform: string }>("select id, username, platform from social_accounts where workspace_id=$1 order by username", [ws]),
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
  const directPosts: CalPost[] = rows.filter((p: any) => p.status !== "canceled").map((p: any) => {
    const w = wallTime(p.scheduled_at, tz);
    const caption: string = p.base_caption ?? "";
    const accounts = p.targets.map((t: any) => `${platformName(t.platform)} · @${t.username}`).join(", ");
    return {
      id: p.id,
      status: p.status,
      at: p.scheduled_at.toISOString(),
      day: dayKey(p.scheduled_at, tz),
      time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
      caption: captionSnippet(caption),
      tooltip: `${accounts}\n${caption.slice(0, 300)}`,
      platforms: [...new Set<string>(p.targets.map((t: any) => t.platform))],
      sourceKeys: [...new Set<string>(p.targets.map((t: any) => t.account_id))],
    };
  });
  const channelById = new Map(bufferChannels.map((channel) => [channel.id, channel]));
  const bufferPosts: CalPost[] = bufferRows
    .filter((p) => p.dueAt)
    .filter((p) => {
      const key = dayKey(new Date(p.dueAt!), tz);
      return key >= days[0].key && key <= days[41].key;
    })
    .map((p) => {
      const at = new Date(p.dueAt!);
      const w = wallTime(at, tz);
      const channel = channelById.get(p.channelId);
      const service = channel?.service ?? p.channel.service;
      const channelName = channel ? shortChannelName(channel) : p.channel.name;
      return {
        id: `buffer:${p.id}`,
        status: "scheduled",
        at: at.toISOString(),
        day: dayKey(at, tz),
        time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
        caption: captionSnippet(p.text),
        tooltip: `${platformName(service)} · ${channelName}\n${(p.text ?? "").slice(0, 300)}`,
        platforms: [service],
        sourceKeys: [p.channelId],
      };
    });
  // Отложенные посты Buffer (ждут места в очереди канала): отправленные уже приходят из Buffer, поэтому берём только pending.
  const pendingRows = await q<{ id: string; channel_id: string; service: string; text: string; due_at: Date }>(
    "select id, channel_id, service, text, due_at from buffer_posts where workspace_id=$1 and status='pending' and due_at >= $2 and due_at < $3 order by due_at",
    [ws, zonedToUtc(fy, fm, fd, 0, 0, tz), zonedToUtc(ly, lm, ld + 1, 0, 0, tz)]
  );
  const pendingPosts: CalPost[] = pendingRows.map((p) => {
    const w = wallTime(p.due_at, tz);
    const channel = channelById.get(p.channel_id);
    const channelName = channel ? shortChannelName(channel) : p.channel_id;
    return {
      id: `pending:${p.id}`,
      status: "pending",
      at: p.due_at.toISOString(),
      day: dayKey(p.due_at, tz),
      time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
      caption: captionSnippet(p.text),
      tooltip: `ждёт места в очереди Buffer\n${platformName(p.service)} · ${channelName}\n${(p.text ?? "").slice(0, 300)}`,
      platforms: [p.service],
      sourceKeys: [p.channel_id],
    };
  });
  const posts = [...directPosts, ...bufferPosts, ...pendingPosts].sort((a, b) => a.at.localeCompare(b.at));

  const filters: CalFilter[] = [
    ...directAccounts.map((a) => ({ id: a.id, label: `@${a.username}`, title: `${platformName(a.platform)} · @${a.username}`, platform: a.platform })),
    ...bufferChannels.filter((channel) => !channel.isDisconnected).map((channel) => ({
      id: channel.id,
      label: shortChannelName(channel),
      title: `${platformName(channel.service)} · ${channel.displayName || channel.name}`,
      platform: channel.service,
    })),
  ];
  const initialAccount = validAccount(sp.account, filters.map((f) => f.id));

  const prev = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;

  return (
    <>
      <AutoRefresh active={posts.some((p) => p.status === "publishing")} />
      {bufferError && <div className="alert bad">Календарь Buffer не обновлён: {bufferError}</div>}
      <Calendar
        days={days}
        posts={posts}
        tz={tz}
        filters={filters}
        initialAccount={initialAccount}
        title={`${MONTHS[month - 1]} ${year}`}
        note={`Часовой пояс: ${tz}. Здесь вместе показаны внутренняя очередь и запланированные публикации Buffer. Их можно перетаскивать на другой день. Пунктирные посты ждут места в очереди Buffer и уйдут автоматически (перетаскивать их нельзя).`}
        prev={prev}
        next={next}
      />
    </>
  );
}
