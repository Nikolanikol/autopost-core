// Вебхук Instagram: Meta сюда присылает события (комментарии, упоминания, сообщения).
//   GET  — проверка адреса при настройке (hub.challenge, сверяем IG_WEBHOOK_VERIFY_TOKEN).
//   POST — события; подлинность проверяем подписью X-Hub-Signature-256 (секрет приложения META_APP_SECRET).
// События складываются в ig_events «как есть» — из них потом строятся раздел комментариев и плашка упоминаний.
import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ingestWebhookComment } from "@/lib/comments";
import { ingestWebhookMessage } from "@/lib/messages";
import { q } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const expected = process.env.IG_WEBHOOK_VERIFY_TOKEN;
  if (expected && p.get("hub.mode") === "subscribe" && p.get("hub.verify_token") === expected) {
    return new Response(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("forbidden", { status: 403 });
}

/** Подпись Meta: "<алгоритм>=<hex HMAC тела секретом приложения>". Считаем по байтам тела как они пришли. */
function signatureMatches(raw: Buffer, header: string | null, secret: string, algo: "sha256" | "sha1") {
  const prefix = `${algo}=`;
  if (!header?.startsWith(prefix)) return false;
  const expected = createHmac(algo, secret).update(raw).digest("hex");
  const got = header.slice(prefix.length).trim().toLowerCase();
  return got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

/** Каков секрет, не раскрывая его: длина, пробелы по краям, похож ли на секрет Meta (32 знака 0-9a-f). */
function describeSecret(value: string) {
  const t = value.trim();
  return [
    `секрет ${value.length} знаков`,
    value !== t ? "с пробелами или переводом строки по краям" : "",
    /^[0-9a-f]{32}$/.test(t) ? "" : "не похож на секрет Meta (32 знака 0-9a-f)",
  ]
    .filter(Boolean)
    .join(", ");
}

export async function POST(req: Request) {
  const rawSecret = process.env.META_APP_SECRET ?? "";
  // Пробел или перевод строки при вставке в Coolify не видно глазами, а подпись из-за него не сходится.
  const secret = rawSecret.trim();
  if (!secret) return NextResponse.json({ error: "META_APP_SECRET не задан" }, { status: 503 });
  const raw = Buffer.from(await req.arrayBuffer());
  const sig256 = req.headers.get("x-hub-signature-256");
  if (!signatureMatches(raw, sig256, secret, "sha256")) {
    // Meta кладёт ещё и старую подпись sha1. Сошлась sha1, а sha256 нет — дело в подсчёте; не сошлись обе — секрет не тот.
    const sig1 = req.headers.get("x-hub-signature");
    const sha1 = !sig1 ? "sha1 нет" : signatureMatches(raw, sig1, secret, "sha1") ? "sha1 сошлась" : "sha1 тоже не сошлась";
    console.warn(
      `[webhook] отклонён: подпись не сошлась (${sig256 ? "sha256 есть" : "sha256 нет"}, ${sha1}, ${raw.length} байт; ${describeSecret(rawSecret)})`
    );
    return NextResponse.json({ error: "bad signature" }, { status: 401 });
  }

  let body: any;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }

  for (const entry of body.entry ?? []) {
    const igId = String(entry.id ?? "");
    const acc = igId ? (await q<{ id: string }>("select id from social_accounts where platform='instagram' and external_id=$1 limit 1", [igId]))[0] : undefined;
    const items: { field: string; payload: unknown }[] = [
      ...(entry.changes ?? []).map((c: any) => ({ field: String(c.field), payload: c.value ?? {} })),
      ...(entry.messaging ?? []).map((m: any) => ({ field: "messages", payload: m })),
    ];
    // Одна строка на пакет: что пришло и для какого аккаунта. Текст сообщений и комментариев в лог не пишем.
    console.log(`[webhook] ${items.map((i) => i.field).join(", ") || "пусто"} → ${igId || "?"}${acc ? "" : " (аккаунт не наш)"}`);
    for (const it of items) {
      await q("insert into ig_events (account_id, ig_user_id, field, payload) values ($1,$2,$3,$4)", [
        acc?.id ?? null,
        igId || null,
        it.field,
        JSON.stringify(it.payload),
      ]);
      // Комментарий → в раздел «Комментарии» (+ правила автоответа). Ошибка тут не должна ронять приём события.
      if (it.field === "comments" && igId) {
        try {
          await ingestWebhookComment(igId, it.payload);
        } catch (e) {
          console.error("[webhook] comment ingest failed:", (e as Error).message);
        }
      }
      // Личное сообщение → в раздел «Сообщения».
      if (it.field === "messages" && igId) {
        try {
          await ingestWebhookMessage(igId, it.payload);
        } catch (e) {
          console.error("[webhook] message ingest failed:", (e as Error).message);
        }
      }
    }
  }
  // Meta ждёт быстрый 200, иначе повторяет доставку.
  return NextResponse.json({ ok: true });
}
