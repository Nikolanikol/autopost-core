// Лиды: чистые помощники и автоматический приход (кодовая фраза в комментарии, сообщение в директ).
// Запуск: TEST_DATABASE_URL=postgres://user@host:port/любая_база pnpm test
// Без TEST_DATABASE_URL проверяются только чистые функции.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { CommentItem } from "@/publishers/types";
import { cleanUsername, findPersonal, guessFromPhrase, likePattern, platformFromLabel, PRODUCTS, redactPersonal, stageAfterIncoming, todayIn } from "./leadRules";

describe("чистые помощники лидов", () => {
  it("cleanUsername убирает @ и пробелы", () => {
    assert.equal(cleanUsername("  @@Ivan_K "), "Ivan_K");
    assert.equal(cleanUsername("@"), null);
    assert.equal(cleanUsername(null), null);
  });

  it("метка ссылки бота → площадка", () => {
    assert.equal(platformFromLabel("ig_morning"), "instagram");
    assert.equal(platformFromLabel("tt"), "tiktok");
    assert.equal(platformFromLabel("tg_pamyatka"), "telegram");
    assert.equal(platformFromLabel("car_41234567"), "site");
    assert.equal(platformFromLabel(""), "telegram");
    assert.equal(platformFromLabel("xyz_1"), "other");
  });

  it("кодовая фраза → сегмент и продукт", () => {
    assert.deepEqual(guessFromPhrase("ХОЧУ ОТЧЁТ"), { segment: "report", product: "report" });
    assert.deepEqual(guessFromPhrase("Хочу расчет"), { segment: "buyer", product: null });
    assert.deepEqual(guessFromPhrase("ПАМЯТКА"), { segment: "law", product: null });
    assert.deepEqual(guessFromPhrase("что-то"), { segment: null, product: null });
  });

  it("сегодня — по часовому поясу бренда", () => {
    const t = new Date("2026-12-03T16:30:00Z"); // в Сеуле уже 4 декабря, в Москве ещё 3-е
    assert.equal(todayIn("Asia/Seoul", t), "2026-12-04");
    assert.equal(todayIn("Europe/Moscow", t), "2026-12-03");
  });

  it("этап после входящего сообщения", () => {
    assert.equal(stageAfterIncoming({ stage: "contact", source: "comment" }, false), "dialog", "ответил после кодовой фразы");
    assert.equal(stageAfterIncoming({ stage: "contact", source: "dm" }, false), null, "второе сообщение незнакомца — ещё контакт");
    assert.equal(stageAfterIncoming({ stage: "contact", source: "dm" }, true), "dialog", "ответил на наше сообщение");
    assert.equal(stageAfterIncoming({ stage: "silent", source: "manual" }, false), "dialog");
    assert.equal(stageAfterIncoming({ stage: "silent", source: "dm" }, false), "contact");
    assert.equal(stageAfterIncoming({ stage: "calc", source: "dm" }, true), null, "дальше диалога этап сам не меняется");
    assert.equal(stageAfterIncoming({ stage: "not_lead", source: "dm" }, true), null);
  });

  it("личные данные: телефон, номер документа и e-mail находим, суммы и даты — нет", () => {
    assert.equal(findPersonal("Мой номер +7 (912) 345-67-89"), "phone");
    assert.equal(findPersonal("паспорт 4510 123456"), "phone");
    assert.equal(findPersonal("пишите на ivan@mail.ru"), "email");
    assert.equal(findPersonal("Бюджет 2 500 000 ₽, K5 2022"), null);
    assert.equal(findPersonal("утильсбор 1 408 800 руб, доход 150 000 ₽"), null);
    assert.equal(findPersonal("Encar 41234567, звонить 03.12.2026"), null);
    assert.equal(findPersonal(null, undefined), null);
    assert.equal(findPersonal("ivan@mail.ru"), "email", "повторный вызов не сбит состоянием регулярки");
  });

  it("заявка из бота: личное скрываем, суммы оставляем", () => {
    assert.equal(redactPersonal("Sportage до 2 500 000 ₽, тел 89123456789, ivan@mail.ru"), "Sportage до 2 500 000 ₽, тел [скрыто], [скрыто]");
    assert.equal(redactPersonal(null), null);
  });

  it("поиск: % и _ — обычные символы", () => {
    assert.equal(likePattern("@ivan_k"), "%ivan\\_k%");
    assert.equal(likePattern("50%"), "%50\\%%");
  });
});

const ADMIN_URL = process.env.TEST_DATABASE_URL;

