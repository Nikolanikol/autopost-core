import { HttpError } from "./apiAuth";
import type { BufferPostAsset } from "./bufferApi";
import { q } from "./db";
import { registerMediaUrl } from "./media";

/** Готовит медиа для Buffer: media_ids → public_url, media_urls → регистрация в медиатеке. Общая логика REST и MCP. */
export async function prepareBufferAssets(workspaceId: string, mediaIds: string[], mediaUrls: string[]): Promise<BufferPostAsset[]> {
  const records = mediaIds.length
    ? await q<{ id: string; public_url: string; kind: "image" | "video" }>(
        "select id, public_url, kind from media where workspace_id=$1 and id = any($2)", [workspaceId, mediaIds]
      )
    : [];
  if (records.length !== mediaIds.length) throw new Error("Не все media_ids найдены в workspace");
  let fromUrls: NonNullable<Awaited<ReturnType<typeof registerMediaUrl>>>[];
  try {
    const registered = await Promise.all(mediaUrls.map((url) => registerMediaUrl(workspaceId, url)));
    if (registered.some((media) => !media)) throw new Error("URL не вернул запись медиатеки");
    fromUrls = registered.filter((media): media is NonNullable<typeof media> => Boolean(media));
  } catch (error) {
    throw new HttpError(422, `Не удалось подготовить медиа Buffer: ${(error as Error).message}`);
  }
  const assets = [...records, ...fromUrls].map((media) => ({ url: media.public_url, kind: media.kind }));
  if (assets.some((asset) => !asset.url.startsWith("https://"))) throw new Error("Медиа Buffer должны быть доступны по публичному HTTPS URL");
  return assets;
}
