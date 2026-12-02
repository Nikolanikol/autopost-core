import { NextResponse } from "next/server";
import { z } from "zod";
import { handler, HttpError, requireApiKey } from "@/lib/apiAuth";
import { BufferApiError, createBufferPost, listBufferChannels, type BufferChannel, type BufferPostAsset } from "@/lib/bufferApi";

export const runtime = "nodejs";

const RequestSchema = z.object({
  caption: z.string().max(2200).default(""),
  media: z.array(z.object({ url: z.string().url(), kind: z.enum(["image", "video"]) })).max(10).default([]),
  targets: z.array(z.string().min(1).max(200)).min(1).max(20),
  schedule: z.union([z.literal("queue"), z.literal("now"), z.string().datetime({ offset: true })]).default("queue"),
}).refine((value) => value.caption.trim().length > 0 || value.media.length > 0, {
  message: "Добавьте текст или хотя бы один медиафайл",
});

/**
 * Передаёт один материал в выбранные каналы Buffer. У очереди Buffer своё
 * расписание; этот endpoint не создаёт вторую очередь в Postgres.
 */
export const POST = handler(async (req: Request) => {
  const workspaceId = await requireApiKey(req);
  const raw = await req.json();
  const input = RequestSchema.parse(raw);
  if (input.media.some((asset) => !asset.url.startsWith("https://"))) {
    throw new HttpError(422, "Медиа Buffer должны быть доступны по публичному HTTPS URL");
  }
  const targets = [...new Set(input.targets)];

  let channels: BufferChannel[];
  try {
    ({ channels } = await listBufferChannels(workspaceId));
  } catch (error) {
    if (error instanceof BufferApiError) throw new HttpError(error.status, error.message);
    throw error;
  }
  const assets: BufferPostAsset[] = input.media;
  const results = await Promise.all(
    targets.map(async (service) => {
      const channel = channels.find((item) => item.id === service && !item.isDisconnected)
        ?? channels.find((item) => item.service.toLowerCase() === service.toLowerCase() && !item.isDisconnected);
      if (!channel) return { channel_id: service, ok: false, error: `В Buffer нет активного канала ${service}` };
      if (channel.isQueuePaused) return { channel_id: channel.id, service: channel.service, ok: false, error: `Очередь Buffer для ${channel.name} приостановлена` };
      if (["youtube", "tiktok"].includes(channel.service.toLowerCase()) && !assets.some((asset) => asset.kind === "video")) {
        return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false, error: `${channel.service} требует видео` };
      }

      try {
        const post = await createBufferPost(workspaceId, {
          channelId: channel.id,
          text: input.caption,
          assets,
          schedule: input.schedule === "queue" || input.schedule === "now" ? input.schedule : { at: new Date(input.schedule).toISOString() },
        });
        return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: true, post };
      } catch (error) {
        return { channel_id: channel.id, service: channel.service, channel: channel.name, ok: false, error: (error as Error).message };
      }
    })
  );

  const created = results.filter((result) => result.ok).length;
  const failed = results.length - created;

  return NextResponse.json(
    {
      data: results,
      created,
      failed,
    },
    { status: created === 0 ? 422 : failed > 0 ? 207 : 201 }
  );
});
