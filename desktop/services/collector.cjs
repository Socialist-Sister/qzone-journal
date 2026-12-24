const { utilityProcess } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { assertMinimumFreeSpace } = require("../storage-safety.cjs");
const { sanitizeCollectionOptions } = require("../archive/schema.cjs");
const { ArchiveStore } = require("../archive/store.cjs");
const { clearQzoneCookies, getQzoneRequestContext, getQzoneSession, updateQzoneAccountProfile } = require("../qzone-session.cjs");
const { publicCollectorEvent } = require("../contracts/collector-events.cjs");
const { assertArchiveRoot, defaultArchiveRoot, rememberLatestArchive, readOwnedManifest, readArchiveIdentity } = require("./archives.cjs");

const collectorJobs = new Map();
let collectorStarting = false;
async function startCollectorJob(sender, input) {
  if (collectorStarting || collectorJobs.size) throw new Error("已有采集任务正在运行");
  collectorStarting = true;
  try { return await launchCollectorJob(sender, input); }
  catch (error) {
    await clearQzoneCookies().catch(() => undefined);
    throw error;
  } finally { collectorStarting = false; }
}

async function launchCollectorJob(sender, input) {
  const sessionStatus = await getQzoneRequestContext();
  const options = sanitizeCollectionOptions(input);
  const jobId = randomUUID();
  const archiveRoot = await defaultArchiveRoot(sessionStatus.uin);
  await fs.mkdir(archiveRoot, { recursive: true });
  await assertArchiveRoot(archiveRoot);
  await readOwnedManifest(archiveRoot, sessionStatus.uin);
  await assertMinimumFreeSpace(archiveRoot);
  const child = utilityProcess.fork(path.join(__dirname, "..", "collector", "worker.cjs"), [], {
    session: getQzoneSession(sessionStatus.accountId),
    stdio: "ignore",
    serviceName: "QZone Archive Collector",
  });
  const state = trackCollectorJob({ jobId, child, sender, archiveRoot, sessionStatus });
  try {
    child.postMessage({
      type: "start",
      job: { jobId, ownerUin: sessionStatus.uin, gTk: sessionStatus.gTk, archiveRoot, options },
    });
  } catch (error) {
    state.terminal = true;
    collectorJobs.delete(jobId);
    child.kill();
    throw error;
  }
  return {
    jobId,
    archivePath: archiveRoot,
    uin: sessionStatus.uin,
    nickname: sessionStatus.nickname,
    avatarUrl: sessionStatus.avatarUrl,
    accountLabel: sessionStatus.accountLabel,
  };
}

function trackCollectorJob({ jobId, child, sender, archiveRoot, sessionStatus }) {
  const state = { child, terminal: false };
  collectorJobs.set(jobId, state);
  const notify = (event) => {
    if (!sender.isDestroyed()) sender.send("desktop:qzone:collector-event", event);
  };
  const failure = (phase, message) => ({ type: "error", jobId, progress: 0, phase, message });

  // A final message can race both error and exit. Claim it synchronously and
  // keep the account locked until registration and session cleanup finish.
  async function finish(event) {
    if (state.terminal) return;
    state.terminal = true;
    try {
      if (event.phase !== "process_exit") child.kill();
      const manifest = await readOwnedManifest(archiveRoot, sessionStatus.uin);
      if (event.type !== "complete") {
        event.counts = { entries: 0 };
        if (manifest) {
          const store = new ArchiveStore(archiveRoot);
          await store.recoverInterruptedParserMigration();
          event.counts = await store.summarize();
        }
      }
      if (event.type === "complete" || event.counts.entries > 0) {
        if (!manifest) throw new Error("档案清单不存在");
        const identity = await readArchiveIdentity(archiveRoot, sessionStatus.nickname ? [] : undefined, manifest);
        event.archivePath = archiveRoot;
        const profile = await updateQzoneAccountProfile(sessionStatus.accountId, {
          uin: sessionStatus.uin,
          nickname: sessionStatus.nickname || identity.nickname,
        });
        await rememberLatestArchive(archiveRoot, profile, sessionStatus.accountId);
      }
    } catch {
      event = failure("archive_index", "无法登记本地档案，请检查备份目录和档案完整性");
    } finally {
      await clearQzoneCookies(sessionStatus.accountId).catch(() => undefined);
      collectorJobs.delete(jobId);
    }
    notify(event);
  }

  child.on("message", (message) => {
    if (state.terminal || message?.jobId !== jobId) return;
    const event = publicCollectorEvent(message);
    if (event.type === "progress") notify(event);
    else void finish(event);
  });
  child.on("error", () => void finish(failure("process_error", "独立采集进程发生错误")));
  child.on("exit", (code) => void finish(failure("process_exit", "采集进程意外退出（代码 " + code + "）")));
  return state;
}

function isCollecting() {
  return collectorStarting || collectorJobs.size > 0;
}

function cancelCollection(jobId) {
  const job = collectorJobs.get(String(jobId || ""));
  if (!job || job.terminal) return { cancelled: false };
  job.child.postMessage({ type: "cancel", jobId: String(jobId) });
  return { cancelled: true };
}

function stopCollectors() {
  for (const job of collectorJobs.values()) {
    if (job.terminal) continue;
    job.terminal = true;
    job.child.kill();
  }
  collectorJobs.clear();
}

module.exports = { startCollectorJob, trackCollectorJob, isCollecting, cancelCollection, stopCollectors };
