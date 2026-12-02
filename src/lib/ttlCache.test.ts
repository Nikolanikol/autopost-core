import assert from "node:assert/strict";
import { test } from "node:test";
import { TtlCache } from "./ttlCache";

test("кэш отдаёт значение до истечения TTL и перезапрашивает после", async () => {
  let t = 0;
  let calls = 0;
  const c = new TtlCache<number>(60_000, () => t);
  const load = async () => ++calls;
  assert.equal(await c.get("ws:a", load), 1);
  t = 59_000;
  assert.equal(await c.get("ws:a", load), 1);
  t = 61_000;
  assert.equal(await c.get("ws:a", load), 2);
});

test("invalidate сбрасывает ключи по префиксу и не трогает чужие", async () => {
  let calls = 0;
  const c = new TtlCache<number>(60_000);
  const load = async () => ++calls;
  await c.get("w1:x", load);
  await c.get("w2:x", load);
  c.invalidate("w1:");
  assert.equal(await c.get("w1:x", load), 3);
  assert.equal(await c.get("w2:x", load), 2);
});

test("ошибка не кэшируется", async () => {
  const c = new TtlCache<number>(60_000);
  await assert.rejects(c.get("k", async () => { throw new Error("x"); }));
  assert.equal(await c.get("k", async () => 5), 5);
});
