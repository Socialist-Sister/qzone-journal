const { isCollecting } = require("./collector.cjs");

// Even a page read may rebuild the index and clear its dirty marker. Keep
// those reads apart from collection, repairs and account changes.
let activeReaders = 0;
let exclusive = false;

async function withArchiveAccess(operation, { readOnly = false } = {}) {
  if (isCollecting()) throw new Error("备份进行中，请在完成或取消后重试");
  if (exclusive || (!readOnly && activeReaders)) throw new Error("本地档案正在使用中，请稍后重试");
  if (readOnly) activeReaders += 1;
  else exclusive = true;
  try {
    return await operation();
  } finally {
    if (readOnly) activeReaders -= 1;
    else exclusive = false;
  }
}

module.exports = { withArchiveAccess };
