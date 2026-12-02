import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAssetsLiteral,
  buildMetadataLiteral,
  checkThreadsText,
  matchBufferChannels,
  planBufferChannel,
  threadsLength,
  youtubeTitleFromCaption,
  type BufferChannelLike,
} from "./bufferRules";

const ch = (id: string, service: string, name: string, extra: Partial<BufferChannelLike> = {}): BufferChannelLike => ({
  id, service, name, displayName: null, isDisconnected: false, isQueuePaused: false, ...extra,
});
const channels = [ch("c1", "threads", "axis_threads"), ch("c2", "youtube", "AXIS Korean Car"), ch("c3", "tiktok", "axis.tt"), ch("c4", "tiktok", "axis.tt2")];

test("threadsLength считает байты UTF-8 и символы", () => {
  assert.deepEqual(threadsLength("abc"), { bytes: 3, chars: 3 });
  assert.deepEqual(threadsLength("Привет"), { bytes: 12, chars: 6 });
});

test("checkThreadsText: граница 500 байт", () => {
  assert.equal(checkThreadsText("a".repeat(500)).ok, true);
  const bad = checkThreadsText("a".repeat(501));
  assert.equal(bad.ok, false);
  assert.match(bad.message!, /501 байт/);
  assert.match(bad.message!, /threads_text/);
  assert.equal(checkThreadsText("я".repeat(250)).ok, true);
  assert.equal(checkThreadsText("я".repeat(251)).ok, false);
});

test("youtubeTitleFromCaption: первая непустая строка, до 100 знаков", () => {
  assert.equal(youtubeTitleFromCaption("\n  Заголовок  \nвторая строка"), "Заголовок");
  assert.equal(youtubeTitleFromCaption(""), "");
  assert.equal([...youtubeTitleFromCaption("x".repeat(150))].length, 100);
});

test("matchBufferChannels: id, имя, сервис", () => {
  assert.deepEqual(matchBufferChannels(["c1"], channels).channels.map((c) => c.id), ["c1"]);
  assert.deepEqual(matchBufferChannels(["axis korean car"], channels).channels.map((c) => c.id), ["c2"]);
  assert.deepEqual(matchBufferChannels(["threads", "youtube", "c1"], channels).channels.map((c) => c.id), ["c1", "c2"]);
});

test("matchBufferChannels: неоднозначность и отсутствие дают ошибку со списком", () => {
  const amb = matchBufferChannels(["tiktok"], channels);
  assert.equal(amb.channels.length, 0);
  assert.match(amb.errors[0], /c3/);
  assert.match(amb.errors[0], /c4/);
  const none = matchBufferChannels(["facebook"], channels);
  assert.match(none.errors[0], /не найден/);
  assert.match(none.errors[0], /axis_threads/);
});

test("buildMetadataLiteral: YouTube с enum без кавычек", () => {
  const lit = buildMetadataLiteral({ youtube: { title: 'Авто "К5"', privacy: "unlisted", madeForKids: false, categoryId: "22", isAiGenerated: true } });
  assert.equal(lit, 'metadata: { youtube: { title: "Авто \\"К5\\"" privacy: unlisted madeForKids: false categoryId: "22" isAiGenerated: true } }');
});

test("buildMetadataLiteral: TikTok, пусто и защита enum", () => {
  assert.equal(buildMetadataLiteral({ tiktok: { title: "t", isAiGenerated: true } }), 'metadata: { tiktok: { title: "t" isAiGenerated: true } }');
  assert.equal(buildMetadataLiteral(undefined), "");
  assert.equal(buildMetadataLiteral({ tiktok: {} }), "");
  assert.throws(() => buildMetadataLiteral({ youtube: { privacy: "public } injected" } }));
});

test("buildAssetsLiteral: thumbnailOffset только у видео", () => {
  assert.equal(buildAssetsLiteral([]), "");
  assert.equal(
    buildAssetsLiteral([{ url: "https://x/a.mp4", kind: "video", thumbnailOffsetMs: 4500 }, { url: "https://x/a.jpg", kind: "image", thumbnailOffsetMs: 1 }]),
    'assets: [{ video: { url: "https://x/a.mp4" metadata: { thumbnailOffset: 4500 } } }, { image: { url: "https://x/a.jpg" } }]'
  );
});

const video = [{ url: "https://x/a.mp4", kind: "video" as const }];

test("planBufferChannel: Threads берёт threads_text и проверяет длину", () => {
  const ok = planBufferChannel(channels[0], { caption: "я".repeat(300), threadsText: "Коротко", assets: video });
  assert.equal(ok.text, "Коротко");
  assert.deepEqual(ok.errors, []);
  const bad = planBufferChannel(channels[0], { caption: "я".repeat(300), assets: video });
  assert.equal(bad.errors.length, 1);
});

test("planBufferChannel: YouTube заголовок, предупреждение и метаданные только своего сервиса", () => {
  const yt = planBufferChannel(channels[1], { caption: "Первая строка\nвторая", assets: video, aiGenerated: true, coverTimeSec: 2 });
  assert.equal(yt.metadata?.youtube?.title, "Первая строка");
  assert.equal(yt.metadata?.youtube?.privacy, undefined);
  assert.equal(yt.metadata?.youtube?.isAiGenerated, true);
  assert.ok(yt.warnings.some((w) => w.includes("Первая строка")));
  assert.equal(yt.assets[0].thumbnailOffsetMs, undefined);
  const tt = planBufferChannel(channels[2], { caption: "x", assets: video, coverTimeSec: 4.5, tiktokTitle: "T" });
  assert.equal(tt.metadata?.youtube, undefined);
  assert.equal(tt.metadata?.tiktok?.title, "T");
  assert.equal(tt.assets[0].thumbnailOffsetMs, 4500);
});

test("planBufferChannel: YouTube/TikTok без видео, пауза, не https", () => {
  assert.match(planBufferChannel(channels[1], { caption: "x", assets: [] }).errors.join(), /видео/);
  assert.match(planBufferChannel(ch("p", "threads", "p", { isQueuePaused: true }), { caption: "x", assets: [] }).errors.join(), /приостановлена/);
  assert.match(planBufferChannel(channels[0], { caption: "x", assets: [{ url: "http://x/a.jpg", kind: "image" }] }).errors.join(), /HTTPS/);
});
