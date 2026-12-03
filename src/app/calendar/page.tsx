import { defaultWorkspaceId, q } from "@/lib/db";
import { listCalendarPosts } from "@/lib/posts";
import { workspaceTz } from "@/lib/slots";
import { dayKey, fmtIn, wallTime, zonedToUtc } from "@/lib/tz";
import { AutoRefresh } from "../AutoRefresh";
import { Calendar, type CalDay, type CalFilter, type CalMetrics, type CalPost } from "./Calendar";
import { platformName } from "@/components/PlatformIcon";
import { captionSnippet, shortChannelName, validAccount } from "@/lib/calendarView";
import { BufferApiError, bufferReadIssue, hasBufferApiKey, listBufferChannels, listBufferScheduledPosts, type BufferScheduledPost } from "@/lib/bufferApi";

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
    listCalendarPosts(ws, zonedToUtc(fy, fm, fd, 0, 0, tz), zonedToUtc(ly, lm, ld + 1, 0, 0, tz)),
    hasBufferApiKey(ws),
    q<{ id: string; username: string | null; platform: string }>("select id, username, platform from social_accounts where workspace_id=$1 order by username", [ws]),
  ]);
  let bufferChannels: Awaited<ReturnType<typeof listBufferChannels>>["channels"] = [];
  let bufferRows: BufferScheduledPost[] = [];
  let bufferNote: string | null = null;
  if (hasBuffer) {
    try {
      ({ channels: bufferChannels } = await listBufferChannels(ws));
      const activeChannels = bufferChannels.filter((channel) => !channel.isDisconnected);
      bufferRows = await listBufferScheduledPosts(ws, activeChannels.map((channel) => channel.id));
      const issue = bufferReadIssue(ws);
      if (issue) bufferNote = `Buffer сейчас не отвечает (${issue.message}). Посты Buffer показаны по данным на ${fmtIn(issue.dataAt, tz)}.`;
    } catch (e) {
      // Данных Buffer нет даже в кэше: показываем то, что ядро само отправило в Buffer и что ещё не вышло.
      const reason = e instanceof BufferApiError ? e.message : "не удалось синхронизировать календарь Buffer";
      bufferNote = `Календарь Buffer не обновлён: ${reason}. Показаны посты, которые отправило в Buffer само ядро; добавленных прямо в Buffer здесь не видно.`;
      const sent = await q<{ buffer_post_id: string; channel_id: string; service: string; text: string; due_at: Date }>(
        "select buffer_post_id, channel_id, service, text, due_at from buffer_posts where workspace_id=$1 and status='sent' and buffer_post_id is not null and due_at > now() order by due_at",
        [ws]
      );
      bufferRows = sent.map((r) => ({
        id: r.buffer_post_id,
        text: r.text,
        status: "scheduled",
        dueAt: r.due_at.toISOString(),
        channelId: r.channel_id,
        channel: { id: r.channel_id, name: platformName(r.service), service: r.service },
      }));
    }
  }

  // Отменённые не показываем: при пересоздании поста старая версия остаётся в базе
  // на то же время и в календаре выглядела как дубль.
  const directPosts: CalPost[] = rows.filter((p) => p.status !== "canceled").map((p) => {
    const w = wallTime(p.scheduled_at, tz);
    const live = p.targets.filter((t) => t.status !== "canceled");
    const first = live[0];
    const caption = (p.base_caption?.trim() || first?.caption_override?.trim() || "").slice(0, 600);
    const opt = first?.options ?? {};
    const optType = typeof opt.type === "string" ? opt.type : null;
    let kind: CalPost["kind"];
    if (optType === "reel") kind = "reel";
    else if (optType === "carousel") kind = "carousel";
    else if (optType === "feed") kind = first && first.media.length > 1 ? "carousel" : "image";
    else if (optType === "story") kind = "image";
    else if (!first || first.media.length === 0) kind = "text";
    else if (first.media.length > 1) kind = "carousel";
    else kind = first.media[0]?.kind === "video" ? "reel" : "image";
    const allMedia = live.flatMap((t) => t.media);
    const thumb =
      typeof opt.cover_url === "string" && opt.cover_url
        ? opt.cover_url
        : (first?.media.find((x) => x.kind === "image") ?? allMedia.find((x) => x.kind === "image"))?.public_url ?? null;
    const video = (first?.media.find((x) => x.kind === "video") ?? allMedia.find((x) => x.kind === "video"))?.public_url ?? null;
    // Метрики — сумма по целям, у которых они уже есть (обычно только опубликованные).
    const withMetrics = live.filter((t) => t.metrics);
    let metrics: CalMetrics | null = null;
    if (withMetrics.length > 0) {
      const sum = (k: keyof CalMetrics) => {
        const vals = withMetrics.map((t) => t.metrics![k]).filter((v): v is number => v != null);
        return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
      };
      metrics = { views: sum("views"), reach: sum("reach"), likes: sum("likes"), comments: sum("comments"), saves: sum("saves"), shares: sum("shares") };
    }
    return {
      id: p.id,
      source: "direct" as const,
      status: p.status,
      at: p.scheduled_at.toISOString(),
      day: dayKey(p.scheduled_at, tz),
      time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
      caption: captionSnippet(caption),
      text: caption,
      accounts: live.map((t) => `@${t.username}`).join(", "),
      platforms: [...new Set(live.map((t) => t.platform.toLowerCase()))],
      sourceKeys: [...new Set(live.map((t) => t.account_id))],
      kind,
      thumb,
      video,
      targets: live.map((t) => ({ label: `@${t.username}`, platform: t.platform.toLowerCase(), status: t.status, error: t.last_error, permalink: t.permalink })),
      metrics,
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
      const platform = service.toLowerCase();
      return {
        id: `buffer:${p.id}`,
        source: "buffer" as const,
        status: "scheduled",
        at: at.toISOString(),
        day: dayKey(at, tz),
        time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
        caption: captionSnippet(p.text),
        text: (p.text ?? "").trim().slice(0, 600),
        accounts: channelName,
        platforms: [platform],
        sourceKeys: [p.channelId],
        kind: platform === "youtube" || platform === "tiktok" ? ("reel" as const) : ("text" as const),
        thumb: null,
        video: null,
        targets: [{ label: channelName, platform, status: "scheduled", error: null, permalink: null }],
        metrics: null,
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
    const channelName = channel ? shortChannelName(channel) : platformName(p.service);
    const platform = p.service.toLowerCase();
    return {
      id: `pending:${p.id}`,
      source: "pending" as const,
      status: "pending",
      at: p.due_at.toISOString(),
      day: dayKey(p.due_at, tz),
      time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
      caption: captionSnippet(p.text),
      text: (p.text ?? "").trim().slice(0, 600),
      accounts: channelName,
      platforms: [platform],
      sourceKeys: [p.channel_id],
      kind: platform === "youtube" || platform === "tiktok" ? ("reel" as const) : ("text" as const),
      thumb: null,
      video: null,
      targets: [{ label: channelName, platform, status: "pending", error: null, permalink: null }],
      metrics: null,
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
      {bufferNote && <div className="alert bad">{bufferNote}</div>}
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
