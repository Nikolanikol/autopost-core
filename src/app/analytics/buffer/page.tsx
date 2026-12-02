import Link from "next/link";
import { Button } from "@/components/ui";
import {
  BufferApiError,
  getBufferAggregatedMetrics,
  hasBufferApiKey,
  listBufferChannels,
  type BufferAggregateMetrics,
  type BufferChannel,
} from "@/lib/bufferApi";
import { defaultWorkspaceId } from "@/lib/db";

export const dynamic = "force-dynamic";

const PERIODS = [7, 30, 90] as const;
const PLATFORM: Record<string, string> = {
  threads: "Threads",
  youtube: "YouTube",
  tiktok: "TikTok",
};
const nf = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });

function metricValue(value: number, unit: string) {
  const formatted = nf.format(value);
  return unit === "percent" ? `${formatted}%` : formatted;
}

export default async function BufferAnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ d?: string }>;
}) {
  const sp = await searchParams;
  const days = PERIODS.includes(Number(sp.d) as any) ? Number(sp.d) : 30;
  const ws = await defaultWorkspaceId();
  const hasKey = await hasBufferApiKey(ws);

  if (!hasKey) {
    return (
      <>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h1>Аналитика Buffer</h1>
          <Link href="/analytics"><Button className="ghost">Instagram</Button></Link>
        </div>
        <div className="card">Сначала подключите Buffer API key в разделе «Каналы».</div>
        <Link href="/channels"><Button>Открыть каналы</Button></Link>
      </>
    );
  }

  let channels: BufferChannel[] = [];
  let results: { channel: BufferChannel; data: BufferAggregateMetrics | null; error: string | null }[] = [];
  let loadError: string | null = null;
  try {
    ({ channels } = await listBufferChannels(ws));
    const active = channels.filter((channel) => !channel.isDisconnected && PLATFORM[channel.service.toLowerCase()]);
    const end = new Date();
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - (days - 1));
    const isoDay = (date: Date) => `${date.toISOString().slice(0, 10)}T00:00:00.000Z`;
    results = await Promise.all(active.map(async (channel) => {
      try {
        const organization = await getBufferAggregatedMetrics(ws, {
          organizationId: channel.organizationId,
          channelId: channel.id,
          startDateTime: isoDay(start),
          endDateTime: isoDay(end),
        });
        return { channel, data: organization, error: null };
      } catch (error) {
        return {
          channel,
          data: null,
          error: error instanceof BufferApiError ? error.message : (error as Error).message,
        };
      }
    }));
  } catch (error) {
    loadError = error instanceof BufferApiError ? error.message : "Не удалось загрузить аналитику Buffer";
  }

  const dateLabel = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", gap: 12 }}>
        <h1 style={{ margin: 0 }}>Аналитика Buffer</h1>
        <Link href="/analytics"><Button className="ghost">Instagram</Button></Link>
      </div>
      <p className="muted small">
        Метрики отправленных публикаций Threads, YouTube и TikTok из Buffer. Buffer обновляет их примерно раз в сутки; показатели зависят от площадки.
      </p>
      <div className="row" style={{ gap: 8, margin: "12px 0 20px" }}>
        {PERIODS.map((period) => (
          <Link key={period} href={`/analytics/buffer?d=${period}`} className={`pill ${period === days ? "on" : ""}`}>
            {period} дн.
          </Link>
        ))}
      </div>

      {loadError && <div className="alert bad">{loadError}</div>}
      {!loadError && results.length === 0 && (
        <div className="card">
          В Buffer пока нет подключённых Threads, YouTube или TikTok каналов.
          <div style={{ marginTop: 12 }}><Link href="/channels">Проверить каналы</Link></div>
        </div>
      )}
      {results.map(({ channel, data, error }) => (
        <section className="card" key={channel.id}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
            <div>
              <h2 style={{ margin: 0 }}>{PLATFORM[channel.service.toLowerCase()]} · {channel.displayName || channel.name}</h2>
              <div className="muted small">{channel.isQueuePaused ? "Очередь Buffer на паузе" : "Buffer"}</div>
            </div>
            {data?.metricsUpdatedAt && (
              <span className="muted small">Метрики обновлены: {dateLabel.format(new Date(data.metricsUpdatedAt))}</span>
            )}
          </div>
          {error ? (
            <div className="alert bad" style={{ marginTop: 12 }}>{error}</div>
          ) : !data?.metrics.length ? (
            <p className="muted small" style={{ marginBottom: 0 }}>За выбранный период Buffer не вернул метрики опубликованных постов.</p>
          ) : (
            <div className="kpis" style={{ marginTop: 14 }}>
              {data.metrics.map((metric) => (
                <div className="kpi" key={metric.type}>
                  <div className="muted small">{metric.name}</div>
                  <div className="kpi-v">{metricValue(metric.value, metric.unit)}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
    </>
  );
}
