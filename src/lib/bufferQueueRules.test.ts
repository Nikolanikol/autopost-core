import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferRowKey, decideSend, isLimitError, pickPending, queueLimit } from "./bufferQueueRules";

test("queueLimit: env или 10 по умолчанию", () => {
  assert.equal(queueLimit(undefined), 10);
  assert.equal(queueLimit("abc"), 10);
  assert.equal(queueLimit("0"), 10);
  assert.equal(queueLimit("25"), 25);
});

test("bufferRowKey: ключ вызова + id канала", () => {
  assert.equal(bufferRowKey("k5", "ch1"), "k5:ch1");
  assert.equal(bufferRowKey(undefined, "ch1"), null);
  assert.equal(bufferRowKey("  ", "ch1"), null);
});

test("isLimitError", () => {
  assert.ok(isLimitError("You have reached the limit of scheduled posts"));
  assert.ok(isLimitError("Queue limit exceeded"));
  assert.ok(!isLimitError("Invalid video format"));
  assert.ok(!isLimitError(undefined));
});

test("decideSend: место есть и нет более ранних pending — отправить", () => {
  assert.equal(decideSend({ occupied: 3, limit: 10, earlierPending: 0 }), "send");
  assert.equal(decideSend({ occupied: null, limit: 10, earlierPending: 0 }), "send");
});

test("decideSend: очередь полна или есть более ранние pending — отложить", () => {
  assert.equal(decideSend({ occupied: 10, limit: 10, earlierPending: 0 }), "pending");
  assert.equal(decideSend({ occupied: 2, limit: 10, earlierPending: 1 }), "pending");
});

const now = new Date("2026-12-06T00:00:00Z");
const at = (min: number) => new Date(now.getTime() + min * 60_000);
const row = (id: string, channel_id: string, min: number) => ({ id, channel_id, due_at: at(min) });

test("pickPending: самые ранние по каналу, не больше свободных мест", () => {
  const rows = [row("c", "A", 300), row("a", "A", 60), row("b", "A", 120), row("x", "B", 90)];
  const r = pickPending(rows, { A: 2, B: 0 }, now);
  assert.deepEqual(r.send.map((x) => x.id), ["a", "b"]);
  assert.equal(r.expired.length, 0);
});

test("pickPending: просроченные — в ошибку, близкие (<10 мин) ждут", () => {
  const rows = [row("old", "A", -5), row("soon", "A", 5), row("ok", "A", 30)];
  const r = pickPending(rows, { A: 5 }, now);
  assert.deepEqual(r.expired.map((x) => x.id), ["old"]);
  assert.deepEqual(r.send.map((x) => x.id), ["ok"]);
});

test("pickPending: канал без данных о местах ничего не отправляет", () => {
  assert.deepEqual(pickPending([row("a", "A", 60)], {}, now).send, []);
});
