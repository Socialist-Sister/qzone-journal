const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ArchiveStore, atomicWriteJson, readJson } = require("../desktop/archive/store.cjs");
const { ARCHIVE_SCHEMA_VERSION, sanitizeCollectionOptions } = require("../desktop/archive/schema.cjs");

test("collection options are allow-listed and deduplicated", () => {
  assert.deepEqual(sanitizeCollectionOptions({ items: ["posts", "comments", "posts", "unknown"] }), {
    items: ["posts", "comments"],
    includeComments: true,
    includeLikes: false,
    includeMedia: true,
  });
  assert.throws(() => sanitizeCollectionOptions({ items: ["unknown"] }), /至少选择一项/);
});

test("archive store creates a versioned resumable archive and preserves media index", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-archive-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  const options = sanitizeCollectionOptions({ items: ["posts", "albums", "comments", "likes"] });

  await store.initialize({ ownerUin: "12345678", jobId: "job-1", options });
  const { filePath } = await store.writeEntry({
    sourceId: "post-1",
    type: "post",
    createdAt: "2025-05-03T08:00:00.000Z",
    text: "一条没有标题的说说",
    media: [{ sourceUrl: "https://example.invalid/photo.jpg" }],
  });
  await store.writeCheckpoint({ jobId: "job-1", phase: "posts", cursors: { posts: "cursor-1" } });
  await atomicWriteJson(path.join(rootPath, "media", "index.json"), {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    items: { photo1: { relativePath: "media/files/photo1.jpg" } },
  });
  await store.complete({ jobId: "job-1", status: "ready_for_collection", counts: { entries: 1, media: 1, comments: 0, likes: 0 } });

  const manifest = await readJson(path.join(rootPath, "manifest.json"));
  const entry = await readJson(filePath);
  assert.equal(manifest.schemaVersion, ARCHIVE_SCHEMA_VERSION);
  assert.equal(manifest.source.ownerUin, "12345678");
  assert.equal(manifest.collection.status, "ready_for_collection");
  assert.ok(Number.isFinite(Date.parse(manifest.collection.lastCompletedAt)));
  assert.equal(entry.title, null);
  assert.equal(entry.text, "一条没有标题的说说");

  await store.initialize({ ownerUin: "12345678", jobId: "job-2", options });
  const mediaIndex = await readJson(path.join(rootPath, "media", "index.json"));
  assert.equal(mediaIndex.items.photo1.relativePath, "media/files/photo1.jpg");
});

test("archive store classifies incremental changes, preserves revisions, and records a high-water mark", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-incremental-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  const options = sanitizeCollectionOptions({ items: ["posts", "comments", "likes"] });
  await store.initialize({ ownerUin: "12345678", jobId: "initial-job", options });
  const original = {
    sourceId: "post-1",
    type: "post",
    createdAt: "2026-08-29T01:00:00.000Z",
    text: "第一版正文",
    media: [],
    comments: [{ name: "小周", text: "第一条评论" }],
    likes: [{ name: "小周" }],
  };

  const added = await store.inspectEntry(original, options);
  assert.equal(added.change, "added");
  await store.writeEntry(added.entry);
  const skipped = await store.inspectEntry(original, options);
  assert.equal(skipped.change, "skipped");
  const preserved = await store.inspectEntry({ ...original, comments: [], likes: [] }, {
    includeComments: false,
    includeLikes: false,
    includeMedia: true,
  });
  assert.equal(preserved.change, "skipped");

  const updated = await store.inspectEntry({ ...original, text: "第二版正文" }, options);
  assert.equal(updated.change, "updated");
  await store.writeEntry(updated.entry);
  const revisionRoot = path.join(rootPath, "diagnostics", "revisions");
  const revisionDirectories = await fs.readdir(revisionRoot);
  assert.equal(revisionDirectories.length, 1);
  assert.equal((await fs.readdir(path.join(revisionRoot, revisionDirectories[0]))).length, 1);

  const counts = await store.summarize();
  await store.complete({
    jobId: "incremental-job",
    status: "complete",
    counts,
    changes: { added: 1, updated: 1, skipped: 1 },
    fullScanCompleted: false,
  });
  const manifest = await readJson(path.join(rootPath, "manifest.json"));
  assert.equal(manifest.collection.lastRun.mode, "incremental");
  assert.deepEqual(manifest.collection.lastRun.changes, { added: 1, updated: 1, skipped: 1 });
  assert.equal(manifest.collection.highWater.posts.latestCreatedAt, original.createdAt);
  assert.deepEqual(manifest.collection.highWater.posts.recentSourceIds, ["post-1"]);
  assert.equal(manifest.collection.deletionPolicy, "retain_unseen");
});

