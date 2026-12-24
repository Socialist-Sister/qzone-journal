const assert = require("node:assert/strict");
const test = require("node:test");
const { createTaskPool, createKeyedQueue, mapWithConcurrency, remainingPageDelay } = require("../desktop/collector/scheduling.cjs");
const tick = () => new Promise((resolve) => setImmediate(resolve));
test("shared pool bounds mixed-entry work and keeps media order despite completion order", async () => {
  const pool = createTaskPool(3);
  let active = 0, peak = 0;
  const releases = [];
  const result = mapWithConcurrency([0, 1, 2], 3, (entry) => mapWithConcurrency([0, 1, 2], 3, (media) => pool(async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((resolve) => releases.push(resolve));
    active--; return `${entry}:${media}`;
  })));
  for (let i = 0; i < 3; i++) { await tick(); assert.equal(releases.length, 3); for (const resolve of releases.splice(0).reverse()) resolve(); }
  assert.deepEqual(await result, [["0:0", "0:1", "0:2"], ["1:0", "1:1", "1:2"], ["2:0", "2:1", "2:2"]]);
  assert.equal(peak, 3);
});
test("failure waits for in-flight work before recovery and stops taking new entries", async () => {
  let release, settled = false;
  const visited = [];
  const result = mapWithConcurrency([0, 1, 2, 3], 2, async (item) => {
    visited.push(item);
    if (!item) throw new Error("disk full");
    await new Promise((resolve) => { release = resolve; });
  });
  const check = assert.rejects(result, /disk full/).then(() => { settled = true; });
  await tick(); assert.equal(settled, false); release(); await check;
  assert.deepEqual(visited, [0, 1]);
});
test("same source IDs inspect only after the preceding commit", async () => {
  const serial = createKeyedQueue();
  let release, committed = false;
  const first = serial("same", async () => { await new Promise((resolve) => { release = resolve; }); committed = true; });
  const second = serial("same", () => assert.equal(committed, true));
  await tick(); release(); await Promise.all([first, second]);
});
test("processing time counts toward safe page spacing without removing its lower bound", () => {
  assert.equal(remainingPageDelay(1500, 100), 1400);
  assert.equal(remainingPageDelay(1500, 2000), 0);
  assert.equal(remainingPageDelay(1500, -100), 1500);
});
