import { Button } from "@/components/ui";
import { BufferApiError, hasBufferApiKey, listBufferChannels } from "@/lib/bufferApi";
import { defaultWorkspaceId } from "@/lib/db";
import { BufferConnectionForm } from "./BufferConnectionForm";

export const dynamic = "force-dynamic";

const PLATFORM: Record<string, string> = {
  instagram: "Instagram", threads: "Threads", youtube: "YouTube", tiktok: "TikTok",
  facebook: "Facebook", linkedin: "LinkedIn", twitter: "X", bluesky: "Bluesky",
  pinterest: "Pinterest", mastodon: "Mastodon", substack: "Substack",
};

export default async function ChannelsPage() {
  const ws = await defaultWorkspaceId();
  const hasKey = await hasBufferApiKey(ws);
  let organizations: Awaited<ReturnType<typeof listBufferChannels>>["organizations"] = [];
  let channels: Awaited<ReturnType<typeof listBufferChannels>>["channels"] = [];
  let error: string | null = null;
  if (hasKey) {
    try {
      // Здесь проверяют только что подключённые каналы — данные не старше 2 минут (в остальных местах кэш 15 минут).
      ({ organizations, channels } = await listBufferChannels(ws, undefined, { maxAgeMs: 2 * 60_000 }));
    } catch (e) {
      error = e instanceof BufferApiError ? e.message : "Не удалось загрузить каналы Buffer";
    }
  }

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Подключения соцсетей</h1>
        <a href="/accounts"><Button className="ghost">Прямые аккаунты</Button></a>
      </div>

      <h2>Buffer</h2>
      <p className="muted small">
        Threads, YouTube и TikTok подключаются в Buffer. Здесь добавляется API key, чтобы autopost-core мог читать каналы,
        ставить посты в очередь и показывать расписание в календаре.
      </p>
      <BufferConnectionForm hasKey={hasKey} />

      {error && <div className="alert bad">Не удалось прочитать каналы Buffer: {error}</div>}
      {!hasKey && (
        <div className="card muted small">
          Сначала создайте персональный API key в Buffer → Settings → API, затем вставьте его сюда. Ключ не показывается после сохранения.
        </div>
      )}
      {hasKey && !error && (
        <>
          <div className="row" style={{ justifyContent: "space-between", marginTop: 20 }}>
            <h3 style={{ margin: 0 }}>Каналы Buffer</h3>
            <span className="chip">{channels.length} каналов · {organizations.length} организаций</span>
          </div>
          <div className="card" style={{ padding: 0, overflowX: "auto" }}>
            <table>
              <thead><tr><th>Канал</th><th>Площадка</th><th>Организация</th><th>Статус</th></tr></thead>
              <tbody>
                {channels.length === 0 && <tr><td colSpan={4} className="muted">В Buffer пока нет подключённых каналов</td></tr>}
                {channels.map((channel) => (
                  <tr key={channel.id}>
                    <td><b>{channel.displayName || channel.name}</b><div className="muted small">{channel.name}</div></td>
                    <td>{PLATFORM[channel.service.toLowerCase()] ?? channel.service}</td>
                    <td>{organizations.find((org) => org.id === channel.organizationId)?.name ?? "—"}</td>
                    <td>
                      {channel.isDisconnected ? <span className="chip s-disabled">отключён</span> : channel.isQueuePaused ? <span className="chip s-failed">очередь на паузе</span> : <span className="chip s-published">подключён</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">Само подключение и права социальных сетей настраиваются в Buffer. Здесь показаны каналы, доступные через ключ.</p>
        </>
      )}
    </>
  );
}
