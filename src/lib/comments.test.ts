// Ответы в ветках комментариев: сохранение при опросе и вебхуке, выдача с контекстом, ответ в ветку.
// Запуск: TEST_DATABASE_URL=postgres://user@host:port/любая_база pnpm test
// Тест сам создаёт временную базу на этом сервере, применяет миграции и удаляет её в конце.
// Без TEST_DATABASE_URL проверяются только чистые функции.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { CommentItem } from "@/publishers/types";
import { answeredAfter, threadAwaits, withMention } from "./commentThreads";

describe("чистые функции веток", () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 2, h));

  it("withMention ставит @автора в начало один раз", () => {
    assert.equal(withMention("  Да, считаем  ", "ivan"), "@ivan Да, считаем");
    assert.equal(withMention("@Ivan да", "ivan"), "@Ivan да");
    assert.equal(withMention("@ivan_2 да", "ivan"), "@ivan @ivan_2 да");
    assert.equal(withMention("текст", null), "текст");
  });

  it("ответ после нашего ждёт нас, до нашего или без нас — нет", () => {
    const ours = [{ at: t(10), targeted: false }];
    assert.equal(threadAwaits(t(11), ours), true);
    assert.equal(threadAwaits(t(9), ours), false);
    assert.equal(threadAwaits(t(11), []), false);
  });

  it("наш ответ с телефона закрывает всё до него, адресный ответ через сервис — нет", () => {
    assert.equal(answeredAfter(t(11), [{ at: t(12), targeted: false }]), true);
    assert.equal(answeredAfter(t(11), [{ at: t(12), targeted: true }]), false);
    assert.equal(threadAwaits(t(11), [{ at: t(10), targeted: false }, { at: t(12), targeted: true }]), true);
  });
});

const ADMIN_URL = process.env.TEST_DATABASE_URL;

