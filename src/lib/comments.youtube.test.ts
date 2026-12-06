// Комментарии YouTube в базе: опрос, свои ответы по каналу, правила только аккаунта, без лидов и личных сообщений.
// Запуск: TEST_DATABASE_URL=postgres://user@host:port/любая_база pnpm test
// Тест сам создаёт временную базу на этом сервере, применяет миграции и удаляет её в конце.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { CommentItem } from "@/publishers/types";

const ADMIN_URL = process.env.TEST_DATABASE_URL;

describe("комментарии YouTube в базе", { skip: ADMIN_URL ? false : "нет TEST_DATABASE_URL" }, () => {
  const dbName = `autopost_test_yt_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let mod: typeof import("./comments");
  let db: typeof import("./db");
  let ytId = "";
  let ws = "";
  let feed: CommentItem[] = [];
  const sent: { target: string; text: string }[] = [];
  const moderated: { id: string; hide: boolean }[] = [];

  const CHANNEL = "UC-AXIS";
  const base = Date.now() - 6 * 3600e3;
  const at = (min: number) => new Date(base + min * 60e3).toISOString();
  const reply = (id: string, username: string, fromId: string, text: string, min: number, hidden = false) => ({
    id, username, from_id: fromId, text, timestamp: at(min), hidden,
  });
  const top = (id: string, username: string, fromId: string, text: string, min: number, replies: CommentItem["replies"] = [], hidden = false): CommentItem => ({
    external_id: id, media_id: "V1", media_permalink: "https://www.youtube.com/watch?v=V1", parent_id: null,
    username, from_id: fromId, text, timestamp: at(min), hidden, replies,
  });
  const row = async (externalId: string) =>
    (await db.one("select * from ig_comments where account_id=$1 and external_id=$2", [ytId, externalId]))!;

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

    db = await import("./db");
    mod = await import("./comments");
    const { encrypt } = await import("./crypto");
    const { youtube } = await import("@/publishers/youtube");
    youtube.listRecentComments = async () => feed;
    youtube.replyToComment = async (target, text, token) => {
      assert.equal(token, "yt-access", "в провайдер уходит действующий access-токен, а не JSON");
      sent.push({ target, text });
      return { id: `YT-SENT-${sent.length}` };
    };
    youtube.hideComment = async (id, hide) => {
      moderated.push({ id, hide });
    };

    ws = (await db.one<{ id: string }>("select id from workspaces limit 1"))!.id;
    const tokens = { access_token: "yt-access", refresh_token: "yt-refresh", access_expires_at: new Date(Date.now() + 3600e3).toISOString() };
    ytId = (await db.one<{ id: string }>(
      "insert into social_accounts (workspace_id, platform, external_id, username, token_enc) values ($1,'youtube',$2,'axiskoreaa',$3) returning id",
      [ws, CHANNEL, encrypt(JSON.stringify(tokens))]
    ))!.id;
    // Общее правило бренда под Instagram (кодовая фраза + директ) — на YouTube не должно срабатывать.
    await db.q("insert into comment_rules (workspace_id, name, keywords, action, reply_text, dm_text) values ($1,'ХОЧУ РАСЧЁТ',$2,'reply_dm','Отправили в директ','Пришлите ссылку')", [
      ws, ["хочу расчёт"],
    ]);
    // Правило именно YouTube-аккаунта — срабатывает.
    await db.q("insert into comment_rules (workspace_id, account_id, name, keywords, action, reply_text) values ($1,$2,'YT: сколько',$3,'reply','{username}, посчитаем в Telegram: ссылка в шапке канала')", [
      ws, ytId, ["сколько"],
    ]);
  });

  after(async () => {
    await db?.pool.end();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
  });

  it("опрос: свои комментарии узнаются по каналу, общие правила и лиды не срабатывают, правило аккаунта — да", async () => {
    feed = [
      top("T1", "ivan", "UC-IVAN", "Хочу расчёт на Sportage", 0),
      top("T2", "olga", "UC-OLGA", "Сколько стоит K5?", 10),
      // Ответ с канала (из YouTube Studio): ник отображается иначе, но канал наш.
      top("T3", "petr", "UC-PETR", "Есть Morning?", 20, [
        reply("T3.OUR", "AXIS Korean Car", CHANNEL, "Есть, пишите", 25),
        reply("T3.PETR", "petr", "UC-PETR", "А дизель?", 30),
      ]),
      top("T4", "spam", "UC-SPAM", "заработок тут", 40, [], true), // YouTube придержал на проверке
    ];
    const r = await mod.syncComments(ytId);
    assert.equal(r.added, 6);

    const t1 = await row("T1");
    assert.equal(t1.status, "new");
    assert.equal(t1.matched_rule_id, null, "правило бренда под Instagram на YouTube не действует");
    const t2 = await row("T2");
    assert.equal(t2.suggested_reply, "@olga, посчитаем в Telegram: ссылка в шапке канала");
    assert.equal(t2.suggested_dm, null);
    assert.equal((await row("T3.OUR")).status, "ignored", "наш ответ по id канала");
    assert.equal((await row("T3")).status, "replied");
    assert.equal((await row("T3.PETR")).status, "new", "уточнение после нашего ответа ждёт нас");
    assert.equal((await row("T4")).hidden, true);

    const leads = await db.one<{ n: number }>("select count(*)::int as n from leads");
    assert.equal(leads!.n, 0, "из комментариев YouTube лидов нет");
  });

  it("ответ на уточнение уходит в ветку с @автором; личное сообщение — понятная ошибка", async () => {
    const petr = await row("T3.PETR");
    const res = await mod.perform(petr.id, { reply: "Дизеля нет, есть бензин", dm: "привет" });
    assert.deepEqual(sent.at(-1), { target: "T3", text: "@petr Дизеля нет, есть бензин" });
    assert.equal(res.ok, false);
    assert.match(res.errors.join(" "), /на YouTube нет личных сообщений/);
    const after = await row("T3.PETR");
    assert.equal(after.status, "replied", "ответ ушёл — комментарий закрыт, хоть личное и не отправилось");
    assert.equal(after.dm_sent_at, null);
  });

  it("придержанный YouTube можно опубликовать, а скрыть — отправить на проверку", async () => {
    const spam = await row("T4");
    await mod.perform(spam.id, { unhide: true });
    assert.equal((await row("T4")).hidden, false);
    await mod.perform((await row("T1")).id, { hide: true });
    assert.deepEqual(moderated, [{ id: "T4", hide: false }, { id: "T1", hide: true }]);
    assert.equal((await row("T1")).status, "hidden");
  });
});