test("entry index separates official interaction totals, paginates records, and batches media index writes", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-index-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  const options = sanitizeCollectionOptions({ items: ["posts", "comments", "likes"] });
  await store.initialize({ ownerUin: "12345678", jobId: "index-job", options });
  await store.writeEntry({
    sourceId: "post-new",
    type: "post",
    createdAt: "2026-08-30T00:00:00.000Z",
    text: "可以搜索的最新说说",
    media: [],
    comments: [{ authorUin: "90001", name: "旧字段作者", text: "可见评论" }],
    likes: [{ uin: "90002", name: "可见点赞者" }],
    metrics: { commentCount: 6, likeCount: 9 },
    sourceMeta: { adapter: "test", parserVersion: 7, originalAuthorUin: "90003" },
  });
  await store.writeEntry({
    sourceId: "post-old",
    type: "post",
    createdAt: "2025-08-30T00:00:00.000Z",
    text: "较早说说",
    media: [],
    comments: [],
    likes: [],
    metrics: { commentCount: 1, likeCount: 2 },
  });
  await store.writeEntry({
    sourceId: "journal-1",
    type: "journal",
    createdAt: "2024-08-30T00:00:00.000Z",
    title: "旧日志",
    text: "日志正文",
    media: [],
  });

  const summary = await store.summarize();
  assert.deepEqual(summary, {
    entries: 3,
    media: 0,
    mediaBytes: 0,
    comments: 7,
    likes: 11,
    visibleComments: 1,
    visibleLikes: 1,
  });
  const firstPage = await store.readEntriesPage({ limit: 2, type: "post" });
  assert.deepEqual(firstPage.entries.map((entry) => entry.sourceId), ["post-new", "post-old"]);
  assert.equal(firstPage.page.total, 2);
  assert.equal(firstPage.page.hasMore, false);
  assert.equal(firstPage.entries[0].comments[0].authorName, "旧字段作者");
  assert.equal("name" in firstPage.entries[0].comments[0], false);
  assert.equal("authorUin" in firstPage.entries[0].comments[0], false);
  assert.equal("uin" in firstPage.entries[0].likes[0], false);
  assert.equal("originalAuthorUin" in firstPage.entries[0].sourceMeta, false);
  const searchPage = await store.readEntriesPage({ query: "最新", limit: 1 });
  assert.deepEqual(searchPage.entries.map((entry) => entry.sourceId), ["post-new"]);
  assert.deepEqual(searchPage.range, { firstYear: 2024, lastYear: 2026 });

  await store.writeMedia({
    sourceUrl: "https://example.invalid/batched.png",
    finalUrl: "https://example.invalid/batched.png",
    contentType: "image/png",
    bytes: Buffer.from([1, 2, 3]),
  });
  assert.equal(await readJson(path.join(rootPath, "media", "index.json"), null), null);
  await store.flushIndexes();
  const mediaIndex = await readJson(path.join(rootPath, "media", "index.json"));
  assert.equal(Object.keys(mediaIndex.items).length, 1);
});

