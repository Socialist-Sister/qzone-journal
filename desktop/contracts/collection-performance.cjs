// Diagnostic exports accept numeric timings only, never arbitrary worker data.
const FIELDS = ["totalMs", "pageFetchMs", "pageProcessingMs", "pageWaitMs", "likesMs", "downloadedFiles", "downloadedBytes", "mediaConcurrency"];
function publicCollectionPerformance(input) {
  if (!input || typeof input !== "object") return null;
  return Object.fromEntries(FIELDS.map((key) => {
    const value = Number(input[key]);
    return [key, Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value))) : 0];
  }));
}
module.exports = { publicCollectionPerformance };
