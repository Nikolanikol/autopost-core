// YouTube: разбор ответов API и запросы к нему (fetch подменён — сеть не нужна).
// Запуск: pnpm test
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { lastActivity, mapThread, mergeThreads, youtube, YouTubeError, type YtComment, type YtThread } from "./youtube";

const c = (id: string, author: string, text: string, at: string, extra: Partial<NonNullable<YtComment["snippet"]>> = {}): YtComment => ({
  id,
  snippet: { authorDisplayName: author, authorChannelId: { value: `UC-${author}` }, textDisplay: text, publishedAt: at, videoId: "V1", ...extra },
});
const thread = (top: YtComment, replies: YtComment[] = [], total = replies.length): YtThread => ({
  id: top.id,
  snippet: { videoId: "V1", topLevelComment: top, totalReplyCount: total },
  replies: replies.length ? { comments: replies } : undefined,
});

describe("разбор веток YouTube", () => {
  it("ветка: ник без @, канал автора, ссылка на видео, ответы", () => {
    const t = mapThread(thread(c("T1", "@Ivan", "Сколько K5?", "2026-12-07T01:00:00Z"), [c("T1.R1", "@axiskoreaa", "Около 2,4 млн", "2026-12-07T02:00:00Z")]))!;
    assert.equal(t.external_id, "T1");
    assert.equal(t.username, "Ivan");
    assert.equal(t.from_id, "UC-@Ivan");
    assert.equal(t.media_id, "V1");
    assert.equal(t.media_permalink, "https://www.youtube.com/watch?v=V1");
    assert.equal(t.hidden, false);
    assert.deepEqual(t.replies.map((r) => [r.id, r.username]), [["T1.R1", "axiskoreaa"]]);
  });

  it("исходный текст, если YouTube его отдал; на проверке — скрыт", () => {
    const t = mapThread(thread(c("T2", "@olga", "отображаемый", "2026-12-07T01:00:00Z", { textOriginal: "исходный", moderationStatus: "heldForReview" })))!;
    assert.equal(t.text, "исходный");
    assert.equal(t.hidden, true);
  });

  it("ветка без комментария или видео пропускается", () => {
    assert.equal(mapThread({ id: "X", snippet: {} }), null);
  });

  it("склейка: ветка из обоих списков — ответы по id, отметка «на проверке» побеждает", () => {
    const pub = mapThread(thread(c("T1", "@ivan", "вопрос", "2026-12-07T01:00:00Z"), [c("R1", "@a", "раз", "2026-12-07T02:00:00Z")]))!;
    const held = mapThread(
      thread(c("T1", "@ivan", "вопрос", "2026-12-07T01:00:00Z"), [
        c("R1", "@a", "раз", "2026-12-07T02:00:00Z"),
        c("R2", "@b", "ссылка", "2026-12-07T01:30:00Z", { moderationStatus: "heldForReview" }),
      ])
    )!;
    const only = mapThread(thread(c("T9", "@spam", "купи", "2026-12-07T03:00:00Z", { moderationStatus: "heldForReview" })))!;
    const out = mergeThreads([pub], [held, only]);
    assert.equal(out.length, 2);
    const t1 = out.find((x) => x.external_id === "T1")!;
    assert.deepEqual(t1.replies.map((r) => [r.id, r.hidden]), [["R2", true], ["R1", false]], "ответы по времени");
    assert.equal(out.find((x) => x.external_id === "T9")!.hidden, true);
  });

  it("последняя активность — по самому свежему ответу", () => {
    const t = mapThread(thread(c("T1", "@i", "?", "2026-11-01T00:00:00Z"), [c("R", "@j", "!", "2026-12-07T00:00:00Z")]))!;
    assert.equal(lastActivity(t), Date.parse("2026-12-07T00:00:00Z"));
  });

  it("классы ошибок: доступ, квота, сбой", () => {
    assert.equal(youtube.classifyError(new YouTubeError("x", 400, "invalid_grant")), "reauth");
    assert.equal(youtube.classifyError(new YouTubeError("x", 401, "authError")), "reauth");
    assert.equal(youtube.classifyError(new YouTubeError("x", 403, "quotaExceeded")), "rate_limit");
    assert.equal(youtube.classifyError(new YouTubeError("x", 503, "backendError")), "retry");
    assert.equal(youtube.classifyError(new YouTubeError("x", 403, "commentsDisabled")), "fatal");
  });

  it("публикация через этот аккаунт запрещена: ролики идут через Buffer", () => {
    const issues = youtube.validate([], {});
    assert.equal(issues[0]?.level, "error");
  });
});