test("an interrupted batch rebuilds the entry index before serving pages", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-index-recovery-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  await store.initialize({
    ownerUin: "12345678",
    jobId: "index-recovery-job",
    options: sanitizeCollectionOptions({ items: ["posts"] }),
  });
  await store.writeEntry({
    sourceId: "post-recovery",
    type: "post",
    createdAt: "2026-08-30T00:00:00.000Z",
    text: "写入前",
    media: [],
    comments: [],
    likes: [],
    metrics: { commentCount: 1, likeCount: 2 },
  });
  await store.flushIndexes();

  const entriesDirectory = path.join(rootPath, "records", "entries");
  const [fileName] = (await fs.readdir(entriesDirectory)).filter((name) => name.endsWith(".json"));
  const filePath = path.join(entriesDirectory, fileName);
  const changedEntry = await readJson(filePath);
  changedEntry.text = "中断后可搜索";
  changedEntry.metrics.commentCount = 8;
  await fs.writeFile(path.join(rootPath, "state", "entry-index.dirty.json"), "{}\n", "utf8");
  await fs.writeFile(filePath, `${JSON.stringify(changedEntry, null, 2)}\n`, "utf8");

  const recovered = await new ArchiveStore(rootPath).readEntriesPage({ query: "中断后可搜索" });
  assert.deepEqual(recovered.entries.map((entry) => entry.sourceId), ["post-recovery"]);
  assert.equal(recovered.stats.comments, 8);
  await assert.rejects(fs.access(path.join(rootPath, "state", "entry-index.dirty.json")), { code: "ENOENT" });
});

test("archive integrity repair quarantines malformed records and marks missing media for redownload", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-integrity-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  const options = sanitizeCollectionOptions({ items: ["posts"] });
  await store.initialize({ ownerUin: "12345678", jobId: "integrity-job", options });
  await store.writeEntry({
    sourceId: "post-with-missing-media",
    type: "post",
    createdAt: "2026-08-29T01:00:00.000Z",
    text: "媒体文件稍后恢复",
    media: [{ sourceUrl: "https://example.invalid/photo.jpg", localPath: "media/files/missing.jpg", size: 100 }],
  });
  const entriesDirectory = path.join(rootPath, "records", "entries");
  await fs.writeFile(path.join(entriesDirectory, "broken.json"), "{broken", "utf8");

  const before = await store.checkIntegrity();
  assert.equal(before.corruptEntries.length, 1);
  assert.equal(before.missingMedia.length, 1);
  assert.equal(before.needsRepair, true);
  const repaired = await store.repairIntegrity();
  assert.equal(repaired.quarantinedEntries, 1);
  assert.equal(repaired.repairedEntries, 1);
  const entries = await store.readEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].media[0].localPath, null);
  const nextInspection = await store.inspectEntry({
    sourceId: "post-with-missing-media",
    type: "post",
    createdAt: "2026-08-29T01:00:00.000Z",
    text: "媒体文件稍后恢复",
    media: [{ sourceUrl: "https://example.invalid/photo.jpg" }],
  }, options);
  assert.equal(nextInspection.change, "updated");
  assert.equal((await store.checkIntegrity()).needsRepair, false);
});

test("parser migration keeps legacy entries visible until collection starts and restores them on failure", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-migration-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const store = new ArchiveStore(rootPath);
  const options = sanitizeCollectionOptions({ items: ["posts"] });
  await store.initialize({ ownerUin: "12345678", jobId: "legacy-job", options });
  await store.writeEntry({ sourceId: "legacy-post", type: "post", createdAt: "2026-08-28T00:00:00.000Z", text: "\\t旧解析正文" });
  await store.writeCheckpoint({ jobId: "legacy-job", phase: "failed", cursors: { posts: "offset=10" }, counts: { entries: 1 } });
  const manifestPath = path.join(rootPath, "manifest.json");
  const manifest = await readJson(manifestPath);
  delete manifest.collection.parserVersion;
  await atomicWriteJson(manifestPath, manifest);

  const initialization = await store.initialize({ ownerUin: "12345678", jobId: "new-job", options });
  assert.equal(initialization.migrationRequired, true);
  assert.equal((await store.readEntries()).length, 1);

  const transaction = await store.beginParserMigration({ jobId: "new-job" });
  assert.equal((await store.readEntries()).length, 0);
  await store.writeEntry({ sourceId: "legacy-post", type: "post", createdAt: "2026-08-28T00:00:00.000Z", text: "新解析正文" });
  const corrupt = { ...transaction, quarantineRelativePath: "../unexpected" };
  await assert.rejects(() => store.rollbackParserMigration(corrupt), /迁移记录无效/);
  await assert.rejects(() => store.mergeParserMigrationPrevious(corrupt), /迁移记录无效/);
  assert.equal((await store.readEntries())[0].text, "新解析正文");
  const restored = await store.rollbackParserMigration(transaction);
  const entries = await store.readEntries();
  const restoredManifest = await readJson(manifestPath);
  const state = await readJson(path.join(rootPath, "state", "parser-migration-transaction.json"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "\\t旧解析正文");
  assert.equal(restored.counts.entries, 1);
  assert.equal(restoredManifest.collection.counts.entries, 1);
  assert.deepEqual(restored.cursors, {});
  assert.equal(state.phase, "rolled_back");
  assert.equal((await fs.readdir(path.join(rootPath, ...transaction.quarantineRelativePath.split("/"), "failed-new"))).length, 1);
});

