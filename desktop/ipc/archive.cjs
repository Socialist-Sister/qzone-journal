const { ipcMain } = require("electron");
const { addQzoneAccount, inspectQzoneSession, openQzoneLogin, publicSessionStatus, switchQzoneAccount } = require("../qzone-session.cjs");
const { readLatestArchive, repairLatestArchive, listAccountsWithArchives, deleteAccountData } = require("../services/archives.cjs");
const { startCollectorJob, cancelCollection } = require("../services/collector.cjs");
const { exportLatestArchive } = require("../services/exports.cjs");
const { windowFromEvent } = require("../window.cjs");

const { withArchiveAccess } = require("../services/archive-access.cjs");

function registerArchiveIpc() {
  const handle = (channel, action, options) => {
    ipcMain.handle(channel, (...args) => withArchiveAccess(() => action(...args), options));
  };
  handle("desktop:qzone:get-session-status", async () => publicSessionStatus(await inspectQzoneSession({ validate: true })));

  handle("desktop:qzone:list-accounts", async () => listAccountsWithArchives(), { readOnly: true });

  handle("desktop:qzone:switch-account", async (_event, accountId) => {
    const result = await switchQzoneAccount(accountId);
    return { ...(await listAccountsWithArchives()), sessionStatus: result.sessionStatus };
  });

  handle("desktop:qzone:add-account", async (event) => {
    const result = await addQzoneAccount(windowFromEvent(event));
    return { ...(await listAccountsWithArchives()), sessionStatus: result.sessionStatus };
  });

  handle("desktop:qzone:delete-account", (_event, accountId) => deleteAccountData(accountId));

  handle("desktop:qzone:open-login", async (event, input = {}) => openQzoneLogin(windowFromEvent(event), {
    force: input?.force === true,
  }));

  handle("desktop:qzone:start-collection", async (event, input) => startCollectorJob(event.sender, input));

  handle("desktop:qzone:read-archive", async (_event, input = {}) => readLatestArchive(undefined, {
    cursor: String(input?.cursor || ""),
    limit: Math.min(300, Math.max(1, Number(input?.limit) || 100)),
    query: String(input?.query || "").slice(0, 200),
    type: ["post", "journal", "album"].includes(input?.type) ? input.type : "all",
  }), { readOnly: true });

  handle("desktop:qzone:export-archive", async (event, input = {}) => (
    exportLatestArchive(event.sender, windowFromEvent(event), input)
  ), { readOnly: true });

  handle("desktop:qzone:repair-archive", () => repairLatestArchive());

  ipcMain.handle("desktop:qzone:cancel-collection", (_event, jobId) => cancelCollection(jobId));
}

module.exports = { registerArchiveIpc };