describe("запросы к YouTube", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  type Call = { url: URL; method: string; body: any };
  function stub(handler: (u: URL, method: string, body: any) => unknown) {
    const calls: Call[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });
      const out = handler(url, init?.method ?? "GET", body);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out ?? {}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return calls;
  }

  it("опрос: все ветки канала по времени, длинная ветка дочитывается, старые отбрасываются, плюс список на проверке", async () => {
    const now = Date.now();
    const iso = (hAgo: number) => new Date(now - hAgo * 3600e3).toISOString();
    const calls = stub((u) => {
      if (u.pathname.endsWith("/commentThreads") && !u.searchParams.get("moderationStatus"))
        return {
          items: [
            thread(c("NEW", "@ivan", "Сколько?", iso(1)), [c("NEW.1", "@a", "1", iso(0.9))], 7), // ответов больше, чем пришло
            thread(c("OLD", "@old", "давно", iso(24 * 30))), // старше окна и без свежих ответов
          ],
          nextPageToken: "P2", // дальше не листаем: на странице уже есть старая ветка
        };
      if (u.pathname.endsWith("/comments"))
        return { items: Array.from({ length: 7 }, (_, i) => c(`NEW.${i + 1}`, "@a", String(i + 1), iso(0.9 - i * 0.1))) };
      return { items: [thread(c("HELD", "@spam", "ссылка", iso(2), { moderationStatus: "heldForReview" }))] };
    });

    const list = await youtube.listRecentComments!("UC-CHANNEL", "tok", { maxMedia: 30, sinceDays: 14 });
    assert.deepEqual(list.map((x) => x.external_id).sort(), ["HELD", "NEW"]);
    assert.equal(list.find((x) => x.external_id === "NEW")!.replies.length, 7);
    assert.equal(list.find((x) => x.external_id === "HELD")!.hidden, true);

    const threads = calls.filter((x) => x.url.pathname.endsWith("/commentThreads"));
    assert.equal(threads.length, 2, "одна страница опубликованных и одна на проверке");
    const p = threads[0].url.searchParams;
    assert.equal(p.get("allThreadsRelatedToChannelId"), "UC-CHANNEL");
    assert.equal(p.get("order"), "time");
    assert.equal(p.get("textFormat"), "plainText");
    assert.equal(p.get("maxResults"), "100");
    assert.equal(threads[1].url.searchParams.get("moderationStatus"), "heldForReview");
    const more = calls.find((x) => x.url.pathname.endsWith("/comments"))!;
    assert.equal(more.url.searchParams.get("parentId"), "NEW");
    assert.ok(calls.every((x) => x.url.origin === "https://www.googleapis.com"));
  });

  it("ответ: comments.insert с parentId и textOriginal", async () => {
    const calls = stub(() => ({ id: "MY-REPLY" }));
    const r = await youtube.replyToComment!("T1", "@ivan Около 2,6 млн", "tok");
    assert.equal(r.id, "MY-REPLY");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url.searchParams.get("part"), "snippet");
    assert.deepEqual(calls[0].body, { snippet: { parentId: "T1", textOriginal: "@ivan Около 2,6 млн" } });
  });

  it("скрыть — на проверку (обратимо), вернуть — опубликовать; пустой ответ API не ломает", async () => {
    const calls = stub(() => new Response(null, { status: 204 }));
    await youtube.hideComment!("C1", true, "tok");
    await youtube.hideComment!("C1", false, "tok");
    assert.deepEqual(
      calls.map((x) => [x.url.pathname.split("/").slice(-2).join("/"), x.url.searchParams.get("moderationStatus")]),
      [["comments/setModerationStatus", "heldForReview"], ["comments/setModerationStatus", "published"]]
    );
  });

  it("ошибка API — понятным текстом и с причиной", async () => {
    stub(() => new Response(JSON.stringify({ error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded" }] } }), { status: 403 }));
    await assert.rejects(youtube.replyToComment!("T1", "x", "tok"), (e: any) => {
      assert.ok(e instanceof YouTubeError);
      assert.equal(e.reason, "quotaExceeded");
      assert.match(e.message, /дневной лимит/);
      return true;
    });
  });
});
