import { spawnSync } from "node:child_process";
import { readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const folder = process.argv[2] || "";
if (folder && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(folder)) throw new Error("Invalid release subdirectory");
const directory = path.join(root, "release", folder);
const output = path.join(directory, `QZoneJournal-${packageJson.version}-portable.zip`);
// Windows tar builds vary in their locale and hdrcharset support. Use the
// system ZIP writer with explicit UTF-8 and portable forward-slash names.
const temporary = output + "." + process.pid + ".tmp";
const pack = `
  $ErrorActionPreference = "Stop"
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $root = (Get-Location).ProviderPath
  $zip = [IO.Compression.ZipFile]::Open($env:QZONE_PORTABLE_TEMP, "Create", [Text.Encoding]::UTF8)
  try {
    foreach ($file in Get-ChildItem -LiteralPath "win-unpacked" -File -Recurse -Force) {
      $name = $file.FullName.Substring($root.Length + 1).Replace([char]92, [char]47)
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $name)
    }
  } finally {
    $zip.Dispose()
  }
`;
try {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", pack], {
    cwd: directory, stdio: "inherit", windowsHide: true, env: { ...process.env, QZONE_PORTABLE_TEMP: temporary },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Portable ZIP creation failed");
  await rename(temporary, output);
} finally {
  await rm(temporary, { force: true });
}
console.log(output);
