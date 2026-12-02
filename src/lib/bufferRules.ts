// Чистые правила для Buffer: без обращений к БД и сети, покрыты тестами (bufferRules.test.ts).
// Имена полей GraphQL сверены со справочником https://developers.buffer.com/reference.html
// (PostInputMetaData, YoutubePostMetadataInput, TikTokPostMetadataInput, VideoMetadataInput).

export type BufferChannelLike = {
  id: string;
  name: string;
  displayName?: string | null;
  service: string;
  isDisconnected: boolean;
  isQueuePaused: boolean;
};

export type BufferMetadata = {
  youtube?: {
    title?: string;
    /** Значение enum YoutubePrivacy; выводится без кавычек. */
    privacy?: string;
    madeForKids?: boolean;
    categoryId?: string;
    isAiGenerated?: boolean;
  };
  tiktok?: { title?: string; isAiGenerated?: boolean };
};

export type BufferAssetLike = { url: string; kind: "image" | "video"; thumbnailOffsetMs?: number };

export const THREADS_MAX_BYTES = 500;
export const YOUTUBE_TITLE_MAX = 100;
export const YOUTUBE_DEFAULT_CATEGORY_ID = "22";

/** Лимит Threads считается в байтах UTF-8 (https://support.buffer.com/article/857-using-threads-with-buffer). */
export function threadsLength(text: string) {
  return { bytes: Buffer.byteLength(text, "utf8"), chars: [...text].length };
}

export function checkThreadsText(text: string): { ok: boolean; bytes: number; chars: number; message?: string } {
  const { bytes, chars } = threadsLength(text);
  if (bytes <= THREADS_MAX_BYTES) return { ok: true, bytes, chars };
  return {
    ok: false,
    bytes,
    chars,
    message: `Текст для Threads слишком длинный: ${bytes} байт UTF-8 (${chars} симв.), лимит ${THREADS_MAX_BYTES} байт. Задайте короткий threads_text.`,
  };
}

/** Заголовок YouTube из первой непустой строки подписи, не длиннее 100 символов. */
export function youtubeTitleFromCaption(caption: string): string {
  const first = caption.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return [...first].slice(0, YOUTUBE_TITLE_MAX).join("");
}

export type ChannelMatch<C extends BufferChannelLike = BufferChannelLike> = { channels: C[]; errors: string[] };

const norm = (s: string) => s.trim().toLowerCase();
const describe = (c: BufferChannelLike) => `${c.service}: «${c.name}» (${c.id})`;

/** Сопоставляет id / имя канала / имя сервиса с каналами workspace; при неоднозначности даёт ошибку со списком. */
export function matchBufferChannels<C extends BufferChannelLike>(specs: string[], channels: C[]): ChannelMatch<C> {
  const found = new Map<string, C>();
  const errors: string[] = [];
  for (const raw of specs) {
    const spec = raw.trim();
    if (!spec) continue;
    const byId = channels.find((c) => c.id === spec);
    if (byId) { found.set(byId.id, byId); continue; }
    const byName = channels.filter((c) => norm(c.name) === norm(spec) || (c.displayName && norm(c.displayName) === norm(spec)));
    if (byName.length === 1) { found.set(byName[0].id, byName[0]); continue; }
    if (byName.length > 1) {
      errors.push(`Имя «${spec}» подходит нескольким каналам Buffer, укажите id: ${byName.map(describe).join("; ")}`);
      continue;
    }
    const byService = channels.filter((c) => norm(c.service) === norm(spec));
    if (byService.length === 1) { found.set(byService[0].id, byService[0]); continue; }
    if (byService.length > 1) {
      errors.push(`Сервис «${spec}» есть у нескольких каналов Buffer, укажите id или имя: ${byService.map(describe).join("; ")}`);
      continue;
    }
    errors.push(`Канал Buffer «${spec}» не найден. Доступны: ${channels.map(describe).join("; ") || "каналов нет"}`);
  }
  return { channels: [...found.values()], errors };
}

const q = (value: string) => JSON.stringify(value);

/** Строка GraphQL-литерала для поля metadata (или "" если полей нет). Enum выводится без кавычек. */
export function buildMetadataLiteral(metadata: BufferMetadata | undefined): string {
  if (!metadata) return "";
  const parts: string[] = [];
  const yt = metadata.youtube;
  if (yt) {
    const f: string[] = [];
    if (yt.title !== undefined) f.push(`title: ${q(yt.title)}`);
    if (yt.privacy !== undefined) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(yt.privacy)) throw new Error("Некорректное значение privacy");
      f.push(`privacy: ${yt.privacy}`);
    }
    if (yt.madeForKids !== undefined) f.push(`madeForKids: ${yt.madeForKids}`);
    if (yt.categoryId !== undefined) f.push(`categoryId: ${q(yt.categoryId)}`);
    if (yt.isAiGenerated !== undefined) f.push(`isAiGenerated: ${yt.isAiGenerated}`);
    if (f.length) parts.push(`youtube: { ${f.join(" ")} }`);
  }
  const tt = metadata.tiktok;
  if (tt) {
    const f: string[] = [];
    if (tt.title !== undefined) f.push(`title: ${q(tt.title)}`);
    if (tt.isAiGenerated !== undefined) f.push(`isAiGenerated: ${tt.isAiGenerated}`);
    if (f.length) parts.push(`tiktok: { ${f.join(" ")} }`);
  }
  return parts.length ? `metadata: { ${parts.join(" ")} }` : "";
}

