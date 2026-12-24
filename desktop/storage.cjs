const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Keep the previous file in place until the replacement has been fully written.
async function atomicWrite(filePath, write) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = filePath + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    await write(temporary);
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function atomicWriteJson(filePath, value, { compact = false } = {}) {
  const json = JSON.stringify(value, null, compact ? 0 : 2);
  return atomicWrite(filePath, (temporary) => fs.writeFile(temporary, json + "\n", { mode: 0o600 }));
}

module.exports = { atomicWrite, atomicWriteJson };
