import assert from "node:assert/strict";
import { test } from "node:test";
import { nextQueueCheck, parseRateLimit, readBlockedBy, retryAfterMs, waitText, windowLabel } from "./bufferLimits";

// Заголовки настоящего ответа Buffer 429 от 03.12.2026.
const RATELIMIT = `"15m"; r=140; t=187, "24h"; r=0; t=23202`;
const POLICY = `"15m"; q=150; w=900; pk=:ZWQ1NDgyMmRhOThm:, "24h"; q=600; w=86400; pk=:ZWQ1NDgyMmRhOThm:`;
const MIN = 60_000;

test("parseRateLimit: окна, остаток, квота и время сброса", () => {
  const w = parseRateLimit(RATELIMIT, POLICY, 1_000);
  assert.deepEqual(w, [
    { name: "15m", seconds: 900, quota: 150, remaining: 140, resetAt: 1_000 + 187_000 },
    { name: "24h", seconds: 86400, quota: 600, remaining: 0, resetAt: 1_000 + 23_202_000 },
  ]);
  assert.deepEqual(parseRateLimit(null, null, 0), []);
  assert.deepEqual(parseRateLimit(`"15m"; r=5; t=60`, null, 0), [{ name: "15m", seconds: null, quota: null, remaining: 5, resetAt: 60_000 }]);
  assert.deepEqual(parseRateLimit(`мусор`, POLICY, 0), []);
});

test("readBlockedBy: чтение откладываем, когда остался только резерв на публикации", () => {
  const now = 1_000;
  const w = parseRateLimit(RATELIMIT, POLICY, now);
  assert.equal(readBlockedBy(w, now)?.name, "24h");
  assert.equal(readBlockedBy(w, now + 23_202_000), null, "после сброса окна читать можно");
  assert.equal(readBlockedBy(parseRateLimit(`"15m"; r=11; t=60, "24h"; r=61; t=600`, POLICY, now), now), null);
  assert.equal(readBlockedBy(parseRateLimit(`"15m"; r=10; t=60, "24h"; r=500; t=600`, POLICY, now), now)?.name, "15m");
});

test("windowLabel и waitText", () => {
  assert.equal(windowLabel({ name: "24h", seconds: 86400 }), "суточный");
  assert.equal(windowLabel("15m"), "15-минутный");
  assert.equal(windowLabel({ name: "x", seconds: 2592000 }), "30-дневный");
  assert.equal(waitText(23_202_000), "6 ч 27 мин");
  assert.equal(waitText(3 * MIN), "3 мин");
  assert.equal(waitText(120 * MIN), "2 ч");
  assert.equal(waitText(0), "меньше минуты");
});

test("retryAfterMs: секунды и HTTP-дата", () => {
  assert.equal(retryAfterMs("753", 0), 753_000);
  assert.equal(retryAfterMs(new Date(10_000).toUTCString(), 4_000), 6_000);
  assert.equal(retryAfterMs("", 0), null);
  assert.equal(retryAfterMs("когда-нибудь", 0), null);
});

test("nextQueueCheck: спрашиваем Buffer, когда выйдет ближайший пост, но 5 мин…1 ч", () => {
  const now = 1_000 * MIN;
  assert.equal(nextQueueCheck([now + 120 * MIN, now + 40 * MIN], now), now + 43 * MIN, "ближайший пост + 3 мин");
  assert.equal(nextQueueCheck([now + MIN], now), now + 5 * MIN, "не чаще раза в 5 минут");
  assert.equal(nextQueueCheck([now + 600 * MIN], now), now + 60 * MIN, "не реже раза в час");
  assert.equal(nextQueueCheck([], now), now + 60 * MIN, "очередь пуста — проверка раз в час");
  assert.equal(nextQueueCheck([now - 5 * MIN], now), now + 5 * MIN, "только что должен был выйти — проверить скоро");
  assert.equal(nextQueueCheck([now - 20 * MIN], now), now + 30 * MIN, "давно должен был выйти — раз в 30 минут");
});
