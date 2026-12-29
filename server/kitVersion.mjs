/**
 * kitVersion.mjs — refuse registering a project whose vendored AI Maestro capsule is
 * older than the supported data format. The Hub uses its own installed peer runtime
 * (validated separately by maestro.mjs), never the project's executable kit.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./http.mjs";

const SEMVER = /(\d+)\.(\d+)\.(\d+)/;
const UPDATE_HINT = "Update the project first: npx @mychiefmind/ai-maestro@latest update";

/** @param {string} v @returns {number[] | null} */
function parse(v) {
  const m = SEMVER.exec(String(v ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** @param {number[]} a @param {number[]} b */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Minimum readable/writable capsule format, distinct from the installed runtime peer. */
export function minimumKitVersion() {
  return "0.6.7";
}

/**
 * Read a capsule's kit version: <capsule>/VERSION, then the project's .maestro.lock
 * kitVersion, then <capsule>/package.json version. Returns null when none is readable.
 * @param {string} capsule absolute path of the project's maestro/ directory
 */
export function readKitVersion(capsule) {
  const readers = [
    () => readFileSync(join(capsule, "VERSION"), "utf8").trim(),
    () => JSON.parse(readFileSync(join(dirname(capsule), ".maestro.lock"), "utf8")).kitVersion,
    () => JSON.parse(readFileSync(join(capsule, "package.json"), "utf8")).version,
  ];
  for (const read of readers) {
    try {
      const v = parse(read());
      if (v) return v.join(".");
    } catch { /* try the next marker */ }
  }
  return null;
}

/** @param {string} capsule */
export function assertKitSupported(capsule) {
  const min = minimumKitVersion();
  const found = existsSync(capsule) ? readKitVersion(capsule) : null;
  if (!found) {
    throw new HttpError(400, {
      code: "kit-version-unknown",
      error: `Could not determine this project's AI Maestro version (no readable maestro/VERSION or .maestro.lock); ai-maestro-web-ui needs ${min} or newer. ${UPDATE_HINT}`,
    });
  }
  if (compareVersions(/** @type {number[]} */ (parse(found)), /** @type {number[]} */ (parse(min))) < 0) {
    throw new HttpError(400, {
      code: "kit-outdated",
      error: `This project uses AI Maestro ${found}; ai-maestro-web-ui needs ${min} or newer. ${UPDATE_HINT}`,
    });
  }
  return found;
}
