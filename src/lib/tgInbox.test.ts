// Директ Instagram ↔ темы Telegram («одно окно»): тексты, кнопки, напоминания и сквозной сценарий на базе.
// Запуск: TEST_DATABASE_URL=postgres://user@host:port/любая_база pnpm test
// Без TEST_DATABASE_URL проверяются только чистые функции. Telegram и Instagram подменены — в сеть тест не ходит.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { formatRelay, headerText, parseStageCallback, pickTelegramMedia, reminderDue, reminderText, stageKeyboard } from "./tgInboxText";

const LEAD = "0b69f509-0f93-4797-9e0b-85b555c6bc0d";

describe("одно окно: чистые функции", () => {
  it("вложения из темы: что уходит в директ и в каком виде, что — нет", () => {
    const photo = pickTelegramMedia({ photo: [{ file_id: "s", file_size: 900 }, { file_id: "big", file_size: 90_000 }] });
    assert.deepEqual(photo, { type: "image", fileId: "big", size: 90_000, ext: ".jpg", toM4a: false }, "берём самое крупное фото");
    assert.deepEqual(pickTelegramMedia({ voice: { file_id: "v", mime_type: "audio/ogg" } }), { type: "audio", fileId: "v", size: null, ext: ".m4a", toM4a: true });
    assert.equal((pickTelegramMedia({ video_note: { file_id: "c" } }) as any).type, "video");
    assert.equal((pickTelegramMedia({ video: { file_id: "q", mime_type: "video/quicktime" } }) as any).ext, ".mov");
    assert.equal((pickTelegramMedia({ document: { file_id: "d", mime_type: "application/pdf" } }) as any).type, "file");
    assert.equal((pickTelegramMedia({ document: { file_id: "p", mime_type: "image/png" } }) as any).ext, ".png");
    assert.match((pickTelegramMedia({ document: { file_id: "z", mime_type: "application/zip" } }) as any).refuse, /фото, видео, голосовые и PDF/);
    assert.match((pickTelegramMedia({ sticker: { file_id: "st" } }) as any).refuse, /Стикеры/);
    assert.match((pickTelegramMedia({ location: { latitude: 1, longitude: 2 } }) as any).refuse, /не уходит/);
    assert.match((pickTelegramMedia({ video: { file_id: "h", file_size: 30 * 1048576 } }) as any).refuse, /30 МБ — сюда можно до 20 МБ/);
    assert.match((pickTelegramMedia({ photo: [{ file_id: "h", file_size: 9 * 1048576 }] }) as any).refuse, /до 8 МБ/, "у фото предел Instagram — 8 МБ");
    assert.equal(pickTelegramMedia({ text: "просто текст" }), null);
  });

  it("кнопки этапов: текущий отмечен, callback_data короче 64 байт и разбирается обратно", () => {
    const kb = stageKeyboard(LEAD, "calc")!;
    const all = kb.inline_keyboard.flat();
    assert.equal(all.length, 7);
    assert.equal(all.find((b) => b.callback_data.endsWith(":calc"))!.text, "• Расчёт");
    assert.equal(all.find((b) => b.callback_data.endsWith(":lost"))!.text, "Отказ");
    for (const b of all) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
    assert.deepEqual(parseStageCallback(`ls:${LEAD}:not_lead`), { leadId: LEAD, stage: "not_lead" });
    assert.equal(parseStageCallback(`ls:${LEAD}:boss`), null);
    assert.equal(parseStageCallback("m:take:123"), null, "кнопки бота KMotors не наши");
    assert.equal(stageKeyboard(null, null), undefined, "без лида кнопок нет");
  });

  it("сообщения в теме: кто написал видно по значку, HTML экранируется, фото, голосовые и видео — файлами", () => {
    assert.equal(formatRelay({ direction: "in", source: "webhook", text: "K5 <2022>", attachments: [] }).text, "👤 K5 &lt;2022&gt;");
    assert.match(formatRelay({ direction: "out", source: "api", text: "Посчитаем", attachments: [] }).text!, /^🖥 <i>Отправлено из ядра/);
    assert.match(formatRelay({ direction: "out", source: "webhook", text: "Да", attachments: [] }).text!, /^📱 <i>Ответили из Instagram/);
    const photo = formatRelay({ direction: "in", source: "webhook", text: "", attachments: [{ type: "image", url: "https://cdn/x.jpg" }] });
    assert.deepEqual(photo, { text: null, media: [{ kind: "photo", url: "https://cdn/x.jpg" }] });
    const voice = formatRelay({ direction: "in", source: "webhook", text: "", attachments: [{ type: "audio", url: "https://cdn/v.mp4" }, { type: "video", url: "https://cdn/c.mp4" }] });
    assert.deepEqual(voice.media.map((x) => x.kind), ["voice", "video"]);
    assert.equal(voice.text, null);
    const noUrl = formatRelay({ direction: "in", source: "poll", text: "", attachments: [{ type: "audio", url: null }] });
    assert.deepEqual(noUrl, { text: "👤 📎 голосовое", media: [] }, "без ссылки — хотя бы пометка");
    const story = formatRelay({ direction: "in", source: "poll", text: "", attachments: [{ type: "story_mention", url: "https://cdn/s" }] });
    assert.match(story.text!, /упоминание в истории — <a href="https:\/\/cdn\/s">открыть<\/a>/);
    assert.equal(formatRelay({ direction: "in", source: "webhook", text: "", attachments: [] }).text, null);
  });

  it("шапка: этап, окно ответа, ник экранирован; без лида — честно", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    const base = { username: "ivan_<b>", participantId: "P1", baseUrl: "https://post.example.com" };
    const open = headerText({ ...base, lastIncomingAt: new Date(now.getTime() - 3 * 3600e3), lead: { id: LEAD, stage: "dialog", wants: "K5 2022", next_step: "Ответить", due_on: "05.12" } }, now);
    assert.match(open, /Этап: <b>Диалог<\/b>/);
    assert.match(open, /ещё 21 час\n/);
    assert.match(open, /@ivan_&lt;b&gt;/);
    assert.match(open, /срок 05\.12/);
    const closed = headerText({ ...base, lastIncomingAt: new Date(now.getTime() - 30 * 3600e3), lead: null }, now);
    assert.match(closed, /Окно ответа закрыто/);
    assert.match(closed, /В лидах пока нет/);
  });

  it("напоминания: через час, потом за 4 часа до закрытия окна, не чаще", () => {
    assert.equal(reminderDue(0.5, 0), null);
    assert.equal(reminderDue(1.2, 0), 1);
    assert.equal(reminderDue(5, 1), null);
    assert.equal(reminderDue(20.5, 1), 2);
    assert.equal(reminderDue(20.5, 0), 2, "первое напоминание опоздало — сразу второе");
    assert.equal(reminderDue(21, 2), null);
    assert.equal(reminderDue(25, 0), null, "окно закрыто — напоминать поздно");
    assert.equal(reminderText(1, 2.3), "⏰ Ждёт ответа 2 часа. Окно Instagram закроется через 21 час.");
    assert.match(reminderText(2, 21), /закроется через 3 часа/);
  });
});

