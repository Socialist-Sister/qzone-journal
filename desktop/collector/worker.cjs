const { enrichLikes } = require("./likes.cjs");
const { createTaskPool, createKeyedQueue, mapWithConcurrency, remainingPageDelay } = require("./scheduling.cjs");
const { ArchiveStore } = require("../archive/store.cjs");
const { MOOD_PAGE_SIZE, abortableDelay, createCollectionPlan, downloadMedia, readLimitedResponseBody, fetchMoodPage, probeSession } = require("./qzone-adapter.cjs");
const { isAuthenticationFailure } = require("./qzone-parser.cjs");

const parentPort = process.parentPort;
if (!parentPort) throw new Error("采集器必须由 Electron Utility Process 启动");

let activeJob = null;
let activeAbortController = null;

function emit(type, payload = {}) {
  parentPort.postMessage({ type, ...payload });
}

function throwIfCancelled() {
  if (!activeAbortController?.signal.aborted) return;
  const error = new Error("采集任务已取消");
  error.name = "AbortError";
  throw error;
}

async function run(job) {
  if (activeJob) throw new Error("采集进程中已有任务正在运行");
  activeJob = job;
  activeAbortController = new AbortController();
  const store = new ArchiveStore(job.archiveRoot);
  let initialized = false;
  let counts = { entries: 0, media: 0, mediaBytes: 0, comments: 0, likes: 0 };
  const mediaFailures = [];
  const pageDiagnostics = [];
  const mediaRequests = new Map();
  const runMedia = createTaskPool(3);
  const commitEntry = createTaskPool(1);
  const processSource = createKeyedQueue();
  const startedAt = Date.now();
  const timings = { pageFetchMs: 0, pageProcessingMs: 0, pageWaitMs: 0, likesMs: 0 };
  let likesStartedAt = 0;
  let downloadedFiles = 0;
  const writeTimings = (outcome) => store.writeDiagnostic("collection-performance", {
    outcome, ...timings,
    likesMs: likesStartedAt ? Date.now() - likesStartedAt : timings.likesMs,
    totalMs: Date.now() - startedAt, downloadedBytes, downloadedFiles, mediaConcurrency: 3,
  }).catch(() => undefined);
  let downloadedBytes = 0;
  let lastMediaProgress = 0;
  let activeCursors = {};
  let parserMigration = null;
  const changes = { added: 0, updated: 0, skipped: 0 };
  const changedSourceIds = new Set();
  let incrementalMode = false;
  let stoppedAtKnownPage = false;
  let paginationTruncated = null;
  let interactionTruncated = null;
  let adapterHealth = { status: "healthy", adapter: "mood_list", message: "QQ 说说分类接口工作正常" };

  try {
    emit("progress", { jobId: job.jobId, progress: 5, phase: "initializing", message: "正在建立本地归档目录…" });
    const initialization = await store.initialize({ ownerUin: job.ownerUin, jobId: job.jobId, options: job.options });
    initialized = true;
    const previousCheckpoint = initialization.previousCheckpoint;
    counts = await store.summarize();
    const previousAdapter = String(previousCheckpoint?.cursors?.postAdapter || "");
    const canResume = !initialization.migrationRequired
      && (Boolean(previousCheckpoint?.cursors?.posts) || previousCheckpoint?.cursors?.postsPending === true)
      && previousCheckpoint.phase !== "complete"
      && ["mood_list", "feeds3_personal"].includes(previousAdapter);
    let resumeCursor = canResume ? String(previousCheckpoint?.cursors?.posts || "") : "";
    let resumeAdapter = canResume ? previousAdapter : "mood_list";
    const lastFullScanAt = Date.parse(String(initialization.manifest.collection?.lastFullScanAt || ""));
    const fullScanDue = !Number.isFinite(lastFullScanAt) || Date.now() - lastFullScanAt >= 30 * 24 * 60 * 60 * 1000;
    const mediaRepairDue = job.options.includeMedia && await store.hasPendingMedia();
    incrementalMode = counts.entries > 0 && !canResume && !initialization.migrationRequired && !fullScanDue && !mediaRepairDue;
    activeCursors = { posts: resumeCursor, postAdapter: resumeAdapter, postsPending: true, likes: 0 };
    throwIfCancelled();
    await store.writeCheckpoint({ jobId: job.jobId, phase: "session_check", cursors: activeCursors, counts });

    emit("progress", { jobId: job.jobId, progress: 24, phase: "session_check", message: "正在确认 QQ 登录会话…" });
    const sessionProbe = job.testMode
      ? { ok: true, status: 200, finalHost: "user.qzone.qq.com", checkedAt: new Date().toISOString(), testMode: true }
      : await probeSession({ uin: job.ownerUin, signal: activeAbortController.signal });
    throwIfCancelled();
    await store.writeDiagnostic("session-check", sessionProbe);

    emit("progress", { jobId: job.jobId, progress: 30, phase: "planning", message: "正在准备增量采集计划…" });
    if (initialization.migrationRequired) {
      parserMigration = await store.beginParserMigration({ jobId: job.jobId });
      counts = await store.summarize();
      incrementalMode = false;
      resumeCursor = "";
      resumeAdapter = "mood_list";
      activeCursors = { posts: "", postAdapter: resumeAdapter, postsPending: true, likes: 0 };
    }
    const plan = createCollectionPlan(job.options);
    throwIfCancelled();
    await store.writeDiagnostic("collection-plan", { items: plan });
    let cursor = resumeCursor;
    let postAdapter = resumeAdapter;
    activeCursors = { posts: cursor, postAdapter, postsPending: true, likes: 0 };
    await store.writeCheckpoint({ jobId: job.jobId, phase: "adapter_ready", cursors: activeCursors, counts });

    const needsPostStream = job.options.items.some((item) => ["posts", "comments", "likes"].includes(item));
    if (needsPostStream) {
      let pageNumber = 0;
      let processedEntries = 0;
      let hasMore = true;
      const seenCursors = new Set([cursor]);
      while (hasMore && pageNumber < 500) {
        throwIfCancelled();
        pageNumber += 1;
        let page;
        let pageError = null;
        const pageFetchStartedAt = Date.now();
        try {
          if (job.testMode && Number(job.testAuthAfterPage) === pageNumber) {
            const error = new Error("simulated later-page authentication failure");
            error.code = -10001;
            throw error;
          }
          page = job.testMode
            ? { adapter: "mood_list", entries: pageNumber === 1 ? job.testEntries || [] : [], rawCount: pageNumber === 1 ? (job.testEntries || []).length : 0, hasMore: Boolean(job.testAuthAfterPage && pageNumber === 1), cursor: pageNumber === 1 ? "20" : "", total: (job.testEntries || []).length }
            : await fetchMoodPage({
              uin: job.ownerUin,
              gTk: job.gTk,
              cursor,
              count: MOOD_PAGE_SIZE,
              adapter: postAdapter,
              signal: activeAbortController.signal,
              resetStaleCursor: pageNumber === 1 && Boolean(resumeCursor),
            });
        } catch (error) {
          pageError = error;
        } finally { timings.pageFetchMs += Date.now() - pageFetchStartedAt; }
        const pageReadyAt = Date.now();
        if (pageError) {
          const recoverableBoundary = isAuthenticationFailure(pageError?.code) || pageError?.code === "QZONE_MOOD_RATE_LIMITED";
          if (recoverableBoundary && pageNumber > 1 && counts.entries > 0) {
            paginationTruncated = { code: String(pageError.code), pageNumber, postAdapter };
            await store.writeDiagnostic("pagination-truncated", {
              reason: "later_page_rejected",
              parserCode: String(pageError.code),
              pageNumber,
              postAdapter,
              savedEntries: counts.entries,
            });
            hasMore = false;
            break;
          }
          throw pageError;
        }
        postAdapter = page.adapter === "feeds3_personal" ? "feeds3_personal" : "mood_list";
        if (postAdapter === "feeds3_personal") {
          adapterHealth = {
            status: "degraded",
            adapter: postAdapter,
            message: "QQ 说说分类接口暂时不可用，本次改用仅包含本人内容的兼容读取路径",
          };
        }
        if (page.resumeCursorReset) {
          cursor = "";
          seenCursors.clear();
          activeCursors = { posts: "", postAdapter, postsPending: true, likes: 0 };
          await store.writeDiagnostic("resume-cursor-reset", {
            reason: "saved_cursor_rejected",
            parserCode: String(page.diagnostic?.rejectedCursorCode || ""),
            restartedFromFirstPage: true,
          });
          emit("progress", {
            jobId: job.jobId,
            progress: 31,
            phase: "resetting_resume_cursor",
            message: "原恢复点已过期，正在从第一页安全重新扫描…",
            changes,
          });
        }
        if (page.diagnostic) {
          pageDiagnostics.push({ pageNumber, ...page.diagnostic });
          await store.writeDiagnostic("feed-pages", { pages: pageDiagnostics.slice(-100) });
        }
        const pageChanges = { added: 0, updated: 0, skipped: 0 };
        const processingStartedAt = Date.now();
        await mapWithConcurrency(page.entries, 3, (sourceEntry) => processSource(`${sourceEntry.type}:${sourceEntry.sourceId}`, async () => {
          throwIfCancelled();
          const embeddedLikeCount = Math.max(sourceEntry.likes?.length || 0, Number(sourceEntry.metrics?.likeCount) || 0);
          const embeddedCommentCount = Math.max(sourceEntry.comments?.length || 0, Number(sourceEntry.metrics?.commentCount) || 0);
          const hasEmbeddedLikeState = Boolean(sourceEntry.sourceMeta?.likeCountReported)
            && (sourceEntry.likes?.length || 0) >= embeddedLikeCount;
          const hasEmbeddedCommentState = Boolean(sourceEntry.sourceMeta?.commentCountReported)
            && (sourceEntry.comments?.length || 0) >= embeddedCommentCount;
          const inspection = await store.inspectEntry(sourceEntry, {
            includeComments: job.options.includeComments && hasEmbeddedCommentState,
            includeLikes: job.options.includeLikes && hasEmbeddedLikeState,
            partialComments: job.options.includeComments && !hasEmbeddedCommentState,
            partialLikes: job.options.includeLikes && !hasEmbeddedLikeState,
            includeMedia: job.options.includeMedia,
          });
          if (inspection.change === "skipped") {
            changes.skipped += 1;
            pageChanges.skipped += 1;
            return;
          }
          const entry = {
            ...inspection.entry,
            media: [],
          };
          const mediaKey = (media) => `${media?.kind === "video" ? "video" : "image"}:${String(media?.sourceUrl || media?.posterSourceUrl || "")}`;
          const existingMedia = new Map((inspection.existing?.media || []).map((media) => [mediaKey(media), media]));
          entry.media = await mapWithConcurrency(inspection.entry.media || [], 3, (media) => runMedia(async () => {
            throwIfCancelled();
            const preserved = existingMedia.get(mediaKey(media));
            if (!job.options.includeMedia) return preserved || media;
            if (job.testMode) return media;
            const nextMedia = { ...media };
            const saveRemoteMedia = async (sourceUrl, kind, fields) => {
              if (!sourceUrl) return;
              try {
                let stored = await store.getStoredMedia(sourceUrl);
                if (!stored) {
                  const requestKey = `${kind}:${sourceUrl}`;
                  if (!mediaRequests.has(requestKey)) {
                    const request = downloadMedia({ sourceUrl, uin: job.ownerUin, signal: activeAbortController.signal, kind }, {
                      consumeResponse: (response, metadata) => store.writeMediaStream({ sourceUrl, ...metadata },
                        (writeChunk) => readLimitedResponseBody(response, metadata.maximumBytes, metadata.label, async (chunk) => {
                          throwIfCancelled();
                          await writeChunk(chunk);
                          downloadedBytes += chunk.length;
                          if (Date.now() - lastMediaProgress > 700) {
                            lastMediaProgress = Date.now();
                            emit("progress", { jobId: job.jobId, phase: "downloading_media",
                              progress: Math.min(91, 30 + Math.round(60 * processedEntries / Math.max(1, Number(page.total) || processedEntries + 20))),
                              message: `正在保存${kind === "video" ? "视频" : "图片"}，已归档 ${processedEntries} 条，本轮已下载 ${(downloadedBytes / 1024 / 1024).toFixed(1)} MB…`, changes });
                          }
                        })),
                    }).then((result) => { downloadedFiles += 1; return result; }).finally(() => mediaRequests.delete(requestKey));
                    mediaRequests.set(requestKey, request);
                  }
                  stored = await mediaRequests.get(requestKey);
                }
                nextMedia[fields.path] = stored.relativePath;
                nextMedia[fields.type] = stored.contentType;
                nextMedia[fields.size] = stored.size;
              } catch (error) {
                if (activeAbortController.signal.aborted) throw error;
                if (error?.code === "ENOSPC") {
                  const diskError = new Error("保存位置空间不足，已安全停止并保留恢复点");
                  diskError.code = "QZONE_DISK_SPACE_LOW";
                  throw diskError;
                }
                if (mediaFailures.length < 100) mediaFailures.push({ kind, reason: error?.name === "TimeoutError" ? "timeout" : "download_failed", httpStatus: Number(String(error?.message || "").match(/HTTP (\d{3})/)?.[1]) || null });
                nextMedia[fields.error] = String(error?.message || error).slice(0, 300);
              }
            };
            try {
              if (preserved?.localPath && media.sourceUrl) {
                const verified = await store.getStoredMedia(media.sourceUrl);
                if (verified) Object.assign(nextMedia, { localPath: verified.relativePath, contentType: verified.contentType, size: verified.size });
              }
              if (!nextMedia.localPath && media.sourceUrl) {
                await saveRemoteMedia(media.sourceUrl, media.kind === "video" ? "video" : "image", {
                  path: "localPath", type: "contentType", size: "size", error: "downloadError",
                });
              }
              if (media.kind === "video" && media.posterSourceUrl) {
                if (preserved?.posterLocalPath) {
                  const verifiedPoster = await store.getStoredMedia(media.posterSourceUrl);
                  if (verifiedPoster) Object.assign(nextMedia, { posterLocalPath: verifiedPoster.relativePath, posterContentType: verifiedPoster.contentType, posterSize: verifiedPoster.size });
                }
                if (!nextMedia.posterLocalPath) {
                  await saveRemoteMedia(media.posterSourceUrl, "image", {
                    path: "posterLocalPath", type: "posterContentType", size: "posterSize", error: "posterDownloadError",
                  });
                }
              }
              return nextMedia;
            } catch (error) {
              if (activeAbortController.signal.aborted) throw error;
              if (["ENOSPC", "QZONE_DISK_SPACE_LOW"].includes(error?.code)) {
                const diskError = new Error("保存位置空间不足，已安全停止并保留恢复点");
                diskError.code = "QZONE_DISK_SPACE_LOW";
                throw diskError;
              }
              return { ...nextMedia, downloadError: String(error?.message || error).slice(0, 300) };
            }
          }));
          await commitEntry(async () => {
            throwIfCancelled();
            await store.writeEntry(entry, inspection.existing);
            changes[inspection.change] += 1;
            changedSourceIds.add(String(entry.sourceId));
            pageChanges[inspection.change] += 1;
            processedEntries += 1;
          });
        })).finally(() => { timings.pageProcessingMs += Date.now() - processingStartedAt; });
        // The dirty marker protects the rebuildable index between checkpoints.
        await store.flushMediaIndex();
        if (pageNumber % 10 === 0) await store.flushEntryIndex();
        counts = await store.summarize();
        const nextCursor = String(page.cursor || "");
        const reachedKnownPage = incrementalMode
          && page.entries.length > 0
          && pageChanges.added === 0
          && pageChanges.updated === 0
          && pageChanges.skipped === page.entries.length;
        if (reachedKnownPage) stoppedAtKnownPage = true;
        const completedInCategory = Number(page.offset || 0) + Number(page.rawCount || 0);
        const progress = Number(page.total) > 0
          ? Math.min(92, 30 + Math.round(62 * Math.min(1, completedInCategory / Number(page.total))))
          : Math.min(92, 30 + Math.round(62 * (1 - Math.exp(-pageNumber / 10))));
        const message = postAdapter === "mood_list"
          ? `已归档 ${counts.entries} 条说说，正在读取说说分类第 ${pageNumber} 页${page.total !== null && Number.isFinite(Number(page.total)) ? `（共 ${page.total} 条）` : ""}…`
          : `说说分类接口暂时繁忙，正在读取本人时间线第 ${pageNumber} 页（不会扫描好友动态）…`;
        emit("progress", {
          jobId: job.jobId,
          progress,
          phase: "collecting_posts",
          message,
          changes,
        });
        hasMore = Boolean(!reachedKnownPage && page.hasMore);
        if (hasMore && (!nextCursor || seenCursors.has(nextCursor))) {
          paginationTruncated = { code: "QZONE_CURSOR_STALLED", pageNumber, postAdapter };
          await store.writeDiagnostic("pagination-truncated", {
            reason: nextCursor ? "repeated_cursor" : "missing_cursor", pageNumber, postAdapter, savedEntries: counts.entries,
          });
          hasMore = false;
        } else {
          cursor = hasMore ? nextCursor : "";
          seenCursors.add(cursor);
        }
        activeCursors = { posts: cursor, postAdapter, postsPending: hasMore || Boolean(paginationTruncated), likes: 0 };
        await store.writeCheckpoint({ jobId: job.jobId, phase: "collecting_posts", cursors: activeCursors, counts });
        if (hasMore && !job.testMode) {
          const baseDelay = postAdapter === "mood_list" ? 450 : 1200;
          // Media processing already provides spacing between page requests.
          const waitMs = remainingPageDelay(baseDelay + Math.floor(Math.random() * 450), Date.now() - pageReadyAt);
          const waitStartedAt = Date.now();
          if (waitMs) await abortableDelay(waitMs, activeAbortController.signal);
          timings.pageWaitMs += Date.now() - waitStartedAt;
        }
      }
      if (hasMore) throw new Error("说说页数超过 500 页安全限制，已保存恢复点，可再次运行继续");
      if (!paginationTruncated) {
        cursor = "";
        activeCursors = { posts: "", postAdapter, likes: 0 };
      }
      if (!processedEntries && !counts.entries) await store.writeDiagnostic("empty-post-stream", { message: "接口成功返回，但没有找到本人可归档的说说" });
    }

    if (mediaFailures.length) await store.writeDiagnostic("media-download-failures", { count: mediaFailures.length, items: mediaFailures });

    await store.flushIndexes();
    if (job.options.includeLikes && counts.entries > 0 && !paginationTruncated) {
      likesStartedAt = Date.now();
      interactionTruncated = await enrichLikes({
        store, job, signal: activeAbortController.signal, cursors: activeCursors,
        changes, changedSourceIds, emit, throwIfCancelled,
      });
      counts = await store.summarize();
    }

    if (likesStartedAt) { timings.likesMs = Date.now() - likesStartedAt; likesStartedAt = 0; }
    emit("progress", { jobId: job.jobId, progress: 96, phase: "archive_ready", message: "正在写入归档清单与本地索引…" });
    throwIfCancelled();
    if (parserMigration) counts = await store.mergeParserMigrationPrevious(parserMigration);
    await store.flushIndexes();
    counts = await store.summarize();
    await store.complete({
      jobId: job.jobId,
      status: paginationTruncated || interactionTruncated ? "partial" : "complete",
      counts,
      changes,
      fullScanCompleted: !stoppedAtKnownPage && !paginationTruncated,
      cursors: paginationTruncated || interactionTruncated ? activeCursors : {},
    });
    if (parserMigration) {
      await store.commitParserMigration(parserMigration);
      parserMigration = null;
    }
    await writeTimings(paginationTruncated || interactionTruncated ? "partial" : "complete");
    emit("complete", {
      jobId: job.jobId,
      progress: 100,
      archivePath: job.archiveRoot,
      counts,
      changes,
      mode: paginationTruncated || interactionTruncated ? "partial" : stoppedAtKnownPage ? "incremental" : "full",
      truncated: Boolean(paginationTruncated || interactionTruncated),
      partialReason: paginationTruncated ? "timeline" : interactionTruncated ? "likes" : undefined,
      adapterHealth: paginationTruncated
        ? { status: "partial", adapter: postAdapter, message: "QQ 未继续返回更早内容，已保存恢复点，可稍后继续" }
        : interactionTruncated
          ? { status: "partial", adapter: "like_list", message: "说说正文已经保存；QQ 暂未继续返回点赞名单，已保留互动补充进度" }
        : adapterHealth,
      schemaVersion: 1,
      phase: paginationTruncated || interactionTruncated ? "collection_partial" : "collection_complete",
      message: paginationTruncated
        ? `QQ 暂未继续返回更早内容，已保存当前可读取的 ${counts.entries} 条内容`
        : interactionTruncated
          ? `已保存 ${counts.entries} 条内容；点赞名单可在稍后再次备份时继续补充`
        : `已将 ${counts.entries} 条内容写入本地档案`,
    });
  } catch (error) {
    const cancelled = activeAbortController?.signal.aborted;
    if (initialized) try {
      await store.flushIndexes();
      counts = await store.summarize();
      if (parserMigration) {
        const restored = await store.rollbackParserMigration(parserMigration, {
          reason: cancelled ? "collection_cancelled" : "collection_failed",
        });
        parserMigration = null;
        counts = restored?.counts || counts;
        activeCursors = restored?.cursors || activeCursors;
      }
      if (!cancelled) {
        await store.writeDiagnostic("collection-error", {
          name: String(error?.name || "Error"),
          code: String(error?.code || ""),
          message: String(error?.message || error).slice(0, 500),
          response: error?.diagnostic || null,
        });
      }
      await store.writeCheckpoint({ jobId: job.jobId, phase: cancelled ? "cancelled" : "failed", cursors: activeCursors, counts, error: cancelled ? null : String(error?.message || error) });
    } catch {
      // Preserve the original collector error.
    }
    if (initialized) await writeTimings(cancelled ? "cancelled" : "error");
    emit(cancelled ? "cancelled" : "error", {
      jobId: job.jobId,
      archivePath: job.archiveRoot,
      phase: !cancelled && isAuthenticationFailure(error?.code) ? "authentication_required" : "collection_failed",
      counts,
      changes,
      message: cancelled ? "采集任务已取消，恢复点已经保留" : String(error?.message || error || "采集进程失败"),
    });
  } finally {
    activeJob = null;
    activeAbortController = null;
  }
}

parentPort.on("message", (event) => {
  const message = event?.data || event;
  if (message?.type === "start") {
    void run(message.job);
    return;
  }
  if (message?.type === "cancel" && activeJob?.jobId === message.jobId) activeAbortController?.abort();
});
