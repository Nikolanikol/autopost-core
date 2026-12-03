// Бережное обращение с Buffer API: кэш в базе, 429, резерв лимита, отложенная очередь воркера.
// Buffer подменён (fetch), база временная. Запуск: TEST_DATABASE_URL=postgres://user@host:port/любая_база pnpm test
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIN = 60_000;

describe("Buffer API: кэш и лимиты", { skip: ADMIN_URL ? false : "нет TEST_DATABASE_URL" }, () => {
  const dbName = `autopost_buffer_test_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let api: typeof import("./bufferApi");
  let queue: typeof import("./bufferQueue");
  let db: typeof import("./db");
  let ws = "";
  const realFetch = globalThis.fetch;

  // Подменённый Buffer: один канал TikTok, очередь — массив scheduled.
  const calls: string[] = [];
  let scheduled: { id: string; dueAt: string }[] = [];
  let limited = false;
  let created = 0;
  const node = (p: { id: string; dueAt: string }) => ({
    id: p.id, text: "пост", status: "scheduled", dueAt: p.dueAt, channelId: "ch-tt", channel: { id: "ch-tt", name: "axis", service: "tiktok" },
  });
  const respond = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        ratelimit: limited ? `"15m"; r=140; t=187, "24h"; r=0; t=23202` : `"15m"; r=140; t=187, "24h"; r=500; t=23202`,
        "ratelimit-policy": `"15m"; q=150; w=900; pk=:x:, "24h"; q=600; w=86400; pk=:x:`,
        ...headers,
      },
    });

  before(async () => {
    await admin.connect();
    await admin.query(`create database "${dbName}"`);
    const url = new URL(ADMIN_URL!);
    url.pathname = "/" + dbName;
    process.env.DATABASE_URL = url.toString();
    process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.BUFFER_API_KEY = "test-buffer-key";
    process.env.BUFFER_QUEUE_LIMIT = "2";

    const mig = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await mig.connect();
    const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) await mig.query(await readFile(join(dir, f), "utf8"));
    await mig.end();

    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const query = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      const name = query.match(/(query|mutation)\s+(\w+)/)?.[2] ?? "?";
      calls.push(name);
      if (limited) {
        return respond(
          { errors: [{ message: "Too many requests from this client.", extensions: { code: "RATE_LIMIT_EXCEEDED", window: "24h" } }] },
          429,
          { "retry-after": "23202" }
        );
      }
      if (name === "ListBufferOrganizations") return respond({ data: { account: { organizations: [{ id: "org1", name: "AXIS" }] } } });
      if (name === "ListBufferChannels")
        return respond({ data: { channels: [{ id: "ch-tt", name: "axis", displayName: null, service: "tiktok", organizationId: "org1", isDisconnected: false, isQueuePaused: false }] } });
      if (name === "ListScheduledBufferPosts") return respond({ data: { posts: { edges: scheduled.map((p) => ({ node: node(p) })) } } });
      if (name === "CreateBufferPost") {
        const dueAt = query.match(/dueAt: "([^"]+)"/)?.[1] ?? new Date().toISOString();
        const post = { id: `bp-${++created}`, dueAt };
        scheduled.push(post);
        return respond({ data: { createPost: { __typename: "PostActionSuccess", post: { ...post, status: "scheduled" } } } });
      }
      return respond({ errors: [{ message: `неизвестный запрос ${name}` }] });
    }) as typeof fetch;

    db = await import("./db");
    api = await import("./bufferApi");
    queue = await import("./bufferQueue");
    ws = (await db.one<{ id: string }>("select id from workspaces limit 1"))!.id;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await db?.pool.end();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
  });

  it("чтения кэшируются в базе: каналы и очередь не перезапрашиваются", async () => {
    scheduled = [{ id: "a", dueAt: new Date(Date.now() + 40 * MIN).toISOString() }];
    await api.listBufferChannels(ws);
    await api.listBufferScheduledPosts(ws, ["ch-tt"]);
    await new Promise((r) => setTimeout(r, 2_100)); // дальше общей двухсекундной склейки запросов — только база
    assert.equal((await api.listBufferChannels(ws)).channels.length, 1);
    assert.equal((await api.listBufferScheduledPosts(ws, ["ch-tt"])).length, 1);
    assert.deepEqual(calls, ["ListBufferOrganizations", "ListBufferChannels", "ListScheduledBufferPosts"]);
    const keys = (await db.q<{ key: string }>("select key from buffer_cache where workspace_id=$1 order by key", [ws])).map((r) => r.key);
    assert.deepEqual(keys, ["channels", "posts"]);
    assert.equal(api.bufferReadIssue(ws), null);
  });

  it("после записи очередь перечитывается, а каналы — нет", async () => {
    calls.length = 0;
    await api.createBufferPost(ws, { channelId: "ch-tt", text: "x", assets: [], schedule: { at: new Date(Date.now() + 90 * MIN).toISOString() } });
    assert.equal((await api.listBufferScheduledPosts(ws, ["ch-tt"])).length, 2);
    assert.deepEqual(calls, ["CreateBufferPost", "ListScheduledBufferPosts"]);
  });

  it("429: больше не стучимся до Retry-After и показываем последние данные с пометкой", async () => {
    calls.length = 0;
    limited = true;
    await db.q("update buffer_cache set expired=true where workspace_id=$1 and key='posts'", [ws]);
    const posts = await api.listBufferScheduledPosts(ws, ["ch-tt"], { maxAgeMs: 1 });
    assert.equal(posts.length, 2, "старые данные вместо ошибки");
    const issue = api.bufferReadIssue(ws);
    assert.match(issue?.message ?? "", /суточный лимит Buffer API \(600 запросов\), снова можно через 6 ч 27 мин/);
    assert.deepEqual(calls, ["ListScheduledBufferPosts"]);

    // Дальше Buffer не трогаем вовсе: ни чтения, ни записи.
    await api.listBufferScheduledPosts(ws, ["ch-tt"], { maxAgeMs: 2 });
    await assert.rejects(
      api.createBufferPost(ws, { channelId: "ch-tt", text: "x", assets: [], schedule: "now" }),
      (e: unknown) => e instanceof api.BufferRateLimitError && e.until.getTime() > Date.now() + 6 * 3600e3
    );
    await assert.rejects(api.listBufferScheduledPosts(ws, ["ch-tt"], { maxAgeMs: 3, allowStale: false }), api.BufferRateLimitError);
    assert.equal(calls.length, 1, "после 429 запросов в Buffer не было");
  });

  it("отложенный пост при исчерпанном лимите не падает, а ждёт воркера", async () => {
    process.env.BUFFER_QUEUE_LIMIT = "10"; // место в очереди есть — мешает только лимит запросов
    const r = await queue.scheduleBufferPost(ws, {
      channel: { id: "ch-tt", service: "tiktok" }, text: "серия 4", assets: [], schedule: { at: new Date(Date.now() + 5 * 3600e3).toISOString() },
    });
    assert.equal(r.status, "pending");
    assert.match(r.row.error ?? "", /лимит Buffer API/);
    assert.equal(r.row.attempts, 1);
    assert.equal(calls.length, 1);
    process.env.BUFFER_QUEUE_LIMIT = "2";
  });

  it("почти исчерпанный лимит: чтения ждут, публикации идут", async () => {
    await api.clearBufferCache(ws);
    limited = false;
    await api.listBufferChannels(ws);
    calls.length = 0;
    // Дальше Buffer сообщает, что в сутках осталось 40 — меньше резерва в 60.
    const normalFetch = globalThis.fetch;
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      const res = await normalFetch(u, init);
      const h = new Headers(res.headers);
      h.set("ratelimit", `"15m"; r=140; t=187, "24h"; r=40; t=3600`);
      return new Response(await res.text(), { status: res.status, headers: h });
    }) as typeof fetch;
    try {
      await api.createBufferPost(ws, { channelId: "ch-tt", text: "x", assets: [], schedule: "now" });
      await assert.rejects(api.listBufferScheduledPosts(ws, ["ch-tt"]), /почти исчерпан \(осталось 40 из 600\)/);
      await api.createBufferPost(ws, { channelId: "ch-tt", text: "y", assets: [], schedule: "now" });
      assert.deepEqual(calls, ["CreateBufferPost", "CreateBufferPost"], "чтение не ушло, обе публикации ушли");
    } finally {
      globalThis.fetch = normalFetch;
    }
  });

  it("воркер спрашивает очередь, только когда в ней может освободиться место", async () => {
    await api.clearBufferCache(ws);
    calls.length = 0;
    const now = Date.now();
    scheduled = [
      { id: "s1", dueAt: new Date(now + 40 * MIN).toISOString() },
      { id: "s2", dueAt: new Date(now + 90 * MIN).toISOString() },
    ];
    await db.q("update buffer_posts set created_at = now() - interval '5 minutes' where workspace_id=$1 and status='pending'", [ws]);

    let r = await queue.topUpBufferQueues(new Date(now));
    assert.equal(r.sent, 0, "очередь полна (лимит 2)");
    assert.equal(calls.filter((c) => c === "ListScheduledBufferPosts").length, 1);

    for (const m of [5, 10, 30, 42]) await queue.topUpBufferQueues(new Date(now + m * MIN));
    assert.equal(calls.filter((c) => c === "ListScheduledBufferPosts").length, 1, "до выхода ближайшего поста Buffer не трогаем");

    // Пост s1 вышел — место освободилось; через 43 минуты воркер проверяет и досылает.
    scheduled = scheduled.filter((p) => p.id !== "s1");
    await db.q("update buffer_cache set expired=true where workspace_id=$1", [ws]);
    await new Promise((res) => setTimeout(res, 2_100));
    r = await queue.topUpBufferQueues(new Date(now + 44 * MIN));
    assert.equal(r.sent, 1);
    assert.equal(calls.filter((c) => c === "ListScheduledBufferPosts").length, 2);
    assert.equal(calls.filter((c) => c === "CreateBufferPost").length, 1);
    const row = await db.one<{ status: string; error: string | null; attempts: number }>(
      "select status, error, attempts from buffer_posts where workspace_id=$1 and text='серия 4'",
      [ws]
    );
    assert.equal(row?.status, "sent");
    assert.equal(row?.error, null);
  });
});
