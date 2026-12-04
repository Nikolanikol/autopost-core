// Локальное хранилище медиа: файлы в STORAGE_DIR, раздаются публично по /media/<key>.
// Instagram и TikTok скачивают медиа сами, поэтому PUBLIC_BASE_URL должен быть публичным https.
// Позже сюда же добавится драйвер Cloudflare R2 с тем же интерфейсом.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve, extname } from "node:path";

export const STORAGE_DIR = resolve(process.env.STORAGE_DIR || "storage");

const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
};

export const EXT_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_EXT).map(([m, e]) => [e, m])
);
EXT_MIME[".jpeg"] = "image/jpeg";

// Что ещё раздаём, но не принимаем в посты: вложения, которые менеджер шлёт клиенту из темы Telegram.
const SERVE_ONLY_MIME: Record<string, string> = {
  ".gif": "image/gif",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".webm": "video/webm",
};

/** MIME для раздачи по /media. */
export function serveMime(ext: string): string | undefined {
  return EXT_MIME[ext] ?? SERVE_ONLY_MIME[ext];
}

export function publicBaseUrl() {
  return (process.env.PUBLIC_BASE_URL || "http://localhost:3100").replace(/\/$/, "");
}

export async function saveUpload(file: File) {
  const ext = MIME_EXT[file.type] ?? extname(file.name).toLowerCase();
  if (!EXT_MIME[ext]) throw new Error(`Формат ${file.type || ext} не поддерживается (JPEG, PNG, WebP, MP4, MOV)`);
  const now = new Date();
  const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}${ext}`;
  const path = pathFor(key)!;
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, Buffer.from(await file.arrayBuffer()));
  return { key, path, url: `${publicBaseUrl()}/media/${key}`, mime: EXT_MIME[ext], size: (await stat(path)).size };
}

/** Безопасно превращает ключ в путь (без выхода за STORAGE_DIR). */
export function pathFor(key: string): string | null {
  const p = resolve(STORAGE_DIR, key);
  return p.startsWith(STORAGE_DIR + "/") ? p : null;
}

/* ───────── Временные файлы ───────── */

// Вложения из темы Telegram для директа: Instagram скачивает их по ссылке, после этого файл не нужен.
// Храним недолго — там может быть что-то личное (договор, фото документов).
const TEMP_PREFIX = "tmp-dm";
export const TEMP_TTL_MS = 60 * 60e3;

/** Сохранить временный файл; заодно удалить старше часа. Ключ случайный — перечислить файлы нельзя. */
export async function saveTemp(data: Buffer, ext: string) {
  await sweepTemp().catch(() => {});
  const key = `${TEMP_PREFIX}/${randomUUID()}${ext}`;
  const path = pathFor(key)!;
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, data);
  return { key, url: `${publicBaseUrl()}/media/${key}` };
}

export async function removeTemp(key: string) {
  const path = key.startsWith(TEMP_PREFIX + "/") ? pathFor(key) : null;
  if (path) await unlink(path).catch(() => {});
}

/** Удалить временные файлы старше TEMP_TTL_MS. */
export async function sweepTemp(now = Date.now()): Promise<number> {
  const dir = pathFor(TEMP_PREFIX)!;
  const names = await readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const n of names) {
    const p = join(dir, n);
    const st = await stat(p).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > TEMP_TTL_MS) {
      await unlink(p).catch(() => {});
      removed++;
    }
  }
  return removed;
}
