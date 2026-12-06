// Вход через Google для канала YouTube (OAuth 2.0, веб-сервер): нужен только для комментариев канала.
// Access-токен живёт около часа, refresh — пока доступ не отозван. Пока проект Google Cloud в режиме
// «Тестирование», Google отзывает refresh через 7 дней — проект надо перевести в рабочий режим (docs/YOUTUBE.md).
// В social_accounts.token_enc хранится зашифрованный JSON { access_token, refresh_token, access_expires_at }.
import { decrypt, encrypt } from "./crypto";
import { one, q } from "./db";
import { emit } from "./notify";
import { publicBaseUrl } from "./storage";
import { myChannel, YouTubeError } from "@/publishers/youtube";

/** Чтение, ответ и модерация комментариев. Загрузку видео не просим: ролики идут через Buffer. */
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface YouTubeTokens {
  access_token: string;
  refresh_token: string;
  access_expires_at: string;
}

export const youtubeConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/** Этот адрес нужно добавить в Google Cloud: клиент OAuth → Authorized redirect URIs. */
export const youtubeRedirectUri = () => `${publicBaseUrl()}/api/oauth/youtube/callback`;

export function youtubeAuthorizeUrl(state: string) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: youtubeRedirectUri(),
    response_type: "code",
    scope: YOUTUBE_SCOPE,
    access_type: "offline",
    // Без повторного согласия Google при новом входе не выдаёт refresh-токен.
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${p}`;
}

async function tokenRequest(params: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      ...params,
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => {
    throw new YouTubeError(`Google: сеть: ${(e as Error).message}`, 0, "network");
  });
  const d: any = await res.json().catch(() => ({}));
  if (!res.ok || d.error || !d.access_token) {
    const reason = String(d.error || "http_error");
    const msg =
      reason === "invalid_grant"
        ? "доступ к YouTube отозван или истёк, подключите канал заново"
        : d.error_description || reason || `HTTP ${res.status}`;
    throw new YouTubeError(`Google: ${msg}`, res.status, reason);
  }
  return {
    access_token: String(d.access_token),
    refresh_token: d.refresh_token ? String(d.refresh_token) : undefined,
    access_expires_at: new Date(Date.now() + (Number(d.expires_in) || 3600) * 1000).toISOString(),
  };
}

/** Обмен кода на токены и сохранение канала в бренде workspaceId. */
export async function connectYouTube(workspaceId: string, code: string) {
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: youtubeRedirectUri() });
  const ch = await myChannel(t.access_token);
  let refresh = t.refresh_token;
  if (!refresh) {
    // Google не прислал refresh-токен (бывает при повторном входе) — оставляем сохранённый у этого же канала.
    const prev = await one<{ token_enc: string }>(
      "select token_enc from social_accounts where workspace_id=$1 and platform='youtube' and external_id=$2",
      [workspaceId, ch.id]
    );
    try {
      refresh = prev ? (JSON.parse(decrypt(prev.token_enc)) as YouTubeTokens).refresh_token : undefined;
    } catch {
      refresh = undefined;
    }
  }
  if (!refresh)
    throw new YouTubeError(
      "Google не выдал постоянный доступ. Удалите доступ приложения на myaccount.google.com/permissions и подключите канал заново",
      400,
      "no_refresh_token"
    );
  const tokens: YouTubeTokens = { access_token: t.access_token, refresh_token: refresh, access_expires_at: t.access_expires_at };
  return one<{ id: string; username: string }>(
    `insert into social_accounts (workspace_id, platform, external_id, username, token_enc, token_expires_at, status)
     values ($1,'youtube',$2,$3,$4,null,'active')
     on conflict (workspace_id, platform, external_id)
     do update set username=excluded.username, token_enc=excluded.token_enc, token_expires_at=null, status='active', updated_at=now()
     returning id, username`,
    [workspaceId, ch.id, ch.handle ?? ch.title, encrypt(JSON.stringify(tokens))]
  );
}

/** Действующий access-токен канала; при необходимости обновляет его. Отозванный доступ — аккаунт «нужно переподключить» и уведомление. */
export async function youtubeAccessToken(accountId: string): Promise<string> {
  const row = await one<{ token_enc: string; workspace_id: string; username: string | null }>(
    "select token_enc, workspace_id, username from social_accounts where id=$1",
    [accountId]
  );
  if (!row) throw new YouTubeError("Аккаунт YouTube не найден", 404, "account_missing");
  let t: YouTubeTokens;
  try {
    t = JSON.parse(decrypt(row.token_enc));
  } catch {
    throw new YouTubeError("Токен YouTube повреждён, подключите канал заново", 401, "invalid_grant");
  }
  if (new Date(t.access_expires_at).getTime() - Date.now() > 5 * 60_000) return t.access_token;

  try {
    const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    const next: YouTubeTokens = { ...t, access_token: fresh.access_token, access_expires_at: fresh.access_expires_at, refresh_token: fresh.refresh_token ?? t.refresh_token };
    await q("update social_accounts set token_enc=$2, updated_at=now() where id=$1", [accountId, encrypt(JSON.stringify(next))]);
    return next.access_token;
  } catch (e) {
    if (e instanceof YouTubeError && e.reason === "invalid_grant") {
      const changed = await q("update social_accounts set status='needs_reauth', updated_at=now() where id=$1 and status='active' returning id", [accountId]);
      if (changed.length)
        await emit(row.workspace_id, "account.needs_reauth", { platform: "youtube", username: row.username, error: e.message }).catch(() => {});
    }
    throw e;
  }
}