test("interrupted parser migration is rolled back automatically on the next initialization", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-migration-recovery-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const options = sanitizeCollectionOptions({ items: ["posts"] });
  const store = new ArchiveStore(rootPath);
  await store.initialize({ ownerUin: "12345678", jobId: "legacy-job", options });
  await store.writeEntry({ sourceId: "legacy-post", type: "post", createdAt: "2026-08-28T00:00:00.000Z", text: "旧档案仍可恢复" });
  const manifestPath = path.join(rootPath, "manifest.json");
  const manifest = await readJson(manifestPath);
  manifest.collection.parserVersion = 1;
  await atomicWriteJson(manifestPath, manifest);
  await store.initialize({ ownerUin: "12345678", jobId: "migration-job", options });
  await store.beginParserMigration({ jobId: "migration-job" });
  await store.writeEntry({ sourceId: "new-post", type: "post", createdAt: "2026-08-29T00:00:00.000Z", text: "未完成的新档案" });

  const restartedStore = new ArchiveStore(rootPath);
  const initialization = await restartedStore.initialize({ ownerUin: "12345678", jobId: "restarted-job", options });
  const entries = await restartedStore.readEntries();
  const state = await readJson(path.join(rootPath, "state", "parser-migration-transaction.json"));
  assert.equal(initialization.migrationRequired, true);
  assert.deepEqual(entries.map((entry) => entry.text), ["旧档案仍可恢复"]);
  assert.equal(state.phase, "rolled_back");
});

test("successful parser migration keeps the old records in diagnostics and commits the new parser version", async (context) => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-journal-migration-commit-"));
  context.after(() => fs.rm(rootPath, { recursive: true, force: true }));
  const options = sanitizeCollectionOptions({ items: ["posts"] });
  const store = new ArchiveStore(rootPath);
  await store.initialize({ ownerUin: "12345678", jobId: "legacy-job", options });
  await store.writeEntry({ sourceId: "legacy-post", type: "post", createdAt: "2026-08-28T00:00:00.000Z", text: "旧解析正文" });
  await store.writeEntry({ sourceId: "legacy-unseen", type: "post", createdAt: "2026-08-27T00:00:00.000Z", text: "本轮未返回但必须保留" });
  const manifestPath = path.join(rootPath, "manifest.json");
  const manifest = await readJson(manifestPath);
  manifest.collection.parserVersion = 1;
  await atomicWriteJson(manifestPath, manifest);
  await store.initialize({ ownerUin: "12345678", jobId: "migration-job", options });
  const transaction = await store.beginParserMigration({ jobId: "migration-job" });
  await store.writeEntry({ sourceId: "legacy-post", type: "post", createdAt: "2026-08-28T00:00:00.000Z", text: "新解析正文" });
  const counts = await store.mergeParserMigrationPrevious(transaction);
  await store.complete({ jobId: "migration-job", status: "complete", counts });
  await store.commitParserMigration(transaction);

  const committedManifest = await readJson(manifestPath);
  const entries = await store.readEntries();
  const previousDirectory = path.join(rootPath, ...transaction.quarantineRelativePath.split("/"), "previous");
  assert.equal(committedManifest.collection.parserVersion, 10);
  assert.deepEqual(entries.map((entry) => entry.text).sort(), ["新解析正文", "本轮未返回但必须保留"].sort());
  assert.equal((await fs.readdir(previousDirectory)).length, 2);
});


