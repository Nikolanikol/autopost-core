import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { publicBaseUrl } from "@/lib/storage";
import { youtubeAuthorizeUrl, youtubeConfigured } from "@/lib/youtubeAuth";

export const runtime = "nodejs";

/** Начало подключения YouTube: защитный state в cookie и переход на страницу согласия Google. */
export async function GET() {
  if (!youtubeConfigured())
    return new NextResponse("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET не заданы в .env (инструкция — docs/YOUTUBE.md)", { status: 500 });
  const state = randomBytes(16).toString("hex");
  const res = NextResponse.redirect(youtubeAuthorizeUrl(state));
  res.cookies.set("yt_oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
    secure: publicBaseUrl().startsWith("https://"),
    maxAge: 600,
    path: "/",
  });
  return res;
}
