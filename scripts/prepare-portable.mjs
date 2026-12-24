import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const folder = process.argv[2] || "";
if (folder && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(folder)) throw new Error("Invalid release subdirectory");
const directory = path.join(root, "release", folder);
const output = path.join(directory, `QZoneJournal-${packageJson.version}-portable.zip`);
// Windows tar otherwise stores Chinese names in the local code page.
const result = spawnSync("tar.exe", [
  "-a", "-c", "--options", "zip:hdrcharset=UTF-8", "-f", output, "win-unpacked",
], { cwd: directory, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
console.log(output);