test("download metadata does not create false revisions and missing video covers are retried", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-video-incremental-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root);
  await store.initialize({ ownerUin: "12345678" });
  const source = { sourceId: "video-stable", createdAt: "2026-09-05T00:00:00.000Z", type: "post", text: "", media: [{ kind: "video", sourceUrl: "https://photovideo.photo.qq.com/a.mp4", posterSourceUrl: "https://qpic.cn/a.jpg" }] };
  const original = await store.writeMedia({ sourceUrl: source.media[0].sourceUrl, contentType: "video/mp4", bytes: Buffer.from("video") });
  const poster = await store.writeMedia({ sourceUrl: source.media[0].posterSourceUrl, contentType: "image/jpeg", bytes: Buffer.from("poster") });
  await store.writeEntry({ ...source, media: [{ ...source.media[0], localPath: original.relativePath, contentType: "video/mp4", size: 5, posterLocalPath: poster.relativePath, posterContentType: "image/jpeg", posterSize: 6 }] });
  assert.equal((await store.inspectEntry(source, { includeMedia: true })).change, "skipped");
  assert.equal((await store.inspectEntry({ ...source, links: [{ url: "https://b23.tv/changed", label: "新链接" }] }, { includeMedia: true })).change, "updated");
  await fs.unlink(path.join(root, poster.relativePath));
  assert.equal((await store.inspectEntry(source, { includeMedia: true })).change, "updated");
  assert.equal((await store.inspectEntry(source, { includeMedia: false })).change, "skipped");
  const report = await store.repairIntegrity();
  assert.ok(report);
  const repaired = (await store.readEntries())[0];
  assert.equal(repaired.media[0].posterLocalPath, null);
  assert.equal(await store.hasPendingMedia(), true);
  assert.equal((await store.inspectEntry(source, { includeMedia: true })).change, "updated");
});

test("streamed media commits complete bytes atomically and cleans failed temporary files", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-video-stream-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root);
  await store.initialize({ ownerUin: "12345678" });
  const metadata = { sourceUrl: "https://photovideo.photo.qq.com/stream.mp4", contentType: "video/mp4" };
  const stored = await store.writeMediaStream(metadata, async (write) => {
    await write(Buffer.from("first"));
    assert.equal(await store.getStoredMedia(metadata.sourceUrl), null);
    await write(Buffer.from("second"));
  });
  assert.equal(stored.size, 11);
  assert.equal(await fs.readFile(path.join(root, stored.relativePath), "utf8"), "firstsecond");
  await assert.rejects(() => store.writeMediaStream(metadata, async (write) => {
    await write(Buffer.from("incomplete"));
    throw new Error("cancelled");
  }), /cancelled/);
  assert.equal(await fs.readFile(path.join(root, stored.relativePath), "utf8"), "firstsecond");
  assert.deepEqual((await fs.readdir(path.join(root, "media/files"))).filter((name) => name.endsWith(".tmp")), []);
  assert.equal((await store.getStoredMedia(metadata.sourceUrl)).size, 11);
  await fs.truncate(path.join(root, stored.relativePath), 1);
  assert.equal(await store.getStoredMedia(metadata.sourceUrl), null);
});

test("media cache rejects a tampered path outside its archive", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-cache-path-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(path.join(root, "archive"));
  await store.initialize({ ownerUin: "12345678" });
  await fs.writeFile(path.join(root, "private.txt"), "private");
  const sourceUrl = "https://qpic.cn/cache.jpg";
  const stored = await store.writeMedia({ sourceUrl, contentType: "image/jpeg", bytes: Buffer.from("image") });
  stored.relativePath = "../private.txt";
  assert.equal(await store.getStoredMedia(sourceUrl), null);
});


