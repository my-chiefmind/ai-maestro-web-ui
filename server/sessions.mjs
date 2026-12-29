/** Bounded, read-only views of explicitly registered local project sessions.
 * No shell, raw records, tool payloads, reasoning, or arbitrary paths are returned.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i;
const ROLLOUT = /^rollout-[a-z0-9-]+\.jsonl(?:\.zst)?$/i;
const HEADER_SIZES = [48 * 1024, 1024 * 1024, 8 * 1024 * 1024];
// One page of messages. Plain logs are read backwards in small windows; a compressed log can only
// be decompressed from its start, so it keeps one larger window in memory (never on disk).
const PAGE_EVENTS = 80, WINDOW = 2 * 1024 * 1024, MAX_WINDOWS = 16, ZSTD_WINDOW = 32 * 1024 * 1024;
const MAX_ZSTD_OUTPUT = 4 * 1024 ** 3;
const MAX_LINE = 32 * 1024 * 1024, MAX_CONTEXT_LINE = 8 * 1024 * 1024, MAX_LINES = 200000;
const MAX_FILES = 50000;
// Node 20 and early 22 have no zstd; compressed archives are then counted, not silently dropped.
const zstd = typeof zlib.createZstdDecompress === "function";
const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
function plainDir(p) {
  try { return fs.lstatSync(p).isDirectory() && real(p) === p; } catch { return false; }
}
function children(p, max = 1000, failed = () => {}) {
  if (!plainDir(p)) return [];
  let dir;
  try {
    dir = fs.opendirSync(p);
    const out = [];
    for (let e; out.length < max && (e = dir.readSync());) out.push(e);
    return out;
  } catch { failed(); return []; } finally { dir?.closeSync(); }
}
/** The first `size` bytes of a verified plain file; for a compressed log, what those bytes decompress to. */
function bounded(p, size, tail = false, compressed = false) {
  let fd;
  try {
    if (!plainDir(path.dirname(p)) || !fs.lstatSync(p).isFile()) return null;
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const start = tail ? Math.max(0, stat.size - size) : 0;
    const buffer = Buffer.alloc(Math.min(size, stat.size));
    const count = fs.readSync(fd, buffer, 0, buffer.length, start);
    if (compressed) {
      const decode = bytes => {
        try { return zlib.zstdDecompressSync(buffer.subarray(0, bytes), { finishFlush: zlib.constants.ZSTD_e_flush, maxOutputLength: 32 * 1024 * 1024 }); }
        catch (e) { if (e.code !== "ERR_BUFFER_TOO_LARGE" || bytes < 200) throw e; return decode(Math.floor(bytes / 8)); } // extreme compression: fewer bytes hold the start
      };
      const out = decode(count);
      return { data: out.subarray(0, Math.max(size, HEADER_SIZES[1])).toString("utf8"), stat, truncated: false };
    }
    let data = buffer.subarray(0, count).toString("utf8");
    if (start) data = data.slice(data.indexOf("\n") + 1);
    if (!tail && stat.size > count) data = data.slice(0, data.lastIndexOf("\n"));
    return { data, stat, truncated: start > 0 };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function records(data) {
  return data.split("\n", 20000).flatMap(line => { if (!line) return []; try { return [JSON.parse(line)]; } catch { return []; } });
}
const projectStamp = b => ({ id: b.id, name: b.name, label: b.label });
export function projectRoots(board, home) {
  const root = real(path.dirname(board.capsuleDir));
  if (!root || root === path.parse(root).root || root === home) return [];
  const roots = new Set([root]);
  // Only Git worktrees linked to this exact repository, verified reciprocally.
  const links = path.join(root, ".git", "worktrees");
  for (const e of children(links, 5000)) {
    if (!e.isDirectory()) continue;
    const meta = path.join(links, e.name);
    const gitdir = bounded(path.join(meta, "gitdir"), 4096)?.data.trim();
    if (!gitdir || !path.isAbsolute(gitdir) || path.basename(gitdir) !== ".git") continue;
    const linked = real(path.dirname(gitdir));
    const reverse = linked && bounded(path.join(linked, ".git"), 4096)?.data.trim();
    if (linked && reverse?.startsWith("gitdir: ") && real(path.resolve(linked, reverse.slice(8))) === meta) roots.add(linked);
  }
  return [...roots];
}
function aliases(roots, home, board) {
  const out = new Set(roots);
  const configured = path.dirname(board.capsuleDir);
  if (roots.includes(real(configured))) out.add(configured);
  for (const e of children(path.join(home, "source"), 5000)) {
    const name = path.join(home, "source", e.name);
    if (roots.includes(real(name))) out.add(name);
  }
  return [...out];
}
/** Compare repository addresses without protocol, credentials or a trailing ".git". */
function repoKey(url) {
  if (typeof url !== "string" || url.length > 500) return null;
  // Only addresses that name a host: a relative or local path means something else in every clone.
  const m = url.trim().match(/^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?([a-z0-9][a-z0-9.-]*)(?::\d+)?\/+([^\s?#]+?)(?:\.git)?\/*$/i)
    ?? url.trim().match(/^(?:[^@/:\s]+@)?([a-z0-9][a-z0-9.-]+):(?!\/\/)\/*([^\s?#]+?)(?:\.git)?\/*$/i);
  return m ? m[1].toLowerCase() + "/" + m[2] : null;
}
function originOf(root) {
  const text = bounded(path.join(root, ".git", "config"), 256 * 1024)?.data;
  return repoKey(text?.match(/^\[remote "origin"\]\n(?:[ \t]+.*\n)*?[ \t]+url = (.+)$/m)?.[1]);
}
const nearest = p => { let d = p; while (!fs.existsSync(d) && d !== path.dirname(d)) d = path.dirname(d); return d; };
/** A deleted path with the links in its remaining part resolved, so two spellings compare equal. */
const settled = p => { const d = nearest(p); return path.join(real(d) ?? d, path.relative(d, p)); };
/** Decide which working directories belong to one registered project; `boards` are all of them. */
function projectScope(board, home, boards) {
  const roots = projectRoots(board, home);
  if (!roots.length) return null;
  const names = aliases(roots, home, board), rootSet = new Set(roots), seen = new Map();
  const others = new Set(boards.map(b => real(path.dirname(b.capsuleDir))).filter(r => r && !rootSet.has(r)));
  // A registered project whose folder was deleted still owns its path.
  const lost = boards.map(b => path.dirname(b.capsuleDir)).filter(p => !fs.existsSync(p)).map(settled);
  let origin, shared;
  const existing = dir => {
    // The nearest repository or registered project must be this one: a nested foreign one is not ours.
    for (let d = dir; ; d = path.dirname(d)) {
      if (rootSet.has(d)) return d;
      if (others.has(d)) return null;
      if (d === path.dirname(d) || fs.existsSync(path.join(d, ".git"))) return null;
    }
  };
  const resolve = (cwd, url) => {
    if (!path.isAbsolute(cwd) || path.normalize(cwd) !== cwd) return null;
    const found = real(cwd);
    if (found) { const root = existing(found); return root && { root, removed: false }; }
    const target = settled(cwd);
    if (lost.some(p => target === p || target.startsWith(p + path.sep))) return null;
    // A deleted folder is matched only by evidence: its location inside this project, or the
    // repository address Codex recorded when it ran there.
    for (const name of names) {
      const base = path.join(name, ".claude", "worktrees") + path.sep;
      if (!cwd.startsWith(base)) continue;
      const root = base + cwd.slice(base.length).split(path.sep)[0];
      const present = real(root);
      return present ? (rootSet.has(present) ? { root: present, removed: false } : null) : { root, removed: true };
    }
    const key = repoKey(url);
    if (key && origin === undefined) origin = originOf(roots[0]);
    if (key && origin && key !== origin) return null;
    const place = real(nearest(cwd));
    const inside = place && existing(place);
    if (inside) return { root: inside, removed: true };
    if (!key || key !== origin) return null;
    // Two registered clones of one repository: nothing says which of them the folder belonged to.
    shared ??= [...others].some(r => originOf(r) === origin);
    return shared ? { ambiguous: true } : { root: cwd, removed: true };
  };
  const lookup = (cwd, url) => {
    if (typeof cwd !== "string") return null;
    const key = cwd + "\0" + (url ?? "");
    if (!seen.has(key)) seen.set(key, resolve(cwd, url));
    return seen.get(key);
  };
  return { names,
    match: (cwd, url) => { const found = lookup(cwd, url); return found?.root ? found : null; },
    ambiguous: (cwd, url) => lookup(cwd, url)?.ambiguous === true };
}
/** The three fixed log folders may be moved to another disk and linked back. Only that top link is
 * followed, and only to a folder this user owns that nobody else can write to; links below it never are. */
function logRoot(...parts) {
  const configured = path.join(...parts);
  try { fs.lstatSync(configured); } catch (e) { return { dir: null, missing: !["ENOENT", "ENOTDIR"].includes(e.code) }; }
  try {
    const dir = fs.realpathSync(configured), stat = fs.statSync(dir);
    const own = stat.isDirectory() && (typeof process.getuid !== "function" || stat.uid === process.getuid()) && !(stat.mode & 0o022);
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    if (dir === configured && stat.isDirectory()) return { dir, missing: false };
    return own ? { dir, missing: false } : { dir: null, missing: true };
  } catch { return { dir: null, missing: true }; }
}
function logFile(dir, name, runtime, archived) {
  const file = path.join(dir, name);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return { file, refused: true };
    return { file, runtime, archived, size: stat.size, compressed: name.endsWith(".zst"), mtimeMs: stat.mtimeMs, inode: stat.ino, device: stat.dev,
      stamp: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") };
  } catch { return null; /* vanished */ }
}
/** Every local log file, by name only. Build once per request and share it between projects. */
export function sessionInventory({ home = os.homedir() } = {}) {
  const h = real(home), codex = new Map(), folders = new Map();
  const result = { home: h, codex: [], unreadable: new Set(), ambiguous: new Set(), unsupported: 0, incomplete: false, unavailable: false };
  let count = 0;
  const root = (...parts) => {
    const found = logRoot(...parts);
    if (found.missing) result.unavailable = true;
    return found.dir;
  };
  const failed = () => { result.unavailable = true; };
  const list = (dir, pattern, runtime, archived) => {
    const entries = children(dir, MAX_FILES, failed);
    if (entries.length === MAX_FILES) result.incomplete = true;
    return entries.flatMap(e => {
      if (!(e.isFile() || e.isSymbolicLink()) || !pattern.test(e.name)) return [];
      if (++count > MAX_FILES) { result.incomplete = true; return []; }
      const found = logFile(dir, e.name, runtime, archived);
      if (found?.refused) result.unreadable.add(found.file); // a linked file: never followed, but counted
      return found && !found.refused ? found : [];
    });
  };
  const addCodex = (dir, archived) => {
    for (const c of list(dir, ROLLOUT, "Codex", archived)) {
      if (c.compressed && !zstd) { result.unsupported++; continue; }
      // The same rollout may exist both live and archived, or plain and compressed: show it once.
      const name = path.basename(c.file).replace(/\.zst$/i, "");
      if (!codex.has(name)) codex.set(name, { ...c, name });
    }
  };
  if (h) {
    const base = root(h, ".codex", "sessions");
    const dated = (dir, pattern) => children(dir, 1000, failed).filter(e => e.isDirectory() && pattern.test(e.name)).map(e => path.join(dir, e.name));
    for (const y of base ? dated(base, /^\d{4}$/) : []) for (const m of dated(y, /^\d\d$/)) for (const d of dated(m, /^\d\d$/)) addCodex(d, false);
    const archive = root(h, ".codex", "archived_sessions");
    if (archive) addCodex(archive, true);
  }
  result.codex = [...codex.values()];
  const projects = h ? root(h, ".claude", "projects") : null;
  const slugs = projects ? children(projects, MAX_FILES, failed).filter(e => e.isDirectory()).map(e => e.name) : [];
  /** Claude keeps one folder per working directory; a shared prefix is only a hint, the log's cwd decides. */
  result.claude = names => {
    const wanted = names.map(n => n.replace(/[^a-zA-Z0-9-]/g, "-"));
    return slugs.filter(s => wanted.some(w => s === w || s.startsWith(w + "-"))).flatMap(s => {
      if (!folders.has(s)) folders.set(s, list(path.join(projects, s), UUID, "Claude", false).map(c => ({ ...c, name: c.file })));
      return folders.get(s);
    });
  };
  return result;
}
// Header facts per unchanged file, so a refresh does not reopen thousands of old logs.
const headers = new Map();
function headerOf(c) {
  const known = headers.get(c.file);
  if (known?.stamp === c.stamp) return known;
  const read = size => {
    const head = bounded(c.file, size, false, c.compressed);
    if (!head) return null;
    const rows = records(head.data);
    const meta = c.runtime === "Codex" ? rows.find(r => r?.type === "session_meta")?.payload : null;
    const cwd = c.runtime === "Codex" ? meta?.cwd : rows.find(r => typeof r?.cwd === "string")?.cwd;
    const model = c.runtime === "Claude" ? rows.find(r => r?.type === "assistant" && r.message?.model)?.message.model :
      rows.find(r => r?.type === "turn_context")?.payload?.model ?? meta?.model;
    const complete = c.size <= size;
    // A complete Claude log without any message has nothing to list; everything else needs a known folder.
    const empty = complete && c.runtime === "Claude" && rows.length > 0 && !rows.some(r => r?.type === "user" || r?.type === "assistant");
    return { stamp: c.stamp, complete, readable: typeof cwd === "string" || empty, cwd: typeof cwd === "string" ? cwd : null, url: typeof meta?.git?.repository_url === "string" ? meta.git.repository_url : null,
      model: typeof model === "string" && /^[a-z0-9._:-]{1,90}$/i.test(model) ? model : null };
  };
  let value;
  for (const size of HEADER_SIZES) {
    value = read(size);
    if (!value || value.cwd || value.complete) break; // otherwise very long first lines: read further
  }
  if (!value) return null;
  if (headers.size >= MAX_FILES * 2) headers.clear();
  headers.set(c.file, value);
  return value;
}
function candidates(board, inventory, now, boards) {
  const scope = inventory.home && projectScope(board, inventory.home, boards);
  if (!scope) return { scope: null, rows: [] };
  const rows = [];
  for (const c of [...inventory.claude(scope.names), ...inventory.codex]) {
    const head = headerOf(c);
    if (!head?.readable && c.size > 0) inventory.unreadable.add(c.file); // corrupt, or no folder found within the limit
    const owner = head && scope.match(head.cwd, head.url);
    if (head && scope.ambiguous(head.cwd, head.url)) inventory.ambiguous.add(c.file);
    if (!owner) continue;
    const ticket = path.basename(owner.root).match(/(?:^|[-_])T[-_]?([0-9]{2,6})(?:[-_]|$)/i)?.[1];
    const id = crypto.createHash("sha256").update(board.id + "\0" + c.runtime + "\0" + c.name).digest("hex").slice(0, 32);
    rows.push({ ...c, id, url: head.url, project: projectStamp(board), model: head.model, removed: owner.removed,
      ticket: ticket ? "T-" + ticket : null, lastActivity: new Date(c.mtimeMs).toISOString(),
      status: !c.archived && now - c.mtimeMs < 120000 ? "recent" : "quiet" });
  }
  return { scope, rows: rows.sort((a, b) => b.mtimeMs - a.mtimeMs) };
}
function metadata({ id, project, runtime, model, ticket, lastActivity, status, archived, removed }) {
  return { id, project, runtime, model, ticket, lastActivity, status, archived, removed };
}
export function listProjectSessions(board, { home = os.homedir(), now = Date.now(), inventory = sessionInventory({ home }), boards = [board] } = {}) {
  return candidates(board, inventory, now, boards).rows.map(metadata);
}
// Harness-injected text is never conversation: the whole message is dropped wherever its tag appears.
const INJECTED = /<(?:environment_context|runtime_instructions|user_instructions|system-reminder|system-inserted|user-memory|command-message|command-args|local-command|tool_result|bash-(?:input|stdout|stderr)|task-notification|teammate-message|cross-session-message)\b/i;
// These words are also ordinary markup (<Context.Provider>), so they count only as a lowercase opening wrapper.
const WRAPPER = /^\s*<(?:permissions|developer|context|private|PRIVATE)(?=[\s>])/;
const MAX_INPUT = 48000, MAX_TEXT = 12000;
const QUOTED = String.raw`(?:[rbfu]{0,2}"(?:\\.|[^"\\\n])*"?|[rbfu]{0,2}'(?:\\.|[^'\\\n])*'?|\\+"[^"\n]*"?|\\+'[^'\n]*'?|\x60[^\x60\n]+\x60)`;
const VALUE = String.raw`(?:${QUOTED}|[^\s,;"'\x60]+)`;
// A header value runs to the end of the line, or to the quote that closes the whole header; name="value" parameters stay inside it.
const HEADER = String.raw`(?:${QUOTED}|(?:=\\?"[^"\n]*"?|=\\?'[^'\n]*'?|[^\r\n"'\x60])+)`;
const CLOSE = String.raw`\\?["'\x60*]{0,3}\]?`;
const ASSIGN = String.raw`${CLOSE}\s*(?:[:=]{1,3}>?)\*{0,2}\s*`;
// Preserve only the established exact tests_pass boolean metric; ambiguous credential-like assignments are hidden.
const END = String.raw`(?=[\s,;)\]}]|$)`;
const PASS = String.raw`(?:(?<=[_-]|db|user|smtp|mail|root|admin|pg)pass(?![a-z])(?!(?<=\btests_pass)${CLOSE}\s*:\s*(?:true|false)${END})|(?<![a-z0-9_-])pass(?![a-z0-9_-]))`;
const NAME = String.raw`(?:password|passwd|passphrase|pwd|secret|api[_ -]?key|access[_ -]?key|private[_-]?key|${PASS}|token(?!s|[_-](?:count|limit|usage|budget|type)))`;
const KEY = String.raw`[a-z0-9_-]{0,64}${NAME}(?:[_-][a-z0-9_-]{0,32})?`;
const PRIVATE_HEADER = String.raw`x-[a-z0-9-]{0,64}(?:gateway|token|key|secret|auth)[a-z0-9-]{0,32}`;
// Only explicit noncredential PORT/NODE_ENV fallbacks and references are exempt below.
// Between two fields: one comma or line break. Overlapping whitespace here would be quadratic.
const NEXT = String.raw`[ \t]*(?:,\s*|\r?\n\s*)`;
const LIST = String.raw`[a-z0-9_-]{0,64}(?:tokens?|secrets|passwords|api[_-]?keys)`;
const CREDENTIAL = "[redacted credential]";
const REDACTIONS = [
  [/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  [/<(private|PRIVATE|context|developer|permissions)(?:\s[^>\n]{0,200})?>[\s\S]*?<\/\1>/g, "[redacted private text]"],
  [/\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/]+@/gi, "[redacted connection]@"],
  [new RegExp(String.raw`\b(?:set-)?cookie["']?\s*:\s*["']?[^\s=;"']{1,100}(?==)${HEADER}`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`\b(?:proxy-)?authorization${ASSIGN}${HEADER}`, "gi"), CREDENTIAL],
  // headers.set("Authorization", "Basic …"), setenv("API_KEY", "…")
  [new RegExp(String.raw`\(\s*["'\x60](?:(?:proxy-)?authorization|cookie|${PRIVATE_HEADER}|${KEY})["'\x60]\s*,\s*${VALUE}`, "gi"), "(" + CREDENTIAL],
  [new RegExp(String.raw`\b${PRIVATE_HEADER}${CLOSE}(?:\s*[:=]\s*|\s+)${VALUE}`, "gi"), CREDENTIAL],
  [/\bBearer\s+(?!tokens?\b)["'`]?[^\s,;"'`\\]+/gi, CREDENTIAL],
  // Secret-valued environment fallbacks, Kubernetes env entries and token lists.
  [new RegExp(String.raw`\bprocess\.env(?!(?:\.PORT|\.NODE_ENV)\s*(?:\|\||\?\?)\s*(?:[0-9]{1,5}|["'](?:development|production|test|staging)["'])${END})(?:\.[a-z_][a-z0-9_]*|\[\s*["'][a-z_][a-z0-9_]*["']\s*\])\s*(?:\|\||\?\?)\s*(?!\[redacted |process\.env\.\w{1,64}${END})${VALUE}`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`\bname${CLOSE}\s*:\s*["']?${KEY}["']?${NEXT}["']?value${CLOSE}\s*:\s*${VALUE}`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`\bvalue${CLOSE}\s*:\s*(?:"[^"\n]{0,512}"|'[^'\n]{0,512}'|[^\s,;"'\x60]{1,512})${NEXT}["']?name${CLOSE}\s*:\s*["']?${KEY}(?![a-z0-9])["']?`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`${LIST}${ASSIGN}\[[^\]]*(?:\]|$)`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`${LIST}${CLOSE}[ \t]*:[ \t]*(?:\r?\n[ \t]*-[ \t]+["']?[^\s"']+["']?[ \t]*(?=\r?\n|$))+`, "gi"), CREDENTIAL],
  // const password: string = "…"
  [new RegExp(String.raw`${KEY}\??\s*:\s*[a-z][a-z0-9_<>\[\]| .]{0,40}=\s*${VALUE}`, "gi"), CREDENTIAL],
  // Prefixed, camelCase, quoted and bracketed names: DB_PASSWORD=, "clientSecret": , env["API_KEY"] =
  [new RegExp(String.raw`${KEY}${ASSIGN}${VALUE}`, "gi"), CREDENTIAL],
  [new RegExp(String.raw`--(?!max-tokens?(?:\s+|=)\d+(?=\s|$))[a-z-]{0,32}(?:password|passphrase|secret|token|api-key)[a-z-]{0,32}\s+${VALUE}`, "gi"), CREDENTIAL],
  [/(^|\s)(?:-u|--user)[ =]["']?(?!\d+:\d+(?:\s|$))[^\s:"']+:[^\s"']+/g, "$1" + CREDENTIAL],
  [/\b(?:sk-[a-zA-Z0-9_-]{12,}|[sr]k_(?:live|test)_[a-zA-Z0-9]{12,}|whsec_[a-zA-Z0-9]{12,}|gh[pousr]_[a-zA-Z0-9_]{12,}|github_pat_[a-zA-Z0-9_]{12,}|glpat-[a-zA-Z0-9_-]{12,}|npm_[a-zA-Z0-9]{20,}|hf_[a-zA-Z0-9]{20,}|AIza[a-zA-Z0-9_-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[a-zA-Z0-9-]{12,}|xapp-[a-zA-Z0-9-]{12,})/g, "[redacted token]"],
  [/(?<![a-zA-Z0-9_-])eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[redacted token]"],
  [/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ""],
];
/** Conservative best-effort redaction, not a promise to identify every secret. */
export function cleanText(value) {
  if (typeof value !== "string") return "";
  if (/^\s*# AGENTS\.md instructions/i.test(value) || INJECTED.test(value) || WRAPPER.test(value)) return "";
  // The input is capped first so that unusual text cannot stall the server.
  return REDACTIONS.reduce((text, [pattern, label]) => text.replace(pattern, label), value.slice(0, MAX_INPUT)).slice(0, MAX_TEXT);
}
/** Codex logs imported from another agent carry tool calls and results as marked message text.
 * Everything from the first marker on is hidden: tool output can itself contain a closing marker. */
const IMPORTED_TOOL = /\[external_agent_tool_/;
function codexMessage(role, parts) {
  const kept = [];
  let tool = false;
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const at = part.search(IMPORTED_TOOL);
    if (at >= 0) tool = part.startsWith("[external_agent_tool_call", at);
    const text = cleanText(at < 0 ? part : part.slice(0, at));
    if (text.trim()) kept.push(at < 0 ? text : text.trimEnd());
    if (at >= 0) break; // later parts may still be tool output
  }
  return [...(kept.length ? [{ role, text: kept.join("\n\n").slice(0, 12000) }] : []), ...(tool ? [{ role: "activity", text: "Tool activity" }] : [])];
}
function visible(r, runtime, scope) {
  if (!r || typeof r !== "object") return [];
  if (runtime === "Claude") {
    if (!["user","assistant"].includes(r.type) || r.isMeta || r.isSidechain || r.isCompactSummary || r.toolUseResult ||
      !scope.match(r.cwd) || r.message?.role !== r.type) return [];
    const parts = typeof r.message.content === "string" ? [{type:"text", text:r.message.content}] : r.message.content;
    if (!Array.isArray(parts) || parts.some(p => p?.type === "tool_result")) return [];
    return parts.flatMap(p => p?.type === "text" ? [{role:r.type, text:cleanText(p.text)}] :
      p?.type === "tool_use" && r.type === "assistant" ? [{role:"activity", text:"Tool activity"}] : []);
  }
  if (r.type !== "event_msg") return [];
  const p = r.payload;
  // Newer Codex logs record messages only as completed items; every other item kind stays hidden.
  if (p?.type === "item_completed") {
    const role = { UserMessage: "user", AgentMessage: "assistant" }[p.item?.type];
    if (!role || !Array.isArray(p.item.content)) return [];
    return codexMessage(role, p.item.content.filter(c => /^text$/i.test(c?.type)).map(c => c.text));
  }
  if (p?.type !== "agent_message" && p?.type !== "user_message") return [];
  return codexMessage(p.type === "agent_message" ? "assistant" : "user", [p.message]);
}
async function openLog(c) {
  let handle;
  try {
    if (!plainDir(path.dirname(c.file)) || !fs.lstatSync(c.file).isFile()) return null;
    handle = await fs.promises.open(c.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (stat.isFile() && stat.nlink === 1 && stat.ino === c.inode && stat.dev === c.device) return { handle, stat };
  } catch { /* vanished or refused */ }
  await handle?.close().catch(() => {});
  return null;
}
/** The log's bytes in order. A compressed log that is cut off or corrupt yields what could be decoded. */
async function* logBytes(handle, c, state) {
  const source = handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 });
  if (!c.compressed) { try { yield* source; } finally { source.destroy(); } return; }
  const out = zlib.createZstdDecompress();
  source.on("error", e => out.destroy(e));
  source.pipe(out);
  let total = 0;
  try {
    for await (const chunk of out) {
      total += chunk.length;
      if (total > MAX_ZSTD_OUTPUT) { state.damaged = true; return; }
      yield chunk;
    }
  } catch (error) {
    if (!total) throw error;
    state.damaged = true;
  } finally { source.destroy(); out.destroy(); }
}
// These exact bytes never occur inside a JSON string (its quotes are escaped), only as a real value.
const CHANGE = ['"turn_context"', '"session_meta"'], TURN_END = ['"task_complete"', '"turn_complete"', '"turn_aborted"'];
const contexts = new Map();
/** Where a Codex log changes working directory, over the whole file: the change that governs a
 * message may be many pages before it. A change that cannot be read counts as another project. */
async function contextsOf(c) {
  const known = contexts.get(c.file);
  if (known?.stamp === c.stamp) return known;
  const log = await openLog(c);
  if (!log) return null;
  const changes = [], ends = [], state = { damaged: false };
  const scan = (data, base) => {
    const lines = new Set();
    for (const needle of [...CHANGE, ...TURN_END]) {
      for (let i = data.indexOf(needle); i >= 0;) {
        const begin = i ? data.lastIndexOf(10, i) + 1 : 0, stop = data.indexOf(10, i), end = stop < 0 ? data.length : stop;
        i = stop < 0 ? -1 : data.indexOf(needle, end);
        if (lines.has(begin)) continue;
        lines.add(begin);
        const line = data.subarray(begin, end), at = base + begin;
        let r;
        try { r = JSON.parse(line.toString("utf8")); } catch {
          if (CHANGE.some(n => line.includes(n))) changes.push({ at, cwd: null }); // cut off or joined lines
          continue;
        }
        const p = r?.payload;
        if (r?.type === "session_meta") {
          // A recognized record with absent/invalid cwd is a change to unknown scope,
          // not evidence that the last known project still owns subsequent messages.
          changes.push(typeof p?.cwd === "string"
            ? { at, cwd: p.cwd, meta: true, url: typeof p.git?.repository_url === "string" ? p.git.repository_url : null }
            : { at, cwd: null });
        } else if (r?.type === "turn_context") {
          changes.push({ at, cwd: typeof p?.cwd === "string" ? p.cwd : null, turn: typeof p?.turn_id === "string" ? p.turn_id : null });
        } else if (r?.type === "event_msg" && TURN_END.includes(JSON.stringify(p?.type))) ends.push(at);
      }
    }
  };
  // `base` is the offset of the first byte in `pending`, the chunks of a line that has not ended yet.
  let pending = [], held = 0, base = 0, long = null;
  const longPart = part => {
    const data = Buffer.concat([long.tail, part]);
    long.change ||= CHANGE.some(n => data.includes(n));
    long.tail = Buffer.from(data.subarray(-32));
  };
  try {
    for await (let chunk of logBytes(log.handle, c, state)) {
      if (long) {
        const newline = chunk.indexOf(10);
        longPart(newline < 0 ? chunk : chunk.subarray(0, newline));
        base += newline < 0 ? chunk.length : newline + 1;
        if (newline < 0) continue;
        if (long.change) changes.push({ at: long.at, cwd: null });
        long = null; chunk = chunk.subarray(newline + 1);
      }
      const last = chunk.lastIndexOf(10) + 1;
      if (last) {
        const data = pending.length ? Buffer.concat([...pending, chunk.subarray(0, last)]) : chunk.subarray(0, last);
        scan(data, base);
        base += data.length; pending = []; held = 0;
      }
      if (last < chunk.length) { pending.push(Buffer.from(chunk.subarray(last))); held += chunk.length - last; }
      if (held > MAX_CONTEXT_LINE) {
        long = { at: base, change: false, tail: Buffer.alloc(0) };
        longPart(Buffer.concat(pending));
        base += held; pending = []; held = 0;
      }
    }
    if (long?.change) changes.push({ at: long.at, cwd: null });
    scan(Buffer.concat(pending), base);
  } catch { return null; } finally { await log.handle.close().catch(() => {}); }
  changes.sort((a, b) => a.at - b.at); ends.sort((a, b) => a - b);
  // A repository address describes only the folder it was recorded with, never a later one.
  const urls = new Map(), turns = new Map();
  for (const change of changes) {
    if (change.meta) urls.set(change.cwd, change.url);
    else change.url = urls.get(change.cwd) ?? null;
    if (change.turn) turns.set(change.turn, [...(turns.get(change.turn) ?? []), change]);
  }
  const value = { stamp: c.stamp, changes, ends, turns, end: base + held, damaged: state.damaged };
  if (contexts.size >= 5000) contexts.clear();
  contexts.set(c.file, value);
  return value;
}
const firstAfter = (list, at, key = x => x) => {
  let low = 0, high = list.length;
  while (low < high) { const mid = (low + high) >> 1; if (key(list[mid]) > at) high = mid; else low = mid + 1; }
  return low;
};
/** Was the Codex message at `at` written in this project? */
function writtenHere(log, scope, at, turn, fromUser) {
  const ours = change => change.cwd !== null && !!scope.match(change.cwd, change.url);
  const next = firstAfter(log.changes, at, x => x.at), before = log.changes[next - 1], after = log.changes[next];
  if (before?.cwd === null) return false;
  const own = typeof turn === "string" ? log.turns.get(turn) : null;
  if (own) return own.every(ours);
  if (before && !ours(before)) return false;
  // Older versions write the prompt before its turn's folder. Without a turn ID, a prompt followed by
  // another project's folder in the same turn is left out.
  if (fromUser && after && !ours(after)) {
    const end = log.ends[firstAfter(log.ends, at)];
    if (end === undefined || end > after.at) return false;
  }
  return true;
}
/** Up to `size` bytes of the (decompressed) log ending at `before`, or at its end. */
async function windowOf(c, before, size) {
  const log = await openLog(c);
  if (!log) return null;
  try {
    if (!c.compressed) {
      const end = Math.min(before ?? log.stat.size, log.stat.size), start = Math.max(0, end - size);
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await log.handle.read(buffer, 0, buffer.length, start);
      return { buffer: buffer.subarray(0, bytesRead), start, eof: end >= log.stat.size };
    }
    const kept = [];
    let start = 0, end = 0;
    for await (const chunk of logBytes(log.handle, c, {})) {
      kept.push(chunk); end += chunk.length;
      while (kept.length > 1 && end - start - kept[0].length >= size) start += kept.shift().length;
      if (before !== null && end >= before) break;
    }
    const buffer = Buffer.concat(kept);
    return { buffer: before !== null && end > before ? buffer.subarray(0, Math.max(0, before - start)) : buffer, start, eof: false };
  } catch { return null; } finally { await log.handle.close().catch(() => {}); }
}
const sameMoment = (a, b) => a && b ? Math.abs(Date.parse(a) - Date.parse(b)) < 5000 : a === b;
/** Some Codex versions write one message in both formats, next to each other. Two messages in the
 * same format, or with a reply between them, are two messages. */
function isSecondFormat(event, form, timestamp, following) {
  for (const next of following.slice(0, 3)) {
    if (next.role !== event.role) return false;
    if (next.form !== form && next.text === event.text && sameMoment(next.timestamp, timestamp)) return true;
  }
  return false;
}
/** Newest page of visible messages, or the page that ends at byte offset `before`.
 * `from`/`to` are the offsets covered; `earlier` is the next `before`, or null at the start.
 * `elsewhere`: messages on this page were left out because they were written in another project. */
export async function readProjectSession(board, id, { home = os.homedir(), now = Date.now(), before = null, boards = [board] } = {}) {
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const { scope, rows } = candidates(board, sessionInventory({ home }), now, boards);
  const c = rows.find(row => row.id === id);
  if (!c) return null;
  const log = c.runtime === "Codex" ? await contextsOf(c) : null;
  if (c.runtime === "Codex" && !log) return null;
  let events = [], from = log ? Math.min(before ?? log.end, log.end) : before, to = null, elsewhere = false, lines = 0;
  const largest = c.compressed ? ZSTD_WINDOW : MAX_LINE;
  for (let turn = 0, size = c.compressed ? ZSTD_WINDOW : WINDOW; turn < (c.compressed ? 1 : MAX_WINDOWS);) {
    const chunk = await windowOf(c, from, size);
    if (!chunk) return null;
    const { buffer, start } = chunk, atEnd = chunk.eof || (log && from >= log.end);
    let end = buffer.length, full = false, grow = false;
    to ??= start + end;
    while (end > 0) {
      while (end > 1 && buffer[end - 1] === 10 && buffer[end - 2] === 10) end--; // blank lines
      const newline = end > 1 ? buffer.lastIndexOf(10, end - 2) : -1;
      if (newline < 0 && start > 0) {
        // Cut inside a line: read it whole next time, unless it alone fills the window.
        if (end < buffer.length) break;
        const whole = atEnd || buffer[end - 1] === 10; // otherwise the rest of a line already reported
        if (whole && size < largest) { grow = true; break; }
        if (whole && (!log || writtenHere(log, scope, start, null, true))) events = [{ role: "activity", text: "An entry here is too large to show.", timestamp: null, at: start, part: 0 }, ...events];
        end = 0;
        break;
      }
      if (++lines > MAX_LINES) { full = true; break; }
      const at = start + newline + 1;
      const [r] = records(buffer.subarray(newline + 1, end).toString("utf8").trim());
      const timestamp = typeof r?.timestamp === "string" && /^\d{4}-\d{2}-\d{2}T/.test(r.timestamp) ? r.timestamp.slice(0, 32) : null;
      const form = r?.payload?.type === "item_completed" ? "item" : "message";
      let found = visible(r, c.runtime, scope).filter(e => e.text.trim());
      if (log && found.length && !writtenHere(log, scope, at, r.payload.turn_id, found.some(e => e.role === "user"))) { found = []; elsewhere = true; }
      if (!log && (r?.type === "user" || r?.type === "assistant") && typeof r.cwd === "string" && !scope.match(r.cwd)) elsewhere = true;
      found = found.filter(e => !log || e.role === "activity" || !isSecondFormat(e, form, timestamp, events))
        .map((e, i) => ({ ...e, timestamp, at, part: i, form }));
      if (events.length && events.length + found.length > PAGE_EVENTS) { full = true; break; }
      events = [...found, ...events];
      end = newline + 1;
    }
    if (grow) { size = Math.min(size * 4, largest); continue; }
    turn++; size = c.compressed ? ZSTD_WINDOW : WINDOW;
    from = start + end;
    if (full || events.length || from <= 0) break;
  }
  return { session: metadata(c), events: events.map(({ form, ...e }) => e), from, to, earlier: from > 0 ? from : null, truncated: from > 0,
    elsewhere, damaged: !!log?.damaged };
}

// Observed process existence is distinct from transcript recency. Read only fixed-field
// current-user lsof cwd metadata, no command arguments, environment, signal or PTY.
export function parseAgentProcessSnapshot(text) {
  let pid = null, command = null;
  const result = [];
  for (const line of String(text).split("\n")) {
    if (line.startsWith("p")) { pid = /^p[1-9][0-9]{0,9}$/.test(line) ? Number(line.slice(1)) : null; command = null; }
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n") && pid && ["claude", "codex"].includes(command) && path.isAbsolute(line.slice(1))) {
      result.push({ pid, runtime: command === "claude" ? "Claude" : "Codex", cwd: line.slice(1) });
    }
  }
  return result.slice(0, 200);
}
export function observeAgentProcesses() {
  const executable = ["/usr/sbin/lsof", "/usr/bin/lsof"].find(p => fs.existsSync(p));
  if (!executable || typeof process.getuid !== "function") return { available: false, processes: [] };
  try {
    const result = spawnSync(executable, ["-nP", "-a", "-u", String(process.getuid()), "-c", "claude", "-c", "codex", "-d", "cwd", "-F", "pcn"], {
      encoding: "utf8", timeout: 2500, maxBuffer: 256 * 1024, shell: false,
    });
    // lsof exits one with no matching processes; stderr or execution failures are unknown.
    if (result.error || ![0, 1].includes(result.status) || result.stderr.trim()) return { available: false, processes: [] };
    return { available: true, processes: parseAgentProcessSnapshot(result.stdout) };
  } catch { return { available: false, processes: [] }; }
}
export function listProjectProcesses(board, snapshot, { home = os.homedir() } = {}) {
  const h = real(home);
  if (!snapshot?.available || !h) return [];
  const roots = projectRoots(board, h);
  const seen = new Set();
  return snapshot.processes.flatMap(row => {
    const cwd = typeof row.cwd === "string" ? real(row.cwd) : null;
    if (!roots.includes(cwd) || !Number.isSafeInteger(row.pid) || row.pid <= 0 || !["Claude", "Codex"].includes(row.runtime) || seen.has(row.pid)) return [];
    seen.add(row.pid);
    const ticket = path.basename(cwd).match(/(?:^|[-_])T[-_]?([0-9]{2,6})(?:[-_]|$)/i)?.[1];
    return [{ project: projectStamp(board), runtime: row.runtime, pid: row.pid, ticket: ticket ? "T-" + ticket : null, state: "observed" }];
  });
}