describe("лиды в базе", { skip: ADMIN_URL ? false : "нет TEST_DATABASE_URL" }, () => {
  const dbName = `autopost_leads_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let leads: typeof import("./leads");
  let comments: typeof import("./comments");
  let messages: typeof import("./messages");
  let db: typeof import("./db");
  let ws = "";
  let accountId = "";
  let feed: CommentItem[] = [];
  let mid = 0;

  const ACC_EXT = "17840000000000001";
  const names: Record<string, string> = { P1: "petr", P2: "ivan", P3: "olga", P4: "partner_vl" };
  const minAgo = (m: number) => Date.now() - m * 60e3;
  const top = (id: string, username: string, text: string, m: number): CommentItem => ({
    external_id: id, media_id: "M1", media_permalink: "https://www.instagram.com/reel/DgZgD60h6aZ/", parent_id: null,
    username, from_id: null, text, timestamp: new Date(minAgo(m)).toISOString(), hidden: false, replies: [],
  });
  /** Событие вебхука: in — человек пишет нам, out — мы ему (эхо). */
  const dm = (person: string, dir: "in" | "out", text: string, m: number) =>
    messages.ingestWebhookMessage(ACC_EXT, {
      sender: { id: dir === "in" ? person : ACC_EXT },
      recipient: { id: dir === "in" ? ACC_EXT : person },
      timestamp: minAgo(m),
      message: { mid: `mid-${++mid}`, text, ...(dir === "out" ? { is_echo: true } : {}) },
    });
  const lead = async (username: string) =>
    (await db.one<any>("select * from leads where workspace_id=$1 and lower(username)=lower($2)", [ws, username]))!;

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
    leads = await import("./leads");
    comments = await import("./comments");
    messages = await import("./messages");
    const { encrypt } = await import("./crypto");
    const { instagram } = await import("@/publishers/instagram");
    instagram.listRecentComments = async () => feed;
    instagram.profileUsername = async (id: string) => names[id] ?? null;

    ws = (await db.one<{ id: string }>("select id from workspaces limit 1"))!.id;
    accountId = (await db.one<{ id: string }>(
      "insert into social_accounts (workspace_id, platform, external_id, username, token_enc) values ($1,'instagram',$2,'axiskoreancar',$3) returning id",
      [ws, ACC_EXT, encrypt("test-token")]
    ))!.id;
    await db.q(
      "insert into comment_rules (workspace_id, name, keywords, action, reply_text, dm_text, auto) values ($1,'ХОЧУ РАСЧЁТ',$2,'reply_dm','Написали в директ','Здравствуйте!',false)",
      [ws, ["хочу расчет"]]
    );
    await db.q("insert into comment_rules (workspace_id, name, keywords, action, auto) values ($1,'мат',$2,'hide',false)", [ws, ["редиска"]]);
  });

  after(async () => {
    await db?.pool.end();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
  });

  it("кодовая фраза в комментарии заводит лида; правило «скрыть» и обычный комментарий — нет", async () => {
    feed = [top("C1", "ivan", "Хочу расчёт Sportage 2022", 300), top("C2", "vasya", "ты редиска", 290), top("C3", "olga", "Круто", 280)];
    await comments.syncComments(accountId);
    const ivan = await lead("ivan");
    assert.equal(ivan.source, "comment");
    assert.equal(ivan.code_phrase, "ХОЧУ РАСЧЁТ");
    assert.equal(ivan.segment, "buyer");
    assert.equal(ivan.stage, "contact");
    assert.equal(ivan.wants, "Хочу расчёт Sportage 2022");
    assert.equal(ivan.media_permalink, "https://www.instagram.com/reel/DgZgD60h6aZ/");
    assert.ok(ivan.due_on, "срок — сегодня");
    assert.equal((await db.one<any>("select count(*)::int as n from leads"))!.n, 1);
  });

  it("первое сообщение незнакомца в директ — лид «контакт»; после нашего ответа его ответ — «диалог»", async () => {
    await dm("P1", "in", "Сколько будет Morning под ключ?", 120);
    let petr = await lead("petr");
    assert.equal(petr.source, "dm");
    assert.equal(petr.stage, "contact");
    assert.equal(petr.wants, "Сколько будет Morning под ключ?");
    assert.ok(petr.conversation_id);

    await dm("P1", "in", "Из Самары", 118);
    assert.equal((await lead("petr")).stage, "contact", "второе сообщение без нашего ответа — всё ещё контакт");

    await dm("P1", "out", "Здравствуйте! Посчитаем", 100);
    await dm("P1", "in", "Спасибо, жду", 90);
    petr = await lead("petr");
    assert.equal(petr.stage, "dialog");
    assert.equal((await db.one<any>("select count(*)::int as n from leads where lower(username)='petr'"))!.n, 1, "один человек — один лид");
    const log = await db.q<any>("select event, detail from lead_log where lead_id=$1 order by id", [petr.id]);
    assert.ok(log.some((l) => l.event === "stage" && l.detail.to === "dialog"));
  });

  it("человек с кодовой фразой написал в директ — тот же лид, привязан диалог, этап «диалог»", async () => {
    await dm("P2", "in", "Здравствуйте, я про Sportage", 60);
    const ivan = await lead("ivan");
    assert.equal(ivan.source, "comment", "источник не меняется");
    assert.ok(ivan.conversation_id, "диалог привязан");
    assert.equal(ivan.stage, "dialog");
    assert.equal((await db.one<any>("select count(*)::int as n from leads where lower(username)='ivan'"))!.n, 1);
  });

  it("«молчит» оживает от сообщения, «не клиент» и поздние этапы не трогаем", async () => {
    await leads.upsertLead(ws, { username: "olga", source: "manual", stage: "silent", next_step: "ждать" });
    await leads.upsertLead(ws, { username: "partner_vl", source: "manual", stage: "not_lead" });
    await dm("P3", "in", "Вернулась к вопросу", 30);
    await dm("P4", "in", "Машина пришла", 25);
    assert.equal((await lead("olga")).stage, "dialog");
    assert.equal((await lead("partner_vl")).stage, "not_lead");
  });

  it("повтор вебхука не создаёт второго лида и не пишет историю заново", async () => {
    const before = (await db.one<any>("select count(*)::int as n from lead_log"))!.n;
    const ev = {
      sender: { id: "P1" }, recipient: { id: ACC_EXT }, timestamp: minAgo(90),
      message: { mid: `mid-${mid}`, text: "Спасибо, жду" },
    };
    await messages.ingestWebhookMessage(ACC_EXT, ev);
    assert.equal((await db.one<any>("select count(*)::int as n from lead_log"))!.n, before);
  });

  it("ручное изменение: этап в историю, null очищает, ник не может совпасть с чужим", async () => {
    const petr = await lead("petr");
    const r = await leads.updateLead(ws, petr.id, { stage: "calc", product: "korea", deal_amount: 1450000, next_step: "Прислать расчёт", due_on: "2026-12-05" });
    assert.equal(r.stage, "calc");
    assert.equal(r.deal_amount, 1450000);
    assert.equal(r.due_on, "2026-12-05");
    const cleared = await leads.updateLead(ws, petr.id, { next_step: null, stage: null as any });
    assert.equal(cleared.next_step, null);
    assert.equal(cleared.stage, "calc", "обязательное поле null не очищает");
    await assert.rejects(leads.updateLead(ws, petr.id, { username: "@IVAN" }), /уже есть/);

    // После расчёта новое сообщение этап не откатывает.
    await dm("P1", "in", "А когда будет расчёт?", 10);
    assert.equal((await lead("petr")).stage, "calc");
  });

  it("внешняя заявка с тем же id не дублируется; списки и счётчики", async () => {
    const a = await leads.upsertLead(ws, { channel: "telegram", platform: "instagram", source: "bot", source_label: "ig_morning", external_ref: "tg-555", display_name: "Заявка из бота" });
    const b = await leads.upsertLead(ws, { channel: "telegram", platform: "instagram", source: "bot", external_ref: "tg-555", wants: "Morning 2023" });
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.equal(b.lead.id, a.lead.id);
    assert.equal(b.lead.wants, "Morning 2023", "пустое поле дополнилось");

    const counts = await leads.countLeads(ws);
    assert.equal(counts.stages.not_lead, 1);
    assert.equal(counts.tabs.all, counts.tabs.active + counts.tabs.paid + counts.tabs.closed);
    const active = await leads.listLeads(ws, "active", 50);
    assert.ok(active.every((l) => ["contact", "dialog", "calc", "contract"].includes(l.stage)));
    const found = await leads.listLeads(ws, "all", 50, 0, "@PET");
    assert.deepEqual(found.map((l) => l.username), ["petr"]);
    assert.ok(found[0].conversation_status, "в списке видно состояние диалога");
  });

  it("продукт «Привоз из Китая»: лид создаётся и меняется, неизвестный продукт база не принимает", async () => {
    assert.equal(PRODUCTS.china, "Привоз из Китая");
    const { lead: voyah, created } = await leads.upsertLead(ws, { username: "voyah_fan", source: "manual", product: "china", wants: "Voyah Dream" });
    assert.equal(created, true);
    assert.equal(voyah.product, "china");
    const site = await leads.upsertLead(ws, { channel: "site", platform: "site", source: "site", external_ref: "site-china-1", product: "china" });
    assert.equal(site.lead.product, "china", "заявка с сайта или бота");
    const moved = await leads.updateLead(ws, (await lead("petr")).id, { product: "china" });
    assert.equal(moved.product, "china");
    await assert.rejects(db.q("update leads set product='usa' where id=$1", [voyah.id]), /leads_product_check/);
  });

  it("справочник продуктов совпадает с ограничением в базе", async () => {
    const def = (await db.one<{ def: string }>(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conname='leads_product_check'"
    ))!.def;
    const inDb = [...def.matchAll(/'(\w+)'::text/g)].map((m) => m[1]).sort();
    assert.deepEqual(inDb, Object.keys(PRODUCTS).sort());
  });
});
