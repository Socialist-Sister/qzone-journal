const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { ARCHIVE_SCHEMA_VERSION, createManifest, isoNow, normalizeArchiveEntry } = require("./schema.cjs");
const { atomicWriteJson } = require("../storage.cjs");
const { archiveSearchText } = require("./search.cjs");
const COLLECTOR_PARSER_VERSION = 10;
const PARSER_MIGRATION_STATE = "parser-migration-transaction.json";
const ENTRY_INDEX_VERSION = 3;

async function listJsonNames(directory) {
  try {
    return (await fs.readdir(directory)).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

function entryFileName(entry) {
  return `${createHash("sha256").update(`${entry.type}:${entry.sourceId}`).digest("hex")}.json`;
}

function entryContentFingerprint(entry) {
  const projection = {
    sourceId: String(entry?.sourceId || ""),
    type: String(entry?.type || "post"),
    createdAt: String(entry?.createdAt || ""),
    updatedAt: entry?.updatedAt ? String(entry.updatedAt) : null,
    title: entry?.title ? String(entry.title) : null,
    text: String(entry?.text || ""),
    location: entry?.location ? String(entry.location) : null,
    visibility: String(entry?.visibility || "unknown"),
    media: (Array.isArray(entry?.media) ? entry.media : []).map((item) => ({
      kind: String(item?.kind || "image"),
      sourceUrl: String(item?.sourceUrl || ""),
      posterSourceUrl: String(item?.posterSourceUrl || ""),
      durationMs: Number(item?.durationMs) || 0,
      width: Number(item?.width) || 0,
      height: Number(item?.height) || 0,
    })),
    comments: (Array.isArray(entry?.comments) ? entry.comments : []).map((item) => ({
      authorName: String(item?.authorName || item?.author || item?.name || ""),
      text: String(item?.text || item?.content || ""),
    })),
    likes: (Array.isArray(entry?.likes) ? entry.likes : []).map((item) => ({
      name: String(item?.name || item?.nickname || item || ""),
    })),
    links: (Array.isArray(entry?.links) ? entry.links : []).map((link) => ({ url: String(link.url || ""), label: String(link.label || "") })),
    metrics: { commentCount: Number(entry?.metrics?.commentCount) || 0, likeCount: Number(entry?.metrics?.likeCount) || 0 },
  };
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

function extensionForMedia(contentType, sourceUrl) {
  const byType = {
    "image/avif": ".avif",
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/svg+xml": ".svg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/x-m4v": ".m4v",
  };
  if (byType[contentType]) return byType[contentType];
  try {
    const extension = path.extname(new URL(sourceUrl).pathname).toLowerCase();
    return /^\.(?:avif|gif|jpe?g|m4v|mov|mp4|png|svg|webp)$/.test(extension) ? extension.replace(".jpeg", ".jpg") : ".bin";
  } catch {
    return ".bin";
  }
}

function emptyIndexTotals() {
  return {
    entries: 0,
    post: 0,
    journal: 0,
    album: 0,
    media: 0,
    mediaBytes: 0,
    comments: 0,
    likes: 0,
    visibleComments: 0,
    visibleLikes: 0,
  };
}

function officialMetric(value, visibleCount) {
  return Math.max(Math.max(0, Number(value) || 0), visibleCount);
}

function entryIndexItem(entry, fileName) {
  const comments = Array.isArray(entry?.comments) ? entry.comments : [];
  const likes = Array.isArray(entry?.likes) ? entry.likes : [];
  const media = Array.isArray(entry?.media) ? entry.media.filter((item) => item?.localPath || item?.posterLocalPath) : [];
  const searchable = archiveSearchText(entry);
  return {
    fileName,
    sourceId: String(entry?.sourceId || ""),
    type: String(entry?.type || "post"),
    createdAt: String(entry?.createdAt || ""),
    searchText: searchable.slice(0, 24000),
    searchTruncated: searchable.length > 24000,
    media: media.length,
    pendingMedia: (Array.isArray(entry?.media) ? entry.media : []).some((item) => (item?.sourceUrl && !item.localPath) || (item?.posterSourceUrl && !item.posterLocalPath)),
    mediaBytes: media.reduce((total, item) => total + (Number(item?.size) || 0) + (Number(item?.posterSize) || 0), 0),
    comments: officialMetric(entry?.metrics?.commentCount, comments.length),
    likes: officialMetric(entry?.metrics?.likeCount, likes.length),
    visibleComments: comments.length,
    visibleLikes: likes.length,
  };
}

function applyIndexItem(totals, item, direction = 1) {
  totals.entries += direction;
  if (["post", "journal", "album"].includes(item.type)) totals[item.type] += direction;
  for (const key of ["media", "mediaBytes", "comments", "likes", "visibleComments", "visibleLikes"]) {
    totals[key] += direction * (Number(item[key]) || 0);
  }
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// Only operate on the directories created by beginParserMigration. A damaged
// recovery record must never redirect a rename or hide the current entries.
async function migrationDirectories(root, transaction) {
  const { transactionId, fromParserVersion, quarantineRelativePath } = transaction;
  const expected = "diagnostics/migrations/parser-v" + fromParserVersion + "-" + transactionId;
  if (!Number.isSafeInteger(fromParserVersion) || fromParserVersion < 1
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(transactionId)
    || quarantineRelativePath !== expected || !Array.isArray(transaction.previousEntryNames)) {
    throw new Error("解析迁移记录无效，已停止恢复");
  }
  const entriesDirectory = path.join(root, "records", "entries");
  const previousDirectory = path.join(root, expected, "previous");
  const failedNewDirectory = path.join(root, expected, "failed-new");
  const realRoot = await fs.realpath(root);
  for (const directory of [entriesDirectory, previousDirectory, failedNewDirectory]) {
    if (await fs.realpath(directory) !== path.join(realRoot, path.relative(root, directory))) {
      throw new Error("解析迁移目录异常，已停止恢复");
    }
  }
  return { entriesDirectory, previousDirectory, failedNewDirectory };
}

class ArchiveStore {
  constructor(rootPath) {
    this.rootPath = path.resolve(rootPath);
    this.manifestPath = path.join(this.rootPath, "manifest.json");
    this.mediaIndex = null;
    this.mediaIndexPromise = null;
    this.mediaIndexDirty = false;
    this.entryIndex = null;
    this.entryIndexPromise = null;
    this.entryIndexDirty = false;
  }

  async initialize({ ownerUin, jobId, options }) {
    const source = (await readJson(this.manifestPath))?.source;
    if (source?.ownerUin && String(source.ownerUin) !== String(ownerUin)) {
      throw new Error("当前账号与已有档案的所有者不一致，已停止写入");
    }
    const directories = ["records/entries", "records/people", "media/files", "state", "diagnostics"];
    await Promise.all(directories.map((directory) => fs.mkdir(path.join(this.rootPath, directory), { recursive: true })));
    await this.recoverInterruptedParserMigration();

    const existing = await readJson(this.manifestPath);
    const existingCheckpoint = await readJson(path.join(this.rootPath, "state", "checkpoint.json"), {});
    const mediaIndexPath = path.join(this.rootPath, "media", "index.json");
    const existingMediaIndex = await readJson(mediaIndexPath, {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      items: {},
    });
    if (existing && existing.schemaVersion !== ARCHIVE_SCHEMA_VERSION) {
      throw new Error("暂不支持归档结构版本 " + existing.schemaVersion);
    }

    const previousParserVersion = existing
      ? Math.max(1, Number(existing.collection?.parserVersion || 1))
      : COLLECTOR_PARSER_VERSION;
    const migrationRequired = Boolean(existing && previousParserVersion < COLLECTOR_PARSER_VERSION);
    const manifest = createManifest({ ownerUin, jobId, options, existing });
    manifest.collection.parserVersion = migrationRequired ? previousParserVersion : COLLECTOR_PARSER_VERSION;
    if (migrationRequired) {
      manifest.collection.migrationPending = {
        fromParserVersion: previousParserVersion,
        toParserVersion: COLLECTOR_PARSER_VERSION,
      };
    }
    await atomicWriteJson(this.manifestPath, manifest);
    await atomicWriteJson(path.join(this.rootPath, "state", "checkpoint.json"), {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      jobId,
      phase: "initialized",
      cursors: !migrationRequired && (existingCheckpoint?.phase !== "complete")
        ? existingCheckpoint.cursors || {}
        : {},
      counts: existingCheckpoint?.counts || existing?.collection?.counts || {},
      updatedAt: isoNow(),
    });
    this.mediaIndex = existingMediaIndex;
    this.mediaIndexPromise = Promise.resolve(existingMediaIndex);
    await this.loadEntryIndex({ verify: true });
    return { manifest, migrationRequired, previousParserVersion, previousCheckpoint: existingCheckpoint };
  }

  entryIndexPath() {
    return path.join(this.rootPath, "state", "entry-index.json");
  }

  entryIndexDirtyPath() {
    return path.join(this.rootPath, "state", "entry-index.dirty.json");
  }

  async markEntryIndexDirty() {
    if (this.entryIndexDirty) return;
    await atomicWriteJson(this.entryIndexDirtyPath(), { version: ENTRY_INDEX_VERSION, markedAt: isoNow() });
    this.entryIndexDirty = true;
  }

  async loadMediaIndex() {
    if (this.mediaIndex) return this.mediaIndex;
    if (!this.mediaIndexPromise) {
      this.mediaIndexPromise = readJson(path.join(this.rootPath, "media", "index.json"), {
        schemaVersion: ARCHIVE_SCHEMA_VERSION,
        items: {},
      }).then((index) => {
        this.mediaIndex = index && typeof index.items === "object"
          ? index
          : { schemaVersion: ARCHIVE_SCHEMA_VERSION, items: {} };
        return this.mediaIndex;
      });
    }
    return this.mediaIndexPromise;
  }

  async loadEntryIndex({ verify = false } = {}) {
    const firstRead = !this.entryIndexPromise;
    if (!this.entryIndexPromise) {
      this.entryIndexPromise = readJson(this.entryIndexPath(), null).catch((error) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }).then((index) => {
        const validItems = index?.items && typeof index.items === "object" && !Array.isArray(index.items)
          && Object.entries(index.items).every(([name, item]) => path.basename(name) === name && name.endsWith(".json")
            && item?.fileName === name && typeof item.searchText === "string" && typeof item.createdAt === "string");
        const validTotals = Object.keys(emptyIndexTotals()).every((key) =>
          Number.isSafeInteger(index?.totals?.[key]) && index.totals[key] >= 0);
        this.entryIndex = index?.version === ENTRY_INDEX_VERSION && validItems && validTotals
          && index.totals.entries === Object.keys(index.items).length ? index : null;
        return this.entryIndex;
      });
    }
    let index = await this.entryIndexPromise;
    if (!index) return this.rebuildEntryIndex();
    if (verify || firstRead) {
      const interruptedWrite = !this.entryIndexDirty && await fileExists(this.entryIndexDirtyPath());
      const names = await listJsonNames(path.join(this.rootPath, "records", "entries"));
      const indexedNames = Object.keys(index.items);
      if (interruptedWrite || names.length !== indexedNames.length || names.some((name) => !index.items[name])) {
        index = await this.rebuildEntryIndex();
      }
    }
    return index;
  }

  async rebuildEntryIndex() {
    const directory = path.join(this.rootPath, "records", "entries");
    const names = await listJsonNames(directory);
    const records = await mapWithConcurrency(names, 48, async (name) => {
      try {
        const entry = await readJson(path.join(directory, name));
        return entry ? [name, entryIndexItem(entry, name)] : null;
      } catch {
        return null;
      }
    });
    const index = {
      version: ENTRY_INDEX_VERSION,
      generatedAt: isoNow(),
      totals: emptyIndexTotals(),
      items: {},
    };
    for (const record of records.filter(Boolean)) {
      index.items[record[0]] = record[1];
      applyIndexItem(index.totals, record[1]);
    }
    this.entryIndex = index;
    this.entryIndexPromise = Promise.resolve(index);
    this.entryIndexDirty = true;
    await this.flushEntryIndex();
    return index;
  }

  async updateEntryIndex(entry, filePath) {
    const index = await this.loadEntryIndex();
    const fileName = path.basename(filePath);
    const previous = index.items[fileName];
    if (previous) applyIndexItem(index.totals, previous, -1);
    const next = entryIndexItem(entry, fileName);
    index.items[fileName] = next;
    applyIndexItem(index.totals, next);
    index.generatedAt = isoNow();
    this.entryIndexDirty = true;
    return next;
  }

  async flushEntryIndex() {
    if (!this.entryIndexDirty || !this.entryIndex) return;
    await atomicWriteJson(this.entryIndexPath(), this.entryIndex, { compact: true });
    await fs.rm(this.entryIndexDirtyPath(), { force: true });
    this.entryIndexDirty = false;
  }

  async flushMediaIndex() {
    if (!this.mediaIndexDirty || !this.mediaIndex) return;
    await atomicWriteJson(path.join(this.rootPath, "media", "index.json"), this.mediaIndex, { compact: true });
    this.mediaIndexDirty = false;
  }

  async flushIndexes() {
    await Promise.all([this.flushEntryIndex(), this.flushMediaIndex()]);
  }

  async readParserMigrationState() {
    return readJson(path.join(this.rootPath, "state", PARSER_MIGRATION_STATE), null);
  }

  async recoverInterruptedParserMigration() {
    const transaction = await this.readParserMigrationState();
    if (!transaction || !["preparing", "in_progress"].includes(transaction.phase)) return null;
    return this.rollbackParserMigration(transaction, { reason: "startup_recovery" });
  }

  async beginParserMigration({ jobId }) {
    const manifest = await readJson(this.manifestPath);
    if (!manifest) throw new Error("归档清单不存在");
    const fromParserVersion = Math.max(1, Number(manifest.collection?.parserVersion || 1));
    if (fromParserVersion >= COLLECTOR_PARSER_VERSION) return null;

    const entriesDirectory = path.join(this.rootPath, "records", "entries");
    const previousEntryNames = await listJsonNames(entriesDirectory);
    const transactionId = randomUUID();
    const quarantineRelativePath = path.posix.join(
      "diagnostics",
      "migrations",
      "parser-v" + fromParserVersion + "-" + transactionId,
    );
    const quarantineDirectory = path.join(this.rootPath, ...quarantineRelativePath.split("/"));
    const previousDirectory = path.join(quarantineDirectory, "previous");
    const failedNewDirectory = path.join(quarantineDirectory, "failed-new");
    const statePath = path.join(this.rootPath, "state", PARSER_MIGRATION_STATE);
    const previousCheckpoint = await this.readCheckpoint();
    const transaction = {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      transactionId,
      jobId,
      phase: "preparing",
      fromParserVersion,
      toParserVersion: COLLECTOR_PARSER_VERSION,
      quarantineRelativePath,
      previousEntryNames,
      previousCheckpoint,
      previousCollection: manifest.collection,
      startedAt: isoNow(),
    };

    await fs.mkdir(previousDirectory, { recursive: true });
    await fs.mkdir(failedNewDirectory, { recursive: true });
    await migrationDirectories(this.rootPath, transaction);
    await atomicWriteJson(statePath, transaction);
    try {
      for (const name of previousEntryNames) {
        const source = path.join(entriesDirectory, name);
        if (await fileExists(source)) await fs.rename(source, path.join(previousDirectory, name));
      }
      transaction.phase = "in_progress";
      transaction.quarantinedEntries = previousEntryNames.length;
      await atomicWriteJson(statePath, transaction);
      manifest.collection = {
        ...manifest.collection,
        status: "migrating_parser",
        activeJobId: jobId,
        migrationPending: {
          transactionId,
          fromParserVersion,
          toParserVersion: COLLECTOR_PARSER_VERSION,
        },
        counts: { entries: 0, media: 0, mediaBytes: 0, comments: 0, likes: 0 },
      };
      await atomicWriteJson(this.manifestPath, manifest);
      await this.writeCheckpoint({
        jobId,
        phase: "parser_migration",
        cursors: {},
        counts: manifest.collection.counts,
      });
      this.entryIndex = {
        version: ENTRY_INDEX_VERSION,
        generatedAt: isoNow(),
        totals: emptyIndexTotals(),
        items: {},
      };
      this.entryIndexPromise = Promise.resolve(this.entryIndex);
      this.entryIndexDirty = true;
      await this.flushEntryIndex();
      return transaction;
    } catch (error) {
      await this.rollbackParserMigration(transaction, { reason: "migration_setup_failed" }).catch(() => undefined);
      throw error;
    }
  }

  async rollbackParserMigration(transaction, { reason = "collection_failed" } = {}) {
    if (!transaction) return null;
    const { entriesDirectory, previousDirectory, failedNewDirectory } = await migrationDirectories(this.rootPath, transaction);
    const previousNames = new Set(transaction.previousEntryNames);
    for (const name of await listJsonNames(entriesDirectory)) {
      const previousWasMoved = await fileExists(path.join(previousDirectory, name));
      if (previousNames.has(name) && !previousWasMoved) continue;
      const suffix = await fileExists(path.join(failedNewDirectory, name)) ? "." + randomUUID() : "";
      await fs.rename(path.join(entriesDirectory, name), path.join(failedNewDirectory, name + suffix));
    }
    for (const name of await listJsonNames(previousDirectory)) {
      const target = path.join(entriesDirectory, name);
      if (await fileExists(target)) {
        await fs.rename(target, path.join(failedNewDirectory, name + "." + randomUUID()));
      }
      await fs.rename(path.join(previousDirectory, name), target);
    }

    await this.rebuildEntryIndex();
    const restoredCounts = await this.summarize();
    const manifest = await readJson(this.manifestPath);
    if (manifest && transaction.previousCollection) {
      manifest.collection = { ...transaction.previousCollection, counts: restoredCounts };
      manifest.updatedAt = isoNow();
      await atomicWriteJson(this.manifestPath, manifest);
    }
    const rollbackState = {
      ...transaction,
      phase: "rolled_back",
      rollbackReason: reason,
      rolledBackAt: isoNow(),
    };
    await atomicWriteJson(path.join(this.rootPath, "state", PARSER_MIGRATION_STATE), rollbackState);
    if (transaction.previousCheckpoint) await this.writeCheckpoint(transaction.previousCheckpoint);
    return {
      counts: restoredCounts,
      cursors: transaction.previousCheckpoint?.cursors || {},
    };
  }

  async commitParserMigration(transaction) {
    if (!transaction?.quarantineRelativePath) return null;
    const manifest = await readJson(this.manifestPath);
    if (!manifest) throw new Error("归档清单不存在");
    manifest.collection.parserVersion = COLLECTOR_PARSER_VERSION;
    delete manifest.collection.migrationPending;
    await atomicWriteJson(this.manifestPath, manifest);
    const committedState = {
      ...transaction,
      phase: "committed",
      committedAt: isoNow(),
    };
    await atomicWriteJson(path.join(this.rootPath, "state", PARSER_MIGRATION_STATE), committedState);
    await this.writeDiagnostic("parser-migration", {
      transactionId: transaction.transactionId,
      fromParserVersion: transaction.fromParserVersion,
      toParserVersion: transaction.toParserVersion,
      quarantinedEntries: transaction.quarantinedEntries || 0,
      quarantineRelativePath: transaction.quarantineRelativePath,
      status: "committed",
    });
    return committedState;
  }

  async mergeParserMigrationPrevious(transaction) {
    if (!transaction) return this.summarize();
    const { entriesDirectory, previousDirectory } = await migrationDirectories(this.rootPath, transaction);
    for (const name of await listJsonNames(previousDirectory)) {
      const target = path.join(entriesDirectory, name);
      if (!(await fileExists(target))) await fs.copyFile(path.join(previousDirectory, name), target);
    }
    await this.rebuildEntryIndex();
    return this.summarize();
  }

  async inspectEntry(input, options = {}) {
    const normalizedInput = normalizeArchiveEntry(input);
    const filePath = path.join(this.rootPath, "records", "entries", entryFileName(normalizedInput));
    const existing = await readJson(filePath);
    const mergedInput = {
      ...input,
      sourceMeta: { ...(existing?.sourceMeta || {}), ...(input?.sourceMeta || {}) },
      metrics: {
        ...(existing?.metrics || {}),
        ...(input?.metrics || {}),
        commentCount: options.includeComments === false
          ? Math.max(Number(existing?.metrics?.commentCount) || 0, Number(input?.metrics?.commentCount) || 0)
          : Number(input?.metrics?.commentCount) || 0,
        likeCount: options.includeLikes === false
          ? Math.max(Number(existing?.metrics?.likeCount) || 0, Number(input?.metrics?.likeCount) || 0)
          : Number(input?.metrics?.likeCount) || 0,
      },
      comments: options.includeComments === false
        ? existing?.comments || [] : input?.comments,
      likes: options.includeLikes === false ? existing?.likes || [] : input?.likes,
      media: options.includeMedia === false ? existing?.media || input?.media : input?.media,
    };
    if (options.partialComments && input.comments?.length > (existing?.comments?.length || 0)) {
      mergedInput.comments = input.comments;
    }
    if (options.partialLikes && input.likes?.length > (existing?.likes?.length || 0)) {
      mergedInput.likes = input.likes;
    }
    if (options.includeLikes && input?.sourceMeta?.likeCountReported && input.likes?.length >= Number(input.metrics?.likeCount)) {
      mergedInput.sourceMeta.likeDetailsFetchedAt = null;
      mergedInput.sourceMeta.likeDetailsStatus = null;
      mergedInput.sourceMeta.likeDetailsTotal = undefined;
    }
    const entry = normalizeArchiveEntry(mergedInput);
    entry.contentFingerprint = entryContentFingerprint(entry);
    const existingFingerprint = existing
      ? entryContentFingerprint(existing)
      : "";
    let existingMediaMissing = false;
    if (options.includeMedia !== false) {
      for (const media of Array.isArray(existing?.media) ? existing.media : []) {
        for (const [sourceField, pathField] of [["sourceUrl", "localPath"], ["posterSourceUrl", "posterLocalPath"]]) {
          if (!media?.[sourceField]) continue;
          const expectedSize = media[pathField === "posterLocalPath" ? "posterSize" : "size"];
          if (!await this.safeStoredMediaPath(media[pathField], expectedSize)) {
            existingMediaMissing = true;
            break;
          }
        }
        if (existingMediaMissing) break;
      }
    }
    return {
      change: !existing ? "added" : existingFingerprint === entry.contentFingerprint && !existingMediaMissing ? "skipped" : "updated",
      entry,
      existing,
      filePath,
    };
  }

  // The serialized collector already holds the previous record from inspection.
  async writeEntry(input, previous = undefined) {
    const entry = normalizeArchiveEntry(input);
    entry.contentFingerprint = entryContentFingerprint(entry);
    const filePath = path.join(this.rootPath, "records", "entries", entryFileName(entry));
    const existing = previous === undefined ? await readJson(filePath) : previous;
    if (existing && entryContentFingerprint(existing) !== entry.contentFingerprint) {
      const revisionDirectory = path.join(this.rootPath, "diagnostics", "revisions", path.basename(filePath, ".json"));
      const revisionName = isoNow().replace(/[:.]/g, "-") + ".json";
      await atomicWriteJson(path.join(revisionDirectory, revisionName), existing);
    }
    await this.markEntryIndexDirty();
    await atomicWriteJson(filePath, entry);
    await this.updateEntryIndex(entry, filePath);
    return { entry, filePath, change: !existing ? "added" : "updated" };
  }

  async writeMedia({ sourceUrl, bytes, contentType, finalUrl }) {
    const id = createHash("sha256").update(String(sourceUrl)).digest("hex");
    const extension = extensionForMedia(contentType, finalUrl || sourceUrl);
    const relativePath = path.posix.join("media", "files", `${id}${extension}`);
    const filePath = path.join(this.rootPath, ...relativePath.split("/"));
    try {
      await fs.access(filePath);
    } catch {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(temporaryPath, bytes, { mode: 0o600 });
      await fs.rename(temporaryPath, filePath);
    }
    const index = await this.loadMediaIndex();
    index.items[id] = {
      sourceUrl: String(sourceUrl),
      finalUrl: String(finalUrl || sourceUrl),
      relativePath,
      contentType,
      size: bytes.length,
      storedAt: isoNow(),
    };
    this.mediaIndexDirty = true;
    return index.items[id];
  }

  async safeStoredMediaPath(relativePath, expectedSize) {
    if (!relativePath || path.isAbsolute(String(relativePath))) return null;
    const target = path.resolve(this.rootPath, ...String(relativePath).split("/"));
    if (!target.startsWith(path.join(this.rootPath, "media") + path.sep)) return null;
    try {
      const [realRoot, realTarget, stat] = await Promise.all([fs.realpath(this.rootPath), fs.realpath(target), fs.stat(target)]);
      if (expectedSize > 0 && stat.size !== Number(expectedSize)) return null;
      return stat.isFile() && stat.size > 0 && realTarget.startsWith(path.join(realRoot, "media") + path.sep) ? target : null;
    } catch { return null; }
  }

  async getStoredMedia(sourceUrl) {
    const id = createHash("sha256").update(String(sourceUrl)).digest("hex");
    const index = await this.loadMediaIndex();
    const item = index?.items?.[id];
    return item?.size > 0 && await this.safeStoredMediaPath(item.relativePath, item.size) ? item : null;
  }

  async writeMediaStream({ sourceUrl, contentType, finalUrl }, consume) {
    const id = createHash("sha256").update(String(sourceUrl)).digest("hex");
    const relativePath = path.posix.join("media", "files", `${id}${extensionForMedia(contentType, finalUrl || sourceUrl)}`);
    const filePath = path.join(this.rootPath, ...relativePath.split("/"));
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    let size = 0;
    try {
      handle = await fs.open(temporaryPath, "wx", 0o600);
      await consume(async (chunk) => {
        await handle.writeFile(chunk);
        size += chunk.length;
      });
      if (!size) throw new Error("媒体响应为空");
      await handle.close();
      handle = null;
      await fs.rename(temporaryPath, filePath);
      const index = await this.loadMediaIndex();
      index.items[id] = { sourceUrl: String(sourceUrl), finalUrl: String(finalUrl || sourceUrl), relativePath, contentType, size, storedAt: isoNow() };
      this.mediaIndexDirty = true;
      return index.items[id];
    } finally {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  async readCheckpoint() {
    return readJson(path.join(this.rootPath, "state", "checkpoint.json"), {});
  }

  async readEntries() {
    const directory = path.join(this.rootPath, "records", "entries");
    let names = [];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const entries = await mapWithConcurrency(names.filter((name) => name.endsWith(".json")), 32, (name) => readJson(path.join(directory, name)));
    return entries.filter(Boolean);
  }

  async readEntriesPage({ cursor = 0, limit = 100, query = "", type = "all" } = {}) {
    const index = await this.loadEntryIndex({ verify: true });
    const normalizedType = ["post", "journal", "album"].includes(type) ? type : "all";
    const keyword = String(query || "").trim().toLocaleLowerCase("zh-CN").slice(0, 200);
    const offset = Math.max(0, Number.parseInt(String(cursor || "0"), 10) || 0);
    const pageSize = Math.min(300, Math.max(1, Number.parseInt(String(limit || "100"), 10) || 100));
    const allItems = Object.values(index.items);
    const directory = path.join(this.rootPath, "records", "entries");
    const candidates = allItems.filter((item) => normalizedType === "all" || item.type === normalizedType);
    const overflow = keyword ? candidates.filter((item) => item.searchTruncated && !item.searchText.includes(keyword)) : [];
    const extraMatches = new Set(await mapWithConcurrency(overflow, 16, async (item) => {
      const entry = await readJson(path.join(directory, item.fileName)).catch(() => null);
      return entry && archiveSearchText(entry).includes(keyword) ? item.fileName : null;
    }));
    const matching = candidates
      .filter((item) => !keyword || item.searchText.includes(keyword) || extraMatches.has(item.fileName))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(a.sourceId).localeCompare(String(b.sourceId)));
    const selected = matching.slice(offset, offset + pageSize);
    const entries = (await mapWithConcurrency(selected, 32, (item) =>
      readJson(path.join(directory, item.fileName)).catch(() => null))).filter(Boolean);
    const nextOffset = offset + selected.length;
    let range = null;
    for (const item of allItems) {
      const year = Number(item.createdAt.slice(0, 4));
      if (!Number.isInteger(year) || year <= 0) continue;
      if (!range) range = { firstYear: year, lastYear: year };
      range.firstYear = Math.min(range.firstYear, year);
      range.lastYear = Math.max(range.lastYear, year);
    }
    return {
      entries,
      stats: { ...index.totals, total: index.totals.entries },
      range,
      page: {
        cursor: String(offset),
        nextCursor: nextOffset < matching.length ? String(nextOffset) : null,
        hasMore: nextOffset < matching.length,
        total: matching.length,
        limit: pageSize,
      },
    };
  }

  async hasPendingMedia() {
    return Object.values((await this.loadEntryIndex()).items).some((item) => item.pendingMedia);
  }

  async summarize() {
    const totals = (await this.loadEntryIndex()).totals;
    return {
      entries: totals.entries,
      media: totals.media,
      mediaBytes: totals.mediaBytes,
      comments: totals.comments,
      likes: totals.likes,
      visibleComments: totals.visibleComments,
      visibleLikes: totals.visibleLikes,
    };
  }

  async checkIntegrity() {
    const entriesDirectory = path.join(this.rootPath, "records", "entries");
    const report = {
      checkedEntries: 0,
      corruptEntries: [],
      missingMedia: [],
      unsafeMedia: [],
    };
    for (const name of await listJsonNames(entriesDirectory)) {
      let entry;
      try {
        entry = JSON.parse(await fs.readFile(path.join(entriesDirectory, name), "utf8"));
      } catch (error) {
        report.corruptEntries.push({ fileName: name, reason: error instanceof SyntaxError ? "JSON 格式损坏" : "记录无法读取" });
        continue;
      }
      if (!entry?.sourceId || !["post", "journal", "album"].includes(entry?.type)) {
        report.corruptEntries.push({ fileName: name, reason: "记录缺少必要字段" });
        continue;
      }
      report.checkedEntries += 1;
      for (const media of Array.isArray(entry.media) ? entry.media : []) {
        for (const field of ["localPath", "posterLocalPath"]) {
          if (!media?.[field]) continue;
          const localPath = String(media[field]);
          const mediaPath = path.resolve(this.rootPath, ...localPath.split("/"));
          if (!mediaPath.startsWith(this.rootPath + path.sep)) {
            report.unsafeMedia.push({ fileName: name, localPath, field });
          } else {
            const expectedSize = Number(media[field === "posterLocalPath" ? "posterSize" : "size"]) || 0;
            if (!await this.safeStoredMediaPath(localPath, expectedSize)) {
              report.missingMedia.push({ fileName: name, localPath, field });
            }
          }
        }
      }
    }
    return {
      ...report,
      needsRepair: report.corruptEntries.length + report.missingMedia.length + report.unsafeMedia.length > 0,
    };
  }

  async repairIntegrity() {
    const report = await this.checkIntegrity();
    if (!report.needsRepair) return { ...report, repairedEntries: 0, quarantinedEntries: 0, counts: await this.summarize() };

    const entriesDirectory = path.join(this.rootPath, "records", "entries");
    const repairId = isoNow().replace(/[:.]/g, "-");
    const quarantineDirectory = path.join(this.rootPath, "diagnostics", "integrity", repairId, "corrupt-entries");
    await fs.mkdir(quarantineDirectory, { recursive: true });
    await this.markEntryIndexDirty();
    let quarantinedEntries = 0;
    for (const item of report.corruptEntries) {
      const source = path.join(entriesDirectory, item.fileName);
      if (!(await fileExists(source))) continue;
      await fs.rename(source, path.join(quarantineDirectory, item.fileName));
      quarantinedEntries += 1;
    }

    const issuesByFile = new Map();
    for (const issue of [...report.missingMedia, ...report.unsafeMedia]) {
      if (!issuesByFile.has(issue.fileName)) issuesByFile.set(issue.fileName, []);
      issuesByFile.get(issue.fileName).push(issue);
    }
    const affectedFiles = new Set(issuesByFile.keys());
    let repairedEntries = 0;
    for (const fileName of affectedFiles) {
      const filePath = path.join(entriesDirectory, fileName);
      const entry = await readJson(filePath);
      if (!entry) continue;
      entry.media = (Array.isArray(entry.media) ? entry.media : []).map((media) => {
        const issues = issuesByFile.get(fileName);
        const brokenOriginal = issues.some((item) => item.field !== "posterLocalPath" && item.localPath === String(media?.localPath || ""));
        const brokenPoster = issues.some((item) => item.field === "posterLocalPath" && item.localPath === String(media?.posterLocalPath || ""));
        if (!brokenOriginal && !brokenPoster) return media;
        const repaired = { ...media };
        if (brokenOriginal) Object.assign(repaired, { localPath: null, size: 0, downloadError: "本地媒体缺失，等待下次备份重新下载" });
        if (brokenPoster) Object.assign(repaired, { posterLocalPath: null, posterSize: 0, posterDownloadError: "本地视频封面缺失，等待下次备份重新下载" });
        return repaired;
      });
      entry.contentFingerprint = entryContentFingerprint(entry);
      await atomicWriteJson(filePath, entry);
      repairedEntries += 1;
    }

    await this.rebuildEntryIndex();
    const counts = await this.summarize();
    const manifest = await readJson(this.manifestPath);
    if (manifest) {
      manifest.updatedAt = isoNow();
      manifest.collection = {
        ...manifest.collection,
        counts,
        highWater: { posts: await this.buildPostsHighWater() },
      };
      await atomicWriteJson(this.manifestPath, manifest);
    }
    await this.writeDiagnostic("integrity-repair", {
      repairId,
      quarantinedEntries,
      repairedEntries,
      missingMedia: report.missingMedia.length,
      unsafeMedia: report.unsafeMedia.length,
    });
    return {
      ...report,
      needsRepair: false,
      repairedEntries,
      quarantinedEntries,
      counts,
    };
  }

  async buildPostsHighWater() {
    const entries = Object.values((await this.loadEntryIndex()).items)
      .filter((entry) => entry.type === "post" && entry.sourceId)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return {
      latestCreatedAt: entries[0]?.createdAt || null,
      recentSourceIds: entries.slice(0, 200).map((entry) => String(entry.sourceId)),
      capturedAt: isoNow(),
    };
  }

  async writeCheckpoint(checkpoint) {
    await atomicWriteJson(path.join(this.rootPath, "state", "checkpoint.json"), {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      ...checkpoint,
      updatedAt: isoNow(),
    });
  }

  async writeDiagnostic(name, diagnostic) {
    const safeName = String(name || "diagnostic").replace(/[^a-z0-9._-]/gi, "-");
    await atomicWriteJson(path.join(this.rootPath, "diagnostics", `${safeName}.json`), {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      ...diagnostic,
      recordedAt: isoNow(),
    });
  }

  async complete({ jobId, status = "ready_for_collection", counts, changes, fullScanCompleted = true, cursors = {} }) {
    const manifest = await readJson(this.manifestPath);
    if (!manifest) throw new Error("归档清单不存在");
    const completedAt = isoNow();
    manifest.updatedAt = completedAt;
    const normalizedChanges = {
      added: Math.max(0, Number(changes?.added) || 0),
      updated: Math.max(0, Number(changes?.updated) || 0),
      skipped: Math.max(0, Number(changes?.skipped) || 0),
    };
    manifest.collection = {
      ...manifest.collection,
      status,
      activeJobId: null,
      lastCompletedJobId: jobId,
      lastCompletedAt: completedAt,
      counts: counts || manifest.collection.counts,
      highWater: { posts: await this.buildPostsHighWater() },
      lastFullScanAt: fullScanCompleted ? completedAt : manifest.collection.lastFullScanAt || null,
      lastRun: {
        mode: fullScanCompleted ? "full" : "incremental",
        changes: normalizedChanges,
        completedAt,
      },
      deletionPolicy: "retain_unseen",
    };
    await this.flushIndexes();
    await atomicWriteJson(this.manifestPath, manifest);
    await this.writeCheckpoint({ jobId, phase: status, cursors, counts: counts || manifest.collection.counts });
    return manifest;
  }
}

module.exports = { ArchiveStore, atomicWriteJson, entryFileName, readJson };
