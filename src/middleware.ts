import { NextResponse, type NextRequest } from "next/server";
import { safeEqual, SESSION_COOKIE, sessionToken } from "@/lib/session";

// Интерфейс закрыт страницей входа (ADMIN_USER / ADMIN_PASSWORD → cookie-сессия).
// API v1 — своими ключами; /api/webhooks/* — вызывает Meta (проверка подписью); /media/* — публично (платформы скачивают файлы).
export async function middleware(req: NextRequest) {
  if (!process.env.ADMIN_USER || !process.env.ADMIN_PASSWORD)
    return new NextResponse("ADMIN_USER/ADMIN_PASSWORD не заданы", { status: 500 });
  // /privacy — открытая политика конфиденциальности: её адрес указан в приложении Meta, робот Meta должен её открыть.
  if (req.nextUrl.pathname === "/login" || req.nextUrl.pathname === "/privacy") return NextResponse.next();
  // OAuth здесь нет: MCP работает по постоянному ключу. Клиенты MCP всё равно ищут /.well-known/oauth-* —
  // отвечаем 404 в JSON, а не редиректом на HTML-страницу входа (иначе «SDK auth failed: JSON Parse error»).
  if (req.nextUrl.pathname.startsWith("/.well-known/"))
    return NextResponse.json({ error: "not_found", message: "OAuth не используется: MCP подключается с заголовком Authorization: Bearer <api key>" }, { status: 404 });

  const cookie = req.cookies.get(SESSION_COOKIE)?.value ?? "";
  if (cookie && safeEqual(cookie, await sessionToken())) return NextResponse.next();

  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = req.nextUrl.pathname === "/" ? "" : `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
  return NextResponse.redirect(url);
}

export const config = { matcher: ["/((?!api/v1|api/mcp|api/webhooks/|media/|_next/static|_next/image|favicon.ico).*)"] };
