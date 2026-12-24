const { atomicWriteJson } = require("../storage.cjs");
const { app } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");

function appPreferencesPath() {
  return path.join(app.getPath("userData"), "app-preferences.json");
}

function defaultBackupDirectory() {
  return path.join(app.getPath("documents"), "空间备份");
}

function normalizeStoredDirectory(value, fallback = defaultBackupDirectory()) {
  const candidate = String(value || "").trim();
  if (!candidate || !path.isAbsolute(candidate)) return path.resolve(fallback);
  return path.resolve(candidate);
}

async function readAppPreferences() {
  let stored = null;
  try {
    stored = JSON.parse(await fs.readFile(appPreferencesPath(), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const backupDirectory = normalizeStoredDirectory(stored?.backupDirectory);
  const knownBackupDirectories = [...new Set([
    defaultBackupDirectory(),
    backupDirectory,
    ...(Array.isArray(stored?.knownBackupDirectories) ? stored.knownBackupDirectories : []),
  ].map((value) => normalizeStoredDirectory(value)))];
  return { version: 1, backupDirectory, knownBackupDirectories };
}

function saveAppPreferences(preferences) {
  return atomicWriteJson(appPreferencesPath(), preferences);
}

async function setBackupDirectory(directory) {
  const preferences = await readAppPreferences();
  const backupDirectory = normalizeStoredDirectory(directory, preferences.backupDirectory);
  const next = {
    version: 1,
    backupDirectory,
    knownBackupDirectories: [...new Set([...preferences.knownBackupDirectories, backupDirectory])],
  };
  await fs.mkdir(backupDirectory, { recursive: true });
  await saveAppPreferences(next);
  return backupDirectory;
}

module.exports = { appPreferencesPath, defaultBackupDirectory, normalizeStoredDirectory, readAppPreferences, saveAppPreferences, setBackupDirectory };
