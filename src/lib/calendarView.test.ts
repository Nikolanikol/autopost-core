import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarHref, captionSnippet, filterPosts, groupByTime, shortChannelName, validAccount } from "./calendarView";

test("captionSnippet обрезает и схлопывает пробелы", () => {
  assert.equal(captionSnippet("  Привет\n мир  "), "Привет мир");
  assert.equal(captionSnippet("а".repeat(40), 22).length, 22);
  assert.ok(captionSnippet("а".repeat(40), 22).endsWith("…"));
  assert.equal(captionSnippet(null), "");
});

test("shortChannelName", () => {
  assert.equal(shortChannelName({ username: "axiskoreancar" }), "@axiskoreancar");
  assert.equal(shortChannelName({ displayName: "Axis Korea", name: "x" }), "Axis Korea");
  assert.equal(shortChannelName({ name: "kmotors.shop" }), "kmotors.shop");
});

test("filterPosts: без фильтра все, с фильтром по любому из ключей", () => {
  const posts = [{ sourceKeys: ["a"] }, { sourceKeys: ["a", "b"] }, { sourceKeys: ["c"] }];
  assert.equal(filterPosts(posts, null).length, 3);
  assert.equal(filterPosts(posts, "b").length, 1);
  assert.equal(filterPosts(posts, "a").length, 2);
});

test("validAccount и calendarHref", () => {
  assert.equal(validAccount("x", ["a"]), null);
  assert.equal(validAccount("a", ["a"]), "a");
  assert.equal(calendarHref(null, null), "/calendar");
  assert.equal(calendarHref("2026-12", "a b"), "/calendar?m=2026-12&account=a+b");
  assert.equal(calendarHref(null, "a"), "/calendar?account=a");
});

test("groupByTime: группы по времени по порядку, внутри — исходный порядок", () => {
  const g = groupByTime([{ time: "17:00", id: "a" }, { time: "10:00", id: "b" }, { time: "17:00", id: "c" }]);
  assert.deepEqual(g.map(([t, xs]) => [t, xs.map((x) => x.id)]), [["10:00", ["b"]], ["17:00", ["a", "c"]]]);
});
