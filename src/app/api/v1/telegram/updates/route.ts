import { after, NextResponse } from "next/server";
import { handler, HttpError, requireApiKeyContext } from "@/lib/apiAuth";
import { handleUpdate, inboxConfig } from "@/lib/tgInbox";

export const runtime = "nodejs";

// Апдейты Telegram для «одного окна» (директ Instagram ↔ темы группы), пересланные ботом KMotors:
// у бота один вебхук, он у KMotors; сообщения в темах ядра и кнопки этапов «ls:» тот передаёт сюда как есть.
// Авторизация — ключ API ядра (тот же AUTOPOST_API_KEY, которым KMotors заводит лиды).
// Отвечаем сразу: отправка в Instagram (скачать файл, перекодировать голосовое) идёт уже после ответа.
export const POST = handler(async (req: Request) => {
  const key = await requireApiKeyContext(req);
  const cfg = await inboxConfig();
  if (!cfg) throw new HttpError(503, "Одно окно выключено: не заданы TG_INBOX_BOT_TOKEN / TG_INBOX_CHAT_ID");
  if (key.scope === "brand" && key.workspaceId !== cfg.workspaceId) throw new HttpError(403, "Ключ другого бренда");
  const update = await req.json().catch(() => null);
  if (!update || typeof update !== "object" || (!update.message && !update.callback_query))
    throw new HttpError(400, "Нужен апдейт Telegram: { update_id, message | callback_query }");
  after(() => handleUpdate(update));
  return NextResponse.json({ ok: true }, { status: 202 });
});
