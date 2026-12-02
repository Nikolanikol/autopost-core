import { NextResponse } from "next/server";
import { handler, HttpError, requireApiKey } from "@/lib/apiAuth";
import { createPost, listPosts } from "@/lib/posts";
import { BufferApiError, listBufferChannels, type BufferPostAsset } from "@/lib/bufferApi";
import { scheduleBufferPostsForChannels } from "@/lib/bufferQueue";
import { prepareBufferAssets } from "@/lib/bufferMedia";
import { z } from "zod";

export const runtime = "nodejs";

const ScheduleSchema = z.union([z.literal("now"), z.literal("next_slot"), z.string().datetime({ offset: true })]);

/** Создать пост. Повтор с тем же idempotency_key вернёт уже созданный пост (200 вместо 201). */
export const POST = handler(async (req: Request) => {
  const ws = await requireApiKey(req);
  const body = await req.json() as Record<string, any>;
  const source = req.headers.get("x-source") === "generator" ? "generator" : "api";
  const bufferChannelIds: string[] = Array.isArray(body.buffer_channel_ids)
    ? [...new Set(body.buffer_channel_ids.filter((id: unknown): id is string => typeof id === "string" && id.length <= 200))]
    : [];
  const directTargets = Array.isArray(body.targets) ? body.targets : [];
  if (directTargets.length === 0 && bufferChannelIds.length === 0) {
    throw new Error("Укажите targets и/или buffer_channel_ids");
  }

  const schedule = ScheduleSchema.parse(body.schedule ?? "now");
  let buffer: Awaited<ReturnType<typeof scheduleBufferPostsForChannels>> = [];
  let channels: Awaited<ReturnType<typeof listBufferChannels>>["channels"] = [];
  let assets: BufferPostAsset[] = [];
  if (bufferChannelIds.length) {
    const mediaIds: string[] = Array.isArray(body.media_ids) ? body.media_ids.filter((id: unknown): id is string => typeof id === "string") : [];
    const mediaUrls: string[] = Array.isArray(body.media_urls) ? body.media_urls.filter((url: unknown): url is string => typeof url === "string") : [];
    if (mediaIds.length === 0 && mediaUrls.length === 0) throw new Error("Для Buffer укажите media_ids или media_urls");
    assets = await prepareBufferAssets(ws, mediaIds, mediaUrls);
    // До создания любого поста убеждаемся, что ключ Buffer действителен и выбранные каналы существуют.
    try {
      ({ channels } = await listBufferChannels(ws));
    } catch (error) {
      if (error instanceof BufferApiError) throw new HttpError(error.status, error.message);
      throw error;
    }
    const missing = bufferChannelIds.filter((id) => !channels.some((channel) => channel.id === id && !channel.isDisconnected));
    if (missing.length) throw new Error(`Buffer-каналы недоступны: ${missing.join(", ")}`);
  }

  const direct = directTargets.length ? await createPost(ws, { ...body, targets: directTargets, schedule }, source) : null;
  if (bufferChannelIds.length && (!direct || direct.created)) {
    const bufferSchedule = schedule === "next_slot" ? "queue" as const
      : schedule === "now" ? "now" as const
      : { at: new Date(String(schedule)).toISOString() };
    // С ISO-временем пост, не поместившийся в очередь канала, откладывается (status "pending") и досылается воркером.
    buffer = await scheduleBufferPostsForChannels(ws, {
      channels,
      channelIds: bufferChannelIds,
      text: String(body.caption ?? ""),
      assets,
      schedule: bufferSchedule,
      sourcePostId: (direct?.post as any)?.id ?? null,
      idempotencyKey: typeof body.idempotency_key === "string" ? body.idempotency_key : null,
    });
  } else if (bufferChannelIds.length && direct?.post) {
    buffer = bufferChannelIds.map((channel_id) => ({
      channel_id,
      ok: false as const,
      error: "Buffer не повторён: idempotency_key уже использован, чтобы не создать дубликат",
    }));
  }

  const bufferCreated = buffer.filter((result) => result.ok).length;
  const bufferFailed = buffer.filter((result) => !result.ok).length;
  const result = {
    post: direct?.post ?? null,
    created: Boolean(direct?.created) || bufferCreated > 0,
    buffer,
    partial: bufferFailed > 0 || (!direct?.created && Boolean(directTargets.length) && !direct?.post),
  };
  return NextResponse.json(result, {
    status: result.created ? (result.partial ? 207 : 201) : direct?.post ? 200 : 422,
  });
});

export const GET = handler(async (req: Request) => {
  const ws = await requireApiKey(req);
  const limit = Math.min(Number(new URL(req.url).searchParams.get("limit")) || 50, 200);
  return NextResponse.json({ data: await listPosts(ws, limit) });
});