describe("ответы в ветках в базе", { skip: ADMIN_URL ? false : "нет TEST_DATABASE_URL" }, () => {
  const dbName = `autopost_test_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let mod: typeof import("./comments");
  let db: typeof import("./db");
  let accountId = "";
  let feed: CommentItem[] = [];
  const sent: { target: string; text: string }[] = [];

  const ACC = "axiskoreancar";
  const base = Date.now() - 6 * 3600e3; // всё «случилось» 6 часов назад — старше окна автоответа
  const at = (min: number) => new Date(base + min * 60e3).toISOString();
  const reply = (id: string, username: string, text: string, min: number) => ({ id, username, text, timestamp: at(min), hidden: false });
  const top = (id: string, username: string, text: string, min: number, replies: CommentItem["replies"]): CommentItem => ({
    external_id: id, media_id: "M1", media_permalink: "https://www.instagram.com/reel/DgZgD60h6aZ/", parent_id: null,
    username, from_id: null, text, timestamp: at(min), hidden: false, replies,
  });
  const row = async (externalId: string) =>
    (await db.one("select * from ig_comments where account_id=$1 and external_id=$2", [accountId, externalId]))!;

  before(async () => {
    await admin.connect();
    await admin.query(`create database "${dbName}"`);
    const url = new URL(ADMIN_URL!);
    url.pathname = "/" + dbName;
    process.env.DATABASE_URL = url.toString();
    process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("base64");

    const mig = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await mig.connect();
    const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) await mig.query(await readFile(join(dir, f), "utf8"));
    await mig.end();

    // Модули с пулом базы — только после того, как задан DATABASE_URL.
    db = await import("./db");
    mod = await import("./comments");
    const { encrypt } = await import("./crypto");
    const { instagram } = await import("@/publishers/instagram");
    instagram.listRecentComments = async () => feed;
    instagram.replyToComment = async (target, text) => {
      sent.push({ target, text });
      return { id: `R-SENT-${sent.length}` };
    };

    const ws = (await db.one<{ id: string }>("select id from workspaces limit 1"))!.id;
    accountId = (await db.one<{ id: string }>(
      "insert into social_accounts (workspace_id, platform, external_id, username, token_enc) values ($1,'instagram','17840000000000001',$2,$3) returning id",
      [ws, ACC, encrypt("test-token")]
    ))!.id;
    // Правило «на всё» с автоответом: на ответы в ветках срабатывать не должно.
    await db.q("insert into comment_rules (workspace_id, name, keywords, action, reply_text, auto) values ($1,'всё',$2,'reply','Спасибо!',true)", [ws, ["*"]]);
  });

  after(async () => {
    await db?.pool.end();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
  });

  it("опрос сохраняет ответы в ветках; уточнение после нашего ответа — новое", async () => {
    feed = [
      top("C1", "ivan", "Сколько будет K5 под ключ?", 0, [
        reply("C1-OUR", ACC, "Около 2,4 млн до Владивостока", 5), // ответили напрямую через API
        reply("C1-IVAN", "ivan", "А если 2022 год?", 10),
      ]),
      top("C2", "olga", "Круто", 20, [reply("C2-MASHA", "masha", "согласна", 25)]), // в ветке без нас — не наше дело
      top("C3", "serg", "Есть Morning?", 30, [
        reply("C3-OUR1", ACC, "Есть, напишите в директ", 35),
        reply("C3-SERG", "serg", "спасибо", 40),
        reply("C3-OUR2", ACC, "Ждём!", 45), // ответили с телефона после него
      ]),
    ];
    const r = await mod.syncComments(accountId);
    assert.equal(r.thread_new, 1);

    const ivan = await row("C1-IVAN");
    assert.equal(ivan.parent_id, "C1");
    assert.equal(ivan.status, "new");
    assert.equal(ivan.matched_rule_id, null, "правила на ответы в ветках не срабатывают");
    assert.equal((await row("C1-OUR")).status, "ignored");
    assert.equal((await row("C2-MASHA")).status, "ignored");
    assert.equal((await row("C3-SERG")).status, "replied", "после него мы ответили с телефона — отвечен, а не пропущен");
    assert.equal((await row("C1")).status, "replied");
    assert.equal(sent.length, 0);
  });

  it("list_comments показывает ответ в ветке с родителем и нашим последним ответом", async () => {
    const list = await mod.listComments(accountId, "new", 20);
    const ivan = list.find((c) => c.external_id === "C1-IVAN");
    assert.ok(ivan, "ответ в ветке есть в выдаче");
    assert.equal(ivan.parent_username, "ivan");
    assert.equal(ivan.parent_text, "Сколько будет K5 под ключ?");
    assert.equal(ivan.our_reply_text, "Около 2,4 млн до Владивостока");
    assert.deepEqual(list.map((c) => c.external_id).sort(), ["C1-IVAN", "C2"]);
    assert.equal((await mod.countComments(accountId)).new, 2);
  });

  it("ответ на ответ в ветке уходит в ветку родителя с @автором и закрывает только его", async () => {
    const ivan = await row("C1-IVAN");
    const res = await mod.perform(ivan.id, { reply: "Для 2022 года — около 2,6 млн" });
    assert.deepEqual(res.errors, []);
    assert.deepEqual(sent.at(-1), { target: "C1", text: "@ivan Для 2022 года — около 2,6 млн" });
    const after1 = await row("C1-IVAN");
    assert.equal(after1.status, "replied");
    assert.equal(after1.reply_text, "@ivan Для 2022 года — около 2,6 млн");
    assert.equal((await row("C1")).reply_text, null, "родитель не трогаем");
  });

  it("два уточнения подряд: адресный ответ на одно не прячет второе, ответ с телефона закрывает оставшееся", async () => {
    const c1 = feed[0];
    c1.replies.push(
      reply("R-SENT-1", ACC, "@ivan Для 2022 года — около 2,6 млн", 60), // наш ответ через сервис
      reply("C1-IVAN2", "ivan", "А доставка до Москвы?", 70),
      reply("C1-IVAN3", "ivan", "И сколько ждать?", 71)
    );
    await mod.syncComments(accountId);
    assert.equal((await row("C1-IVAN2")).status, "new");
    assert.equal((await row("C1-IVAN3")).status, "new");

    await mod.perform((await row("C1-IVAN3")).id, { reply: "Около месяца" });
    c1.replies.push(reply("R-SENT-2", ACC, "@ivan Около месяца", 80));
    await mod.syncComments(accountId);
    assert.equal((await row("C1-IVAN2")).status, "new", "адресный ответ на IVAN3 не закрывает IVAN2");

    c1.replies.push(reply("C1-PHONE", ACC, "@ivan до Москвы ещё 150 тыс.", 90));
    const r = await mod.syncComments(accountId);
    assert.equal(r.marked, 1);
    assert.equal((await row("C1-IVAN2")).status, "replied");
  });

  it("вебхук: ответ в ветке после нашего ответа — новый, без автоответа; поздний опрос открывает пропущенный", async () => {
    await mod.ingestWebhookComment("17840000000000001", {
      id: "C1-IVAN4", parent_id: "C1", media: { id: "M1" }, from: { id: "999", username: "ivan" }, text: "Спасибо, а растаможка?",
    });
    const w = await row("C1-IVAN4");
    assert.equal(w.status, "new");
    assert.equal(w.matched_rule_id, null);
    assert.equal(sent.length, 2, "автоответ не ушёл");

    // Ветка, о которой база ещё не знала: вебхук сохранил ответ как «ignored»…
    await mod.ingestWebhookComment("17840000000000001", {
      id: "C4-DIMA", parent_id: "C4", media: { id: "M1" }, from: { id: "998", username: "dima" }, text: "А по гибриду?",
    });
    assert.equal((await row("C4-DIMA")).status, "ignored");
    // …а опрос нашёл наш более ранний ответ в этой ветке — ответ Димы ждёт нас.
    feed.push(top("C4", "dima", "Сколько утильсбор?", 100, [reply("C4-OUR", ACC, "5 200 ₽ при шести условиях", 110)]));
    await mod.syncComments(accountId);
    assert.equal((await row("C4-DIMA")).status, "new");

    // Пропущенный вручную обратно не открывается.
    await mod.ignoreComment((await row("C4-DIMA")).id);
    await mod.syncComments(accountId);
    assert.equal((await row("C4-DIMA")).status, "ignored");
  });

  it("вкладка «пропущенные»: чужие пропущенные без наших ответов, на них можно ответить", async () => {
    const list = await mod.listComments(accountId, "ignored", 50);
    const ids = list.map((c) => c.external_id).sort();
    assert.deepEqual(ids, ["C2-MASHA", "C4-DIMA"], "свои комментарии и ответы в выдачу не попадают");
    assert.equal((await mod.countComments(accountId)).ignored, 2);
    assert.ok(!(await mod.listComments(accountId, "all", 50)).some((c) => c.external_id === "C4-DIMA"), "в «Все» пропущенных по-прежнему нет");

    const res = await mod.perform((await row("C4-DIMA")).id, { reply: "По гибриду считаем по документам" });
    assert.deepEqual(res.errors, []);
    assert.deepEqual(sent.at(-1), { target: "C4", text: "@dima По гибриду считаем по документам" });
    assert.equal((await row("C4-DIMA")).status, "replied");
    assert.equal((await mod.countComments(accountId)).ignored, 1);
  });

  it("пропущенный, на который потом ответили мимо сервиса, уходит из «Пропущенных» в «Отвеченные»", async () => {
    // Комментарий пропустили вручную, а потом ответили на него с телефона (или напрямую через API).
    feed.push(top("C5", "stefan", "Спасибо, что вы есть", 200, []));
    await mod.syncComments(accountId);
    await mod.ignoreComment((await row("C5")).id);
    assert.equal((await row("C5")).status, "ignored");
    feed.at(-1)!.replies.push(reply("C5-OUR", ACC, "Спасибо, приятно!", 210));

    // Ответ в ветке, пропущенный вручную, после которого мы ответили в ветке с телефона.
    const c4 = feed.find((c) => c.external_id === "C4")!;
    c4.replies.push(reply("C4-OLEG", "oleg", "+1", 220));
    await mod.syncComments(accountId);
    await mod.ignoreComment((await row("C4-OLEG")).id);
    c4.replies.push(reply("C4-PHONE", ACC, "Всем спасибо!", 230));

    await mod.syncComments(accountId);
    assert.equal((await row("C5")).status, "replied");
    assert.equal((await row("C4-OLEG")).status, "replied");
    assert.deepEqual((await mod.listComments(accountId, "ignored", 50)).map((c) => c.external_id), ["C2-MASHA"]);
    assert.equal(sent.length, 3, "сами ничего не отправили");
  });
});