/** Литерал массива assets; у видео может быть metadata.thumbnailOffset (мс). */
export function buildAssetsLiteral(assets: BufferAssetLike[]): string {
  if (!assets.length) return "";
  const items = assets.map((asset) => {
    const meta = asset.kind === "video" && asset.thumbnailOffsetMs != null
      ? ` metadata: { thumbnailOffset: ${Math.max(0, Math.round(asset.thumbnailOffsetMs))} }`
      : "";
    return `{ ${asset.kind}: { url: ${q(asset.url)}${meta} } }`;
  });
  return `assets: [${items.join(", ")}]`;
}

export type ChannelPlanInput = {
  caption: string;
  threadsText?: string;
  youtubeTitle?: string;
  youtubePrivacy?: "public" | "unlisted" | "private";
  youtubeMadeForKids?: boolean;
  youtubeCategoryId?: string;
  tiktokTitle?: string;
  coverTimeSec?: number;
  aiGenerated?: boolean;
  assets: { url: string; kind: "image" | "video" }[];
};

export type ChannelPlan = {
  channel: BufferChannelLike;
  text: string;
  assets: BufferAssetLike[];
  metadata?: BufferMetadata;
  errors: string[];
  warnings: string[];
};

/** Что именно уйдёт в конкретный канал Buffer: текст, медиа, метаданные площадки, ошибки и предупреждения. */
export function planBufferChannel(channel: BufferChannelLike, input: ChannelPlanInput): ChannelPlan {
  const service = channel.service.toLowerCase();
  const errors: string[] = [];
  const warnings: string[] = [];
  let text = input.caption;
  const metadata: BufferMetadata = {};
  const hasVideo = input.assets.some((a) => a.kind === "video");

  if (channel.isDisconnected) errors.push("Канал Buffer отключён");
  else if (channel.isQueuePaused) errors.push("Очередь канала приостановлена");
  if (input.assets.some((a) => !a.url.startsWith("https://"))) errors.push("Медиа Buffer должны быть доступны по публичному HTTPS URL");
  if ((service === "youtube" || service === "tiktok") && !hasVideo) errors.push(`${channel.service} требует видео`);

  if (service === "threads") {
    text = input.threadsText ?? input.caption;
    const check = checkThreadsText(text);
    if (!check.ok) errors.push(check.message!);
    else if (check.bytes > 450) warnings.push(`Threads: ${check.bytes} из ${THREADS_MAX_BYTES} байт (${check.chars} симв.)`);
  }

  if (service === "youtube") {
    const title = input.youtubeTitle?.trim() || youtubeTitleFromCaption(input.caption);
    if (!title) errors.push("YouTube: нет заголовка — задайте youtube_title или первую строку подписи");
    else if ([...title].length > YOUTUBE_TITLE_MAX) errors.push(`YouTube: заголовок длиннее ${YOUTUBE_TITLE_MAX} знаков`);
    if (!input.youtubeTitle?.trim() && title) {
      warnings.push(`YouTube: youtube_title не задан, заголовком станет первая строка подписи: «${title}»`);
    }
    const privacy = input.youtubePrivacy ?? "public";
    metadata.youtube = {
      title,
      madeForKids: input.youtubeMadeForKids ?? false,
      categoryId: input.youtubeCategoryId ?? YOUTUBE_DEFAULT_CATEGORY_ID,
    };
    // public — значение по умолчанию в Buffer; значения enum YoutubePrivacy в справочнике не перечислены.
    if (privacy !== "public") {
      metadata.youtube.privacy = privacy;
      warnings.push(`YouTube: privacy=${privacy} передаётся как enum YoutubePrivacy; допустимые значения в справочнике Buffer не перечислены`);
    }
    if (input.aiGenerated) metadata.youtube.isAiGenerated = true;
    if (input.coverTimeSec != null) warnings.push("YouTube: кадр обложки через Buffer API не поддерживается (thumbnailOffset только для Instagram, TikTok, Pinterest)");
  }

  if (service === "tiktok") {
    const tt: NonNullable<BufferMetadata["tiktok"]> = {};
    if (input.tiktokTitle?.trim()) tt.title = input.tiktokTitle.trim();
    if (input.aiGenerated) tt.isAiGenerated = true;
    if (Object.keys(tt).length) metadata.tiktok = tt;
  }

  const offsetMs = input.coverTimeSec != null && (service === "tiktok" || service === "instagram")
    ? Math.round(input.coverTimeSec * 1000) : undefined;
  const assets: BufferAssetLike[] = input.assets.map((a) => (a.kind === "video" && offsetMs != null ? { ...a, thumbnailOffsetMs: offsetMs } : { ...a }));
  if (service === "threads" && input.coverTimeSec != null) warnings.push("Threads: кадр обложки не применяется");

  return { channel, text, assets, metadata: Object.keys(metadata).length ? metadata : undefined, errors, warnings };
}