const ADMIN_URL = process.env.TEST_DATABASE_URL;

describe("одно окно: директ ↔ тема на базе", { skip: ADMIN_URL ? false : "нет TEST_DATABASE_URL" }, () => {
  const dbName = `autopost_tginbox_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let db: typeof import("./db");
  let messages: typeof import("./messages");
  let inbox: typeof import("./tgInbox");
  let ws = "";
  let mid = 0;
  const ACC_EXT = "17840000000000001";
  const CHAT = "-1001234567890";
  const names: Record<string, string> = { P1: "petr", P2: "ivan", P3: "olga", P4: "old_friend", P5: "twins" };
  const minAgo = (m: number) => Date.now() - m * 60e3;

  // Подменённый Telegram: пишет вызовы, выдаёт id тем и сообщений, умеет один раз ответить ошибкой.
  type Call = { method: string; params: any };
  let calls: Call[] = [];
  let threadSeq = 100, msgSeq = 1000;
  const failOnce: Record<string, string> = {};
  const sentToIg: { recipient: string; text: string }[] = [];
  const attachmentsToIg: { recipient: string; type: string; url: string; fileOnDisk: boolean }[] = [];
  const downloads: string[] = [];
  const fetched: string[] = [];
  const converted: string[] = [];
  let storageDir = "";
  let update = 1;
  let realConvert: (data: Buffer, to: "m4a" | "ogg") => Promise<Buffer>;
  const tgFake = async (_token: string, method: string, params: any) => {
    calls.push({ method, params });
    if (failOnce[method]) {
      const description = failOnce[method];
      delete failOnce[method];
      return { ok: false, description };
    }
    if (method === "createForumTopic") return { ok: true, result: { message_thread_id: ++threadSeq } };
    if (method === "getMe") return { ok: true, result: { username: "axis_inbox_test_bot" } };
    return { ok: true, result: { message_id: ++msgSeq } };
  };
  const of = (method: string) => calls.filter((c) => c.method === method);
  const texts = () => of("sendMessage").map((c) => String(c.params.text));
  const dm = (person: string, dir: "in" | "out", text: string, m: number, attachments?: any[]) =>
    messages.ingestWebhookMessage(ACC_EXT, {
      sender: { id: dir === "in" ? person : ACC_EXT },
      recipient: { id: dir === "in" ? ACC_EXT : person },
      timestamp: minAgo(m),
      message: { mid: `mid-${++mid}`, text, ...(attachments ? { attachments } : {}), ...(dir === "out" ? { is_echo: true } : {}) },
    });
  const topicOf = async (person: string) =>
    db.one<any>(
      "select t.* from tg_inbox_topics t join ig_conversations c on c.id=t.conversation_id where c.participant_id=$1",
      [person],
    );
  const fromManager = (thread: number, text: string, extra: Record<string, unknown> = {}) =>
    inbox.handleUpdate({
      update_id: ++update,
      message: { message_id: ++msgSeq, message_thread_id: thread, is_topic_message: true, text, from: { id: 7, is_bot: false, first_name: "Коля" }, chat: { id: Number(CHAT) }, ...extra },
    });

  before(async () => {
    await admin.connect();
    await admin.query(`create database "${dbName}"`);
    const url = new URL(ADMIN_URL!);
    url.pathname = "/" + dbName;
    process.env.DATABASE_URL = url.toString();
    process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.TG_INBOX_BOT_TOKEN = "123:test";
    process.env.TG_INBOX_CHAT_ID = CHAT;
    process.env.PUBLIC_BASE_URL = "https://post.example.com";
    storageDir = await mkdtemp(join(tmpdir(), "tginbox-storage-"));
    process.env.STORAGE_DIR = storageDir;

    const mig = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await mig.connect();
    const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) await mig.query(await readFile(join(dir, f), "utf8"));
    await mig.end();

    db = await import("./db");
    messages = await import("./messages");
    inbox = await import("./tgInbox");
    inbox.telegram.call = tgFake;
    inbox.telegram.upload = async (_token, method, params, file) => {
      calls.push({ method, params: { ...params, file: file.filename, mime: file.mime } });
      return { ok: true, result: { message_id: ++msgSeq } };
    };
    inbox.telegram.download = async (_token, fileId) => {
      downloads.push(fileId);
      return fileId === "gone" ? { error: "Bad Request: file is too big" } : { data: Buffer.from(`tg:${fileId}`) };
    };
    inbox.media.fetchBytes = async (url) => {
      fetched.push(url);
      if (url.includes("expired")) throw new Error("скачать не удалось: HTTP 403");
      return Buffer.from(`ig:${url}`);
    };
    realConvert = inbox.media.convert;
    inbox.media.convert = async (data, to) => {
      converted.push(to);
      return Buffer.concat([Buffer.from(`${to}:`), data]);
    };
    const { encrypt } = await import("./crypto");
    const { instagram } = await import("@/publishers/instagram");
    instagram.profileUsername = async (id: string) => names[id] ?? null;
    instagram.sendMessage = async (_ext: string, recipient: string, text: string) => {
      sentToIg.push({ recipient, text });
      return { id: `sent-${sentToIg.length}` };
    };
    instagram.sendAttachment = async (_ext: string, recipient: string, att: { type: string; url: string }) => {
      const key = att.url.split("/media/")[1];
      const fileOnDisk = await stat(join(storageDir, key)).then(() => true, () => false);
      attachmentsToIg.push({ recipient, ...att, fileOnDisk });
      return { id: `att-${attachmentsToIg.length}` };
    };

    ws = (await db.one<{ id: string }>("select id from workspaces limit 1"))!.id;
    await db.q(
      "insert into social_accounts (workspace_id, platform, external_id, username, token_enc) values ($1,'instagram',$2,'axiskoreancar',$3)",
      [ws, ACC_EXT, encrypt("test-token")],
    );
  });

  after(async () => {
    await db?.pool.end();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
    await rm(storageDir, { recursive: true, force: true });
  });

  it("первое сообщение в директ: тема «IG · @ник», шапка с этапом и кнопками, само сообщение", async () => {
    await dm("P1", "in", "Сколько K5 2022 под ключ?", 10);
    const topics = of("createForumTopic");
    assert.equal(topics.length, 1);
    assert.equal(topics[0].params.name, "IG · @petr");
    assert.equal(topics[0].params.chat_id, CHAT);
    const [head, msg] = of("sendMessage");
    assert.match(head.params.text, /Instagram · @petr/);
    assert.match(head.params.text, /Этап: <b>Контакт<\/b>/, "лид заведён до копирования — шапка его видит");
    assert.equal(head.params.reply_markup.inline_keyboard.flat().length, 7);
    assert.equal(msg.params.text, "👤 Сколько K5 2022 под ключ?");
    assert.equal(msg.params.message_thread_id, threadSeq);
    const t = await topicOf("P1");
    assert.equal(Number(t.thread_id), threadSeq);
    assert.ok(t.header_message_id, "шапку запомнили — её будем обновлять");
  });

  it("второе сообщение — в ту же тему, без новой темы; фото — картинкой", async () => {
    calls = [];
    await dm("P1", "in", "", 9, [{ type: "image", payload: { url: "https://cdn.example/k5.jpg" } }]);
    await dm("P1", "in", "Из Краснодара", 8);
    assert.equal(of("createForumTopic").length, 0);
    assert.equal(of("sendPhoto")[0].params.photo, "https://cdn.example/k5.jpg");
    assert.deepEqual(texts(), ["👤 Из Краснодара"]);
  });

  it("ответ из темы уходит в директ, в тему обратно не копируется; эхо Instagram — тоже", async () => {
    const t = await topicOf("P1");
    calls = [];
    await fromManager(Number(t.thread_id), "Здравствуйте! Пришлите ссылку на объявление");
    assert.deepEqual(sentToIg.at(-1), { recipient: "P1", text: "Здравствуйте! Пришлите ссылку на объявление" });
    assert.equal(of("setMessageReaction").length, 1, "👍 — знак, что ушло");
    assert.ok(!texts().some((x) => x.includes("Отправлено из ядра")), "свой ответ в тему не дублируется");
    const out = await db.one<any>("select * from ig_messages where direction='out' order by created_at desc limit 1");
    assert.ok(out.tg_relayed_at);
    assert.equal((await db.one<any>("select status from ig_conversations where participant_id='P1'"))!.status, "replied");

    calls = [];
    await dm("P1", "out", "Здравствуйте! Пришлите ссылку на объявление", 0); // эхо того же ответа
    assert.equal(of("sendMessage").length, 0);
  });

  it("ответ из приложения Instagram и из ядра появляется в теме с пометкой", async () => {
    calls = [];
    await dm("P1", "out", "Это я с телефона", 0);
    assert.match(texts()[0], /^📱 <i>Ответили из Instagram:<\/i>\nЭто я с телефона$/);
    const conv = (await db.one<any>("select id from ig_conversations where participant_id='P1'"))!.id;
    await db.q("update ig_conversations set last_incoming_at=now() where id=$1", [conv]);
    calls = [];
    const r = await messages.replyToConversation(conv, "Ответ со страницы «Сообщения»");
    assert.ok(r.ok);
    assert.match(texts()[0], /^🖥 <i>Отправлено из ядра:<\/i>\nОтвет со страницы/);
  });

  it("заметка «!» и стикер из темы клиенту не уходят", async () => {
    const t = await topicOf("P1");
    const before = sentToIg.length + attachmentsToIg.length;
    calls = [];
    await fromManager(Number(t.thread_id), "!перезвонить в пятницу");
    await fromManager(Number(t.thread_id), "", { text: undefined, caption: "!это себе", photo: [{ file_id: "note" }] });
    await fromManager(Number(t.thread_id), "", { text: undefined, sticker: { file_id: "st" } });
    assert.equal(sentToIg.length + attachmentsToIg.length, before);
    assert.deepEqual(downloads, [], "заметку с фото даже не скачиваем");
    assert.deepEqual(texts(), ["⚠️ Стикеры в директ не уходят."]);
  });

  it("фото с подписью из темы: файл по временной ссылке, потом подпись текстом; эхо Instagram в тему не дублируется", async () => {
    const t = await topicOf("P1");
    calls = [];
    await fromManager(Number(t.thread_id), "", { text: undefined, caption: "Вот такой K5 нашли", photo: [{ file_id: "small" }, { file_id: "k5", file_size: 200_000 }] });
    assert.deepEqual(downloads.at(-1), "k5");
    const att = attachmentsToIg.at(-1)!;
    assert.equal(att.recipient, "P1");
    assert.equal(att.type, "image");
    assert.match(att.url, /^https:\/\/post\.example\.com\/media\/tmp-dm\/[0-9a-f-]{36}\.jpg$/);
    assert.ok(att.fileOnDisk, "Instagram скачивает файл с нашего адреса — к отправке он уже лежит");
    assert.deepEqual(sentToIg.at(-1), { recipient: "P1", text: "Вот такой K5 нашли" });
    assert.equal(of("setMessageReaction").length, 1);
    assert.equal(texts().length, 0, "ни ошибок, ни дублей в теме");
    const stored = await db.q<any>(
      "select text, attachments, tg_relayed_at from ig_messages m join ig_conversations c on c.id=m.conversation_id where c.participant_id='P1' and m.source='api' order by m.created_at desc limit 2",
    );
    assert.ok(stored.every((r) => r.tg_relayed_at));
    assert.deepEqual(stored.find((r) => !r.text)!.attachments, [{ type: "image", url: null }], "временную ссылку в базе не храним");

    calls = [];
    await dm("P1", "out", "", 0, [{ type: "image", payload: { url: "https://cdn.example/echo.jpg" } }]); // эхо отправленного фото
    assert.equal(of("sendPhoto").length, 0);
  });

  it("голосовое из темы перекодируется в M4A и уходит аудио; большой файл и ошибка Telegram — понятный отказ", async () => {
    const t = await topicOf("P1");
    calls = [];
    converted.length = 0;
    await fromManager(Number(t.thread_id), "", { text: undefined, voice: { file_id: "voice1", mime_type: "audio/ogg", file_size: 30_000 } });
    assert.deepEqual(converted, ["m4a"]);
    const att = attachmentsToIg.at(-1)!;
    assert.equal(att.type, "audio");
    assert.match(att.url, /\.m4a$/);
    assert.equal(of("setMessageReaction").length, 1);

    const before = attachmentsToIg.length;
    calls = [];
    await fromManager(Number(t.thread_id), "", { text: undefined, video: { file_id: "huge", mime_type: "video/mp4", file_size: 40 * 1048576 } });
    await fromManager(Number(t.thread_id), "", { text: undefined, document: { file_id: "gone", mime_type: "application/pdf" } });
    assert.equal(attachmentsToIg.length, before);
    assert.ok(!downloads.includes("huge"), "заведомо большой файл не качаем");
    assert.match(texts()[0], /40 МБ — сюда можно до 20 МБ/);
    assert.match(texts()[1], /Не ушло в директ: Telegram не отдал файл/);
  });

  it("из директа: голосовое — голосовым, видео — видео, протухшая ссылка — ссылкой", async () => {
    calls = [];
    converted.length = 0;
    await dm("P1", "in", "", 0, [{ type: "audio", payload: { url: "https://cdn.example/voice.mp4" } }]);
    assert.deepEqual(converted, ["ogg"]);
    const v = of("sendVoice")[0].params;
    assert.equal(v.caption, "👤");
    assert.equal(v.file, "voice.ogg");
    assert.equal(v.mime, "audio/ogg");
    await dm("P1", "in", "", 0, [{ type: "video", payload: { url: "https://cdn.example/clip.mp4" } }]);
    assert.equal(of("sendVideo")[0].params.video, "https://cdn.example/clip.mp4");
    await dm("P1", "in", "", 0, [{ type: "audio", payload: { url: "https://cdn.example/expired.mp4" } }]);
    assert.match(texts().at(-1)!, /^👤 📎 голосовое — <a href="https:\/\/cdn\.example\/expired\.mp4">открыть<\/a>$/);
  });

  it("анонимный админ группы (пишет от имени группы) — его ответ уходит в директ", async () => {
    const t = await topicOf("P1");
    const before = sentToIg.length;
    calls = [];
    await fromManager(Number(t.thread_id), "Ответ от имени группы", {
      from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
      sender_chat: { id: Number(CHAT), type: "supergroup" },
    });
    assert.equal(sentToIg.length, before + 1);
    assert.equal(sentToIg.at(-1)!.text, "Ответ от имени группы");
    await fromManager(Number(t.thread_id), "Чужой канал", {
      from: { id: 136817688, is_bot: true, first_name: "Channel" },
      sender_chat: { id: -1009999999999, type: "channel" },
    });
    assert.equal(sentToIg.length, before + 1, "от имени чужого канала — не менеджер");
  });

  it("повтор того же апдейта (KMotors переслал дважды) — в директ уходит один раз", async () => {
    const t = await topicOf("P1");
    const before = sentToIg.length;
    const u = {
      update_id: 777_000,
      message: { message_id: 55, message_thread_id: Number(t.thread_id), is_topic_message: true, text: "Один раз", from: { id: 7 }, chat: { id: Number(CHAT) } },
    };
    await inbox.handleUpdate(u);
    await inbox.handleUpdate(u);
    assert.equal(sentToIg.length, before + 1);
  });

  it("чужая тема (клиент бота KMotors) и сообщения бота — не трогаем", async () => {
    const before = sentToIg.length;
    calls = [];
    await fromManager(99999, "Ответ клиенту бота");
    await inbox.handleUpdate({ message: { message_id: 1, message_thread_id: 101, is_topic_message: true, text: "я бот", from: { id: 1, is_bot: true }, chat: { id: Number(CHAT) } } });
    assert.equal(sentToIg.length, before);
    assert.equal(calls.length, 0);
  });

  it("кнопка этапа меняет этап лида и шапку", async () => {
    const lead = (await db.one<any>("select id from leads where lower(username)='petr'"))!;
    calls = [];
    await inbox.handleUpdate({ callback_query: { id: "cq1", data: `ls:${lead.id}:calc`, message: { chat: { id: Number(CHAT) }, message_id: 1 } } });
    assert.equal((await db.one<any>("select stage from leads where id=$1", [lead.id]))!.stage, "calc");
    assert.equal(of("answerCallbackQuery")[0].params.text, "Этап: Расчёт");
    assert.match(of("editMessageText")[0].params.text, /Этап: <b>Расчёт<\/b>/);
    assert.equal((await db.one<any>("select count(*)::int as n from lead_log where lead_id=$1 and event='stage'", [lead.id]))!.n >= 1, true);
  });

  it("окно 24 часа закрыто: в директ не уходит, в теме — понятное объяснение", async () => {
    const t = await topicOf("P1");
    await db.q("update ig_conversations set last_incoming_at=now() - interval '25 hours' where participant_id='P1'");
    const before = sentToIg.length;
    calls = [];
    await fromManager(Number(t.thread_id), "Добрый день, вы ещё ищете?");
    assert.equal(sentToIg.length, before);
    assert.match(texts()[0], /больше 24 часов назад.*из приложения Instagram/);
    downloads.length = 0;
    await fromManager(Number(t.thread_id), "", { text: undefined, photo: [{ file_id: "late" }] });
    assert.deepEqual(downloads, [], "окно закрыто — файл не качаем");
    assert.match(texts()[1], /больше 24 часов назад/);
  });

  it("два сообщения одновременно (вебхук и опрос) — одна тема", async () => {
    calls = [];
    await Promise.all([dm("P5", "in", "Привет", 3), dm("P5", "in", "Есть Sportage?", 2)]);
    assert.equal(of("createForumTopic").length, 1);
    assert.equal(texts().filter((x) => x.startsWith("👤")).length, 2);
  });

  it("старое сообщение (до включения) — не по одному, а блоком «Раньше в переписке» в новой теме", async () => {
    calls = [];
    await dm("P4", "in", "Давний вопрос про Morning", 72 * 60);
    assert.equal(of("createForumTopic").length, 0);
    await dm("P4", "in", "Снова я", 1);
    assert.equal(of("createForumTopic").length, 1);
    const all = texts();
    assert.ok(all.some((x) => x.startsWith("<b>Раньше в переписке:</b>") && x.includes("Давний вопрос про Morning")));
    assert.ok(all.includes("👤 Снова я"));
  });

  it("тему удалили руками — заводится новая, сообщение не теряется", async () => {
    calls = [];
    failOnce.sendMessage = "Bad Request: message thread not found";
    await dm("P4", "in", "Вы тут?", 0);
    assert.equal(of("createForumTopic").length, 1);
    assert.ok(texts().includes("👤 Вы тут?"));
    const t = await topicOf("P4");
    assert.equal(Number(t.thread_id), threadSeq);
  });

  it("Telegram недоступен — сообщение не теряется и уходит со следующей попыткой", async () => {
    calls = [];
    failOnce.sendMessage = "Too Many Requests: retry after 3";
    await dm("P2", "in", "Здравствуйте", 5); // тема создаётся, шапка падает — не страшно
    calls = [];
    failOnce.sendMessage = "Too Many Requests: retry after 3";
    await dm("P2", "in", "Алло", 4);
    const left = await db.one<any>("select count(*)::int as n from ig_messages m join ig_conversations c on c.id=m.conversation_id where c.participant_id='P2' and m.tg_relayed_at is null");
    assert.equal(left!.n, 1, "не ушедшее осталось непомеченным");
    calls = [];
    assert.deepEqual(await inbox.relayPending(), { conversations: 1, relayed: 1 }, "досылка worker'ом, без нового сообщения");
    assert.ok(texts().includes("👤 Алло"));
    assert.deepEqual(await inbox.relayPending(), { conversations: 0, relayed: 0 });
  });

  it("напоминания: через час и за 4 часа до закрытия окна, по одному разу", async () => {
    // Остальным из прошлых проверок уже ответили — ждёт только olga.
    await db.q("update ig_conversations set status='replied'");
    await dm("P3", "in", "Подскажите по Tucson", 120);
    calls = [];
    assert.deepEqual(await inbox.remindWaiting(), { sent: 1 });
    assert.equal(texts().filter((x) => x.includes("Ждёт ответа 2 часа")).length, 1);
    assert.deepEqual(await inbox.remindWaiting(), { sent: 0 }, "повторно не напоминаем");
    const later = new Date(Date.now() + 18.5 * 3600e3);
    assert.deepEqual(await inbox.remindWaiting(later), { sent: 1 });
    assert.match(texts().at(-1)!, /закроется через 3 часа/);
    assert.deepEqual(await inbox.remindWaiting(later), { sent: 0 });
    // Человек написал снова — счётчик напоминаний начинается заново.
    await dm("P3", "in", "Ау", 70);
    assert.deepEqual(await inbox.remindWaiting(), { sent: 1 });
  });

  it("не клиент и отвеченные — без напоминаний", async () => {
    await db.q("update leads set stage='not_lead' where lower(username)='olga'");
    await db.q("update ig_conversations set tg_remind_for=null, tg_remind_count=0 where participant_id='P3'");
    assert.deepEqual(await inbox.remindWaiting(), { sent: 0 }, "ждёт больше часа, но не клиент");
    await db.q("update leads set stage='dialog' where lower(username)='olga'");
    await db.q("update ig_conversations set status='replied' where participant_id='P3'");
    assert.deepEqual(await inbox.remindWaiting(), { sent: 0 }, "последними ответили мы");
  });

  it("проверка бота при запуске: только читает, вебхук KMotors не трогает", async () => {
    calls = [];
    const real = tgFake;
    inbox.telegram.call = async (token, method, params) => {
      if (method === "getChatMember") { calls.push({ method, params }); return { ok: true, result: { status: "administrator", can_manage_topics: true } }; }
      if (method === "getWebhookInfo") { calls.push({ method, params }); return { ok: true, result: { url: "https://kmotors.example/api/telegram-webhook" } }; }
      return real(token, method, params);
    };
    const r = await inbox.checkBot();
    inbox.telegram.call = real;
    assert.equal(r, "бот @axis_inbox_test_bot; апдейты получает kmotors.example и пересылает в /api/v1/telegram/updates");
    assert.deepEqual(calls.map((c) => c.method), ["getMe", "getChatMember", "getWebhookInfo"]);
  });

  it("ffmpeg: голосовое Telegram (OGG/Opus) ↔ M4A для Instagram", { skip: hasFfmpeg() ? false : "нет ffmpeg" }, async () => {
    const wav = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "wav", "pipe:1"]);
    const ogg = await realConvert(wav, "ogg");
    assert.equal(ogg.subarray(0, 4).toString(), "OggS");
    const m4a = await realConvert(ogg, "m4a");
    assert.equal(m4a.subarray(4, 8).toString(), "ftyp");
  });

  it("без токена связка выключена и ничего не шлёт", async () => {
    const token = process.env.TG_INBOX_BOT_TOKEN;
    delete process.env.TG_INBOX_BOT_TOKEN;
    calls = [];
    await dm("P2", "in", "Без связки", 0);
    assert.equal(calls.length, 0);
    process.env.TG_INBOX_BOT_TOKEN = token;
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
