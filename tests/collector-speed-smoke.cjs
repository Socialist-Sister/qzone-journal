const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { app, utilityProcess } = require("electron");
const { ArchiveStore } = require("../desktop/archive/store.cjs");
async function runScenario(scenario, baseline = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-speed-"));
  const child = utilityProcess.fork(path.join(__dirname, "fixtures", "speed-worker.cjs"), [], {
    stdio: "ignore", env: { ...process.env, QZONE_SPEED_SCENARIO: scenario, QZONE_SPEED_BASELINE: baseline ? "1" : "0" },
  });
  const start = performance.now();
  let metrics = {}, terminal;
  try {
    terminal = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("speed smoke timed out")), 180000);
      child.on("error", reject);
      child.on("message", (message) => {
        if (message.type === "test-metrics") {
          metrics = message;
          if (scenario === "cancel" && metrics.active === 3 && metrics.requests >= 6) child.postMessage({ type: "cancel", jobId: "speed" });
        }
        if (["complete", "error", "cancelled"].includes(message.type)) { clearTimeout(timer); resolve(message); }
      });
      child.postMessage({ type: "start", job: { jobId: "speed", ownerUin: "12345678", archiveRoot: root,
        options: { items: scenario === "likes" ? ["posts", "likes"] : ["posts"], includeComments: true, includeLikes: scenario === "likes", includeMedia: true } } });
    });
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(terminal.type, scenario === "cancel" ? "cancelled" : "complete", terminal.message);
    assert.equal(metrics.active || 0, 0, "all downloads settle before terminal state");
    if (scenario === "cancel") {
      assert.ok(terminal.counts.entries >= 3, "completed entries survive cancellation");
      const checkpoint = JSON.parse(await fs.readFile(path.join(root, "state", "checkpoint.json"), "utf8"));
      assert.equal(checkpoint.phase, "cancelled");
      assert.equal(checkpoint.cursors.posts, "", "unfinished page is replayed on resume");
      const mediaFiles = await fs.readdir(path.join(root, "media", "files"));
      assert.ok(mediaFiles.every((name) => !name.endsWith(".tmp")));
    }
    if (scenario === "stalled") {
      assert.equal(terminal.partialReason, "timeline");
      assert.equal(terminal.counts.entries, 2);
      const checkpoint = await new ArchiveStore(root).readCheckpoint();
      assert.equal(checkpoint.phase, "partial");
      assert.equal(checkpoint.cursors.posts, "repeat");
    }
    if (scenario === "media") {
      assert.equal(metrics.peak, baseline ? 1 : 3);
      assert.equal(metrics.requests, 12);
      assert.equal(terminal.counts.entries, 12);
      assert.equal(terminal.counts.media, 12);
      const entries = await new ArchiveStore(root).readEntries();
      assert.ok(entries.every((entry) => entry.media[0].localPath));
    }
    if (scenario === "text" || scenario === "likes") {
      assert.equal(terminal.counts.entries, 3000);
      assert.equal(metrics.likeRequests || 0, scenario === "likes" ? 3000 : 0);
    }
    const timing = JSON.parse(await fs.readFile(path.join(root, "diagnostics", "collection-performance.json"), "utf8"));
    assert.ok(timing.totalMs >= 0);
    assert.equal(timing.mediaConcurrency, 3);
    console.log(JSON.stringify({ scenario, baseline, elapsedMs, ...metrics, stages: timing }));
  } finally {
    child.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}
app.whenReady().then(async () => {
  if (process.env.QZONE_SPEED_FULL !== "only") {
    await runScenario("media", true);
    await runScenario("media");
    await runScenario("cancel");
    await runScenario("stalled");
  }
  if (["1", "only"].includes(process.env.QZONE_SPEED_FULL)) { await runScenario("text"); await runScenario("likes"); }
}).then(() => app.quit()).catch((error) => { console.error(error); app.exit(1); });
