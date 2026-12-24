// Offline harness: exercise the real worker and store without contacting QQ.
const adapter = require("../../desktop/collector/qzone-adapter.cjs");
const scheduling = require("../../desktop/collector/scheduling.cjs");
const scenario = process.env.QZONE_SPEED_SCENARIO || "media";
const baseline = process.env.QZONE_SPEED_BASELINE === "1";
if (baseline) {
  const original = scheduling.mapWithConcurrency;
  scheduling.mapWithConcurrency = (items, limit, mapper) => original(items, items[0]?.sourceId ? 1 : limit, mapper);
}
let active = 0, peak = 0, requests = 0, likeRequests = 0, scheduledWaitMs = 0;
const report = () => process.parentPort.postMessage({ type: "test-metrics", active, peak, requests, likeRequests, scheduledWaitMs });
adapter.probeSession = async () => ({ ok: true, testMode: true });
adapter.abortableDelay = async (ms, signal) => { signal?.throwIfAborted(); scheduledWaitMs += ms; report(); };
adapter.fetchMoodPage = async ({ cursor }) => {
  if (scenario === "stalled") {
    return { adapter: "feeds3_personal", hasMore: true, cursor: "repeat", rawCount: 1,
      entries: [{ sourceId: cursor ? "second" : "first", type: "post", text: "重复游标" }] };
  }
  const total = scenario === "text" || scenario === "likes" ? 3000 : 12;
  const offset = Number(cursor || 0), length = Math.min(20, total - offset);
  return { adapter: "mood_list", rawCount: length, offset, total, hasMore: offset + length < total,
    cursor: offset + length < total ? String(offset + length) : "",
    entries: Array.from({ length }, (_, i) => ({ sourceId: `speed-${offset + i}`, type: "post", text: "离线性能测试正文",
      createdAt: new Date(Date.UTC(2026, 0, 1) - (offset + i) * 1000).toISOString(), comments: [], likes: [],
      metrics: { likeCount: scenario === "likes" ? 1 : 0 }, sourceMeta: { likeCountReported: true },
      media: scenario === "media" || scenario === "cancel" ? [{ kind: "image", sourceUrl: `https://qpic.cn/${offset + i}.jpg` }] : [],
    })),
  };
};
adapter.fetchLikeList = async () => { likeRequests++; report(); return { likes: [{ name: "测试用户" }], total: 1, diagnostics: [] }; };
adapter.downloadMedia = async ({ sourceUrl, signal }, { consumeResponse }) => {
  active++; requests++; peak = Math.max(peak, active); report();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(done, scenario === "cancel" ? 300 : 100);
      const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
      function done() { signal.removeEventListener("abort", abort); resolve(); }
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    return await consumeResponse(new Response(Buffer.alloc(1024, 1), { headers: { "content-length": "1024" } }),
      { contentType: "image/jpeg", finalUrl: sourceUrl, maximumBytes: 2048, label: "测试图片" });
  } finally { active--; report(); }
};
require("../../desktop/collector/worker.cjs");
