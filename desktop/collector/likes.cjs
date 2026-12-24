const { abortableDelay, fetchLikeList } = require("./qzone-adapter.cjs");
const { isAuthenticationFailure } = require("./qzone-parser.cjs");
const { remainingPageDelay } = require("./scheduling.cjs");

async function enrichLikes({ store, job, signal, cursors, changes, changedSourceIds, emit, throwIfCancelled }) {
  let likeCursor = 0;
  let interactionTruncated = null;
  let inspectedLikes = 0;
  let hasMoreLikeEntries = true;
  const likeDiagnostics = [];
  while (hasMoreLikeEntries && !interactionTruncated) {
    throwIfCancelled();
    const page = await store.readEntriesPage({ cursor: likeCursor, limit: 300, type: "post" });
    if (page.entries.length < Math.min(page.page.limit, page.page.total - likeCursor)) {
      interactionTruncated = { reason: "unreadable_entry", processed: inspectedLikes };
      await store.writeDiagnostic("like-enrichment-partial", interactionTruncated);
      break;
    }
    for (const storedEntry of page.entries) {
      throwIfCancelled();
      inspectedLikes += 1;
      cursors.likes = inspectedLikes;
      const currentLikes = Array.isArray(storedEntry.likes) ? storedEntry.likes : [];
      const currentTotal = Math.max(currentLikes.length, Number(storedEntry.metrics?.likeCount) || 0);
      const meta = storedEntry.sourceMeta || {};
      const age = Date.now() - Date.parse(meta.likeDetailsFetchedAt || "");
      const fresh = age >= 0 && age < 86400000 && ["complete", "empty"].includes(meta.likeDetailsStatus);
      // Explicitly complete embedded details are already saved with the post.
      if (!meta.likeDetailsFetchedAt && meta.likeDetailsStatus !== "partial" && meta.likeCountReported && currentLikes.length >= currentTotal) continue;
      if (fresh && currentTotal === (meta.likeDetailsTotal ?? currentLikes.length)) continue;

      let result;
      const likeRequestStartedAt = Date.now();
      try {
        if (job.testMode && job.testLikeErrorCode) {
          const error = new Error("simulated like-list boundary");
          error.code = job.testLikeErrorCode;
          throw error;
        }
        result = job.testMode
        ? job.testLikeDetails?.[storedEntry.sourceId] || { likes: currentLikes, total: currentTotal, diagnostics: [] }
        : await fetchLikeList({ uin: job.ownerUin, tid: storedEntry.sourceId, gTk: job.gTk, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        interactionTruncated = {
          code: String(error?.code || "QZONE_INTERACTION_UNAVAILABLE"),
          reason: isAuthenticationFailure(error?.code) ? "authentication" : error?.code === "QZONE_INTERACTION_RATE_LIMITED" ? "rate_limited" : "unavailable",
          processed: inspectedLikes - 1,
        };
        await store.writeDiagnostic("like-enrichment-partial", {
          reason: interactionTruncated.reason,
          parserCode: interactionTruncated.code,
          processedEntries: interactionTruncated.processed,
          totalEntries: page.page.total,
          response: error?.diagnostic || null,
        });
        break;
      }

      const nextLikes = (Array.isArray(result.likes) ? result.likes : []).slice(0, 3000).map((person) => ({
        name: String(person?.name || person?.nickname || "QQ 用户"),
        source: String(person?.source || "qzone_like_list"),
      }));
      if (result.partial || nextLikes.length < currentTotal) {
        const knownNames = new Set(nextLikes.map((person) => person.name));
        for (const person of currentLikes) {
          const name = String(person?.name || person?.nickname || person || "QQ 用户");
          if (!knownNames.has(name) && nextLikes.length < 3000) { nextLikes.push({ name, source: "previous_archive" }); knownNames.add(name); }
        }
      }
      const nextTotal = Math.max(nextLikes.length, currentTotal, Number(result.total) || 0);
      const now = new Date().toISOString();
      const updatedEntry = {
        ...storedEntry,
        likes: nextLikes,
        metrics: { ...(storedEntry.metrics || {}), likeCount: nextTotal },
        sourceMeta: {
          ...(storedEntry.sourceMeta || {}),
          likeDetailsFetchedAt: now,
          likeDetailsTotal: nextTotal,
          likeDetailsStatus: result.partial ? "partial" : nextLikes.length ? "complete" : "empty",
        },
      };
      const beforeNames = currentLikes.map((person) => String(person?.name || person?.nickname || person || "")).join("\n");
      const afterNames = nextLikes.map((person) => person.name).join("\n");
      const interactionChanged = beforeNames !== afterNames || currentTotal !== nextTotal;
      await store.writeEntry(updatedEntry, storedEntry);
      if (interactionChanged && !changedSourceIds.has(String(storedEntry.sourceId))) {
        changes.updated += 1;
        changedSourceIds.add(String(storedEntry.sourceId));
      }
      if (result.diagnostics?.length && likeDiagnostics.length < 100) {
        likeDiagnostics.push({ entryNumber: inspectedLikes, pages: result.diagnostics });
      }
      const interactionProgress = Math.min(95, 92 + Math.floor(3 * inspectedLikes / Math.max(1, page.page.total)));
      emit("progress", {
        jobId: job.jobId,
        progress: interactionProgress,
        phase: "collecting_likes",
        message: `说说已保存，正在补充点赞名单（${inspectedLikes}/${page.page.total}）…`,
        changes,
      });
      // Each entry is durable. Checkpoint every 20 and flush the index per page;
      // after a crash, persisted freshness markers safely skip completed work.
      if (inspectedLikes % 20 === 0 || result.partial || inspectedLikes === page.page.total) {
        await store.writeCheckpoint({ jobId: job.jobId, phase: "collecting_likes", cursors, counts: await store.summarize() });
      }
      if (result.partial) {
        interactionTruncated = { code: result.partialCode, processed: inspectedLikes, reason: "incomplete" };
        await store.writeDiagnostic("like-enrichment-partial", { parserCode: result.partialCode, processedEntries: inspectedLikes });
        break;
      }
      if (!job.testMode) {
        const lastRequestStartedAt = Number(result.lastRequestStartedAt) || likeRequestStartedAt;
        const waitMs = remainingPageDelay(1600 + Math.floor(Math.random() * 700), Date.now() - lastRequestStartedAt);
        if (waitMs && inspectedLikes < page.page.total) await abortableDelay(waitMs, signal);
      }
    }
    await store.flushIndexes();
    likeCursor = Number(page.page.nextCursor || 0);
    hasMoreLikeEntries = Boolean(page.page.hasMore && page.page.nextCursor);
  }
  if (likeDiagnostics.length) await store.writeDiagnostic("like-enrichment-pages", { items: likeDiagnostics });
  return interactionTruncated;
}

module.exports = { enrichLikes };
