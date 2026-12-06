import { NextResponse, type NextRequest } from "next/server";
import { defaultWorkspaceId } from "@/lib/db";
import { safeEqual } from "@/lib/session";
import { publicBaseUrl } from "@/lib/storage";
import { connectYouTube } from "@/lib/youtubeAuth";

export const runtime = "nodejs";

/** Возврат из Google: проверяем state, меняем код на токены, сохраняем канал в текущий бренд. */
export async function GET(req: NextRequest) {
  const back = (qs: string) => {
    const res = NextResponse.redirect(`${publicBaseUrl()}/accounts?${qs}`);
    res.cookies.delete("yt_oauth_state");
    return res;
  };
  const p = req.nextUrl.searchParams;
  if (p.get("error"))
    return back(`youtube_error=${encodeURIComponent(p.get("error") === "access_denied" ? "Доступ не выдан" : p.get("error")!)}`);

  const state = p.get("state") ?? "";
  const expected = req.cookies.get("yt_oauth_state")?.value ?? "";
  if (!state || !expected || !safeEqual(state, expected))
    return back("youtube_error=" + encodeURIComponent("Сессия подключения устарела, попробуйте ещё раз"));

  const code = p.get("code");
  if (!code) return back("youtube_error=" + encodeURIComponent("Google не вернул код авторизации"));

  try {
    const acc = await connectYouTube(await defaultWorkspaceId(), code);
    return back(`youtube_ok=${encodeURIComponent(acc?.username ?? "")}`);
  } catch (e) {
    return back(`youtube_error=${encodeURIComponent((e as Error).message)}`);
  }
}