test("tampered index record paths are rebuilt from archive-local entries", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-index-path-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(path.join(root, "archive"));
  await store.initialize({ ownerUin: "12345678" });
  await store.writeEntry({ sourceId: "safe", type: "post", text: "合法档案" });
  await store.flushIndexes();
  await fs.writeFile(path.join(root, "private.json"), JSON.stringify({ sourceId: "private", text: "不得读取" }));
  const index = await readJson(store.entryIndexPath());
  Object.values(index.items)[0].fileName = "../../private.json";
  await atomicWriteJson(store.entryIndexPath(), index);
  const page = await new ArchiveStore(store.rootPath).readEntriesPage();
  assert.deepEqual(page.entries.map(entry => entry.sourceId), ["safe"]);
});

test("old, damaged and incomplete indexes rebuild locally and include comment matches beyond the index prefix", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-reindex-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root);
  await store.initialize({ ownerUin: "12345678" });
  await store.writeEntry({ sourceId: "long", text: "文".repeat(25000), comments: [{ authorName: "小夏", text: "独特尾部" }] });
  await store.writeEntry({ sourceId: "short", createdAt: "2025-03-02", comments: [{ authorName: "小夏", text: "含有 @{uin:987654321,nick:小满,who:1}" }] });
  await store.flushIndexes();
  const index = await readJson(store.entryIndexPath());
  for (const damaged of ["{", JSON.stringify({ ...index, version: 2 }), JSON.stringify({ ...index, totals: {} })]) {
    await fs.writeFile(store.entryIndexPath(), damaged);
    const reader = new ArchiveStore(root);
    const page = await reader.readEntriesPage({ query: "小夏", limit: 1 });
    assert.equal(page.page.total, 2);
    assert.equal(page.range.firstYear, 2025);
    assert.equal((await reader.readEntriesPage({ query: "独特尾部" })).entries[0].sourceId, "long");
    assert.equal((await reader.readEntriesPage({ query: "@小满" })).page.total, 1);
    assert.equal((await reader.readEntriesPage({ query: "987654321" })).page.total, 0);
  }
  await assert.rejects(store.initialize({ ownerUin: "87654321" }), /所有者/);
  assert.equal((await readJson(store.manifestPath)).source.ownerUin, "12345678");
});

test("unselected details stay out of a fresh archive and partial comments can increase coverage", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-interactions-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root);
  await store.initialize({ ownerUin: "12345678" });
  const item = { sourceId: "a", comments: [{ text: "可见回复" }], likes: [{ name: "用户" }], metrics: { commentCount: 3, likeCount: 1 } };
  const options = { includeComments: false, includeLikes: false };
  const first = await store.inspectEntry(item, options);
  assert.equal(first.entry.likes.length + first.entry.comments.length, 0);
  assert.equal(first.entry.metrics.likeCount, 1);
  await store.writeEntry(first.entry);
  const partial = await store.inspectEntry(item, { ...options, partialComments: true });
  assert.equal(partial.entry.comments[0].text, "可见回复");
  assert.equal(partial.entry.metrics.commentCount, 3);
});

test("incremental backup rechecks short media and never treats the manifest as media", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qzone-short-media-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root);
  const options = sanitizeCollectionOptions({ items: ["posts"] });
  await store.initialize({ ownerUin: "12345678", jobId: "short", options });
  const localPath = "media/files/photo.jpg";
  const photo = path.join(root, localPath);
  await fs.writeFile(photo, "abcd");
  const entry = { sourceId: "short", type: "post", createdAt: "2025-01-01T00:00:00Z",
    media: [{ sourceUrl: "https://example.invalid/photo.jpg", localPath, size: 4 }] };
  await store.writeEntry(entry);
  assert.equal((await store.inspectEntry(entry, options)).change, "skipped");
  await fs.truncate(photo, 1);
  assert.equal((await store.inspectEntry(entry, options)).change, "updated");
  assert.equal(await store.safeStoredMediaPath("manifest.json"), null);
});
