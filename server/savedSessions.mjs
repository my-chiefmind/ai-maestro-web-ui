/** Local owner-private snapshots; no repository files or raw session logs are written. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { HttpError } from "./http.mjs";
import { cleanText, readProjectSession } from "./sessions.mjs";

const ID = /^[a-f0-9]{32}-[a-f0-9]{16}$/;
const CID = /^[a-f0-9]{16}$/;
const MAX_COPIES = 100, MAX_COMMENTS = 200, MAX_BYTES = 4 * 1024 * 1024;
const digest = value => createHash("sha256").update(value).digest("hex");
const revision = () => "sha256:" + randomBytes(32).toString("hex");
const fail = (status, code, error, extra = {}) => { throw new HttpError(status, { code, error, ...extra }); };
const missing = () => fail(404, "saved-not-found", "Saved copy or comment not found.");
const invalid = () => fail(500, "saved-invalid", "Private saved storage could not be read safely.");
function privateDir(dir, create) {
  try {
    if (create) try { fs.mkdirSync(dir, { mode: 0o700 }); } catch(e) { if (e.code !== "EEXIST") throw e; }
    const s = fs.lstatSync(dir);
    if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077) || fs.realpathSync(dir) !== dir) invalid();
    return dir;
  } catch(e) { if (!create && e.code === "ENOENT") return null; if (e instanceof HttpError) throw e; invalid(); }
}
function directory(board, create = false) {
  let home, project;
  try { home = fs.realpathSync(os.homedir()); project = fs.realpathSync(path.dirname(board.capsuleDir)); } catch { invalid(); }
  const root = path.join(home, ".maestro-saved-sessions");
  if (root === project || root.startsWith(project + path.sep) || project.startsWith(root + path.sep)) invalid();
  if (!privateDir(root, create)) return null;
  return privateDir(path.join(root, digest(board.id + "\0" + project)), create);
}
function listIds(dir) { return dir ? fs.readdirSync(dir).filter(n => n.endsWith(".json") && ID.test(n.slice(0,-5))).map(n=>n.slice(0,-5)) : []; }
function load(dir, id) {
  if (!dir || !ID.test(id)) missing();
  let fd;
  try {
    fd = fs.openSync(path.join(dir,id+".json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || st.mode & 0o077 || st.size > MAX_BYTES) invalid();
    const bytes = Buffer.alloc(st.size);
    if (fs.readSync(fd, bytes, 0, st.size, 0) !== st.size) invalid();
    const v = JSON.parse(bytes.toString("utf8"));
    if (v.schema !== 1 || v.id !== id || !Array.isArray(v.events) || v.events.length > 80 || !Array.isArray(v.comments) || v.comments.length > MAX_COMMENTS || !/^sha256:[a-f0-9]{64}$/.test(v.version) || v.session?.id !== id.slice(0,32)) invalid();
    return v;
  } catch(e) { if (e.code === "ENOENT") missing(); if (e instanceof HttpError) throw e; invalid(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
const syncDir = dir => { const fd=fs.openSync(dir,fs.constants.O_RDONLY); try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);} };
function write(dir, v) {
  const bytes = Buffer.from(JSON.stringify(v));
  if (bytes.length > MAX_BYTES) fail(413,"saved-limit","Saved copy exceeds the private storage limit.");
  const tmp = path.join(dir, ".tmp-" + randomBytes(16).toString("hex"));
  let fd;
  try {
    fd=fs.openSync(tmp, "wx", 0o600); fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
    fs.renameSync(tmp,path.join(dir,v.id+".json")); syncDir(dir);
  } finally { if (fd !== undefined) fs.closeSync(fd); try {fs.unlinkSync(tmp);}catch(e){if(e.code!=="ENOENT")throw e;} }
}
function locked(board, fn) {
  const dir = directory(board,true), lock = path.join(dir,".write-lock");
  // A separate process cannot overwrite another writer. A stale lock fails closed
  // until the owner can establish that no writer is active.
  try { fs.mkdirSync(lock,{mode:0o700}); }
  catch(e) { if (e.code==="EEXIST") fail(423,"saved-busy","The private project store is busy. Try again later. If it persists, stop all Maestro writers and have the owner verify the stale private-store write lock before removing only that lock."); throw e; }
  try { return fn(dir); } finally { fs.rmdirSync(lock); }
}
const project = b => ({id:b.id,name:b.name,label:b.label});
const publicCopy = (b, v) => ({id:v.id,project:project(b),session:v.session,events:v.events,truncated:v.truncated,elsewhere:v.elsewhere===true,damaged:v.damaged===true,savedAt:v.savedAt,version:v.version,comments:v.comments});
const row = (b,v) => ({id:v.id,project:project(b),sessionId:v.session.id,runtime:v.session.runtime,model:v.session.model,ticket:v.session.ticket,lastActivity:v.session.lastActivity,savedAt:v.savedAt,eventCount:v.events.length,commentCount:v.comments.length,version:v.version});
export function listSaved(board) {
  const dir=directory(board), saved=[]; let unreadable=0;
  for(const id of listIds(dir).slice(0,MAX_COPIES)) try {saved.push(row(board,load(dir,id)));} catch {unreadable++;}
  return {saved:saved.sort((a,b)=>b.savedAt.localeCompare(a.savedAt)||a.id.localeCompare(b.id)),unreadable};
}
export function readSaved(board,id) { return publicCopy(board,load(directory(board),id)); }
// Personal locations only: home, temporary and external-volume paths, also behind editor links and Vite's /@fs.
const PREFIX = String.raw`(?:(?:file|vscode|vscode-insiders|vscode-remote|cursor|zed):\/\/[^\s/]*(?:\/(?:ssh-remote|wsl|dev-container|attached-container)[^\s/]*)?)?(?:\/@fs)?(?:\/System\/Volumes\/Data|\/mnt\/[a-z])?`;
const PERSONAL = String.raw`${PREFIX}(?:~|\/(?:[Uu]sers|home|root|[Vv]olumes|private|tmp|var\/(?:folders|root))|[A-Za-z]:[\\/]+[Uu]sers)[\\/]`;
// Balanced brackets, escaped spaces and "My Docs/" stay inside a path; other spaces end it.
const REST = String.raw`(?:\\ |\([^\s()]*\)|\[[^\s\[\]]*\]| [A-Z][\w.-]*(?=[\\/])|[^\s"'\x60<>|),;:\]])*`;
// Source folders whose own "Users" subfolder is project text, such as src/Users/List.tsx.
const SOURCE = String.raw`(?:^|[\s"'\x60(\[=,])(?:\.\/|@\/)?(?:src|apps?|lib|packages|components|pages|views|features|modules|tests?|ui|client|server|frontend|backend|web)(?:\/(?!\.\.)[\w@.-]{1,64}){0,12}`;
const PATHS = [
  [new RegExp(String.raw`(["'\x60])${PERSONAL}[^\n]*?\1`, "g"), "$1[hidden path]$1"],
  [new RegExp(String.raw`(?:(?<![\w/.~-])|(?<=(?:^|\s)-[A-Za-z]))${PERSONAL}${REST}`, "g"), "[hidden path]"],
  // A capital /Users/ is a macOS home wherever it appears; lowercase /users/ inside a URL is a web route.
  [new RegExp(String.raw`(?<!${SOURCE})(?:\/@fs\/?)?\/Users\/${REST}`, "g"), "[hidden path]"],
  // Other personal folders only through Vite's explicit file access.
  [new RegExp(String.raw`\/@fs\/+(?:[A-Za-z]:\/+)?(?:[Uu]sers|home|root|[Vv]olumes|private|tmp|var\/(?:folders|root))\/${REST}`, "g"), "[hidden path]"],
  // Claude names its log folders after the path: -Users-someone-project
  [/(?<![\w-])-(?:Users|home|Volumes|private)-[\w.-]+/g, "[hidden path]"],
];
export function hidePaths(value) {
  return PATHS.reduce((text, [pattern, label]) => text.replace(pattern, label), value).slice(0, 12000);
}
export async function saveCopy(board, sessionId, boards = [board]) {
  if (typeof sessionId!=="string" || !/^[a-f0-9]{32}$/.test(sessionId)) missing();
  const d=await readProjectSession(board,sessionId,{boards});
  if(!d) missing();
  const events=d.events.filter(e=>e.role==="user"||e.role==="assistant"||e.role==="activity").map(e=>({role:e.role,text:hidePaths(cleanText(e.text)),timestamp:e.timestamp})).filter(e=>e.text.trim()).slice(-80);
  if(!events.length) fail(422,"nothing-to-save","This session has no visible messages to save.");
  // The displayed safe event content determines identity; edits to comments never create another copy.
  const id=sessionId+"-"+digest(JSON.stringify(events)).slice(0,16);
  const {project: _project,...session}=d.session;
  return locked(board,dir=>{
    if(listIds(dir).includes(id)) return {created:false,saved:row(board,load(dir,id))};
    if(listIds(dir).length>=MAX_COPIES) fail(409,"saved-limit","Private saved copy limit reached.");
    const v={schema:1,id,session,events,truncated:d.truncated,elsewhere:d.elsewhere,damaged:d.damaged,savedAt:new Date().toISOString(),version:revision(),comments:[]};
    write(dir,v);return {created:true,saved:row(board,v)};
  });
}
function conflict(v, expected) {
  if(typeof expected!=="string" || !/^sha256:[a-f0-9]{64}$/.test(expected)) fail(400,"saved-invalid","A valid expected revision is required.");
  if(v.version!==expected) fail(409,"saved-conflict","Saved copy changed elsewhere.",{expected,actual:v.version,saved:{version:v.version,comments:v.comments}});
}
function text(value) {
  if(typeof value!=="string" || value.length>4000 || !value.trim()) fail(400,"saved-invalid","Comment must be 1–4000 characters.");
  const safe=cleanText(value);
  if(!safe.trim()) fail(400,"saved-invalid","Comment contains no safe visible text.");
  return safe;
}
export function mutateSaved(board,id,operation,body,cid) {
  return locked(board,dir=>{
    const v=load(dir,id); conflict(v,body.expectVersion);
    if(operation==="delete-copy"){fs.unlinkSync(path.join(dir,id+".json"));syncDir(dir);return {deleted:true};}
    let comment;
    if(operation==="add"){
      if(body.event!==null && (!Number.isInteger(body.event)||body.event<0||body.event>=v.events.length)) fail(400,"saved-invalid","Message target is not in this saved copy.");
      if(v.comments.length>=MAX_COMMENTS) fail(409,"saved-limit","Comment limit reached.");
      comment={id:randomBytes(8).toString("hex"),event:body.event,text:text(body.text),createdAt:new Date().toISOString(),updatedAt:null};
      v.comments.push(comment);
    }else{
      const index=v.comments.findIndex(c=>CID.test(cid)&&c.id===cid);
      if(index<0) missing();
      if(operation==="edit"){v.comments[index].text=text(body.text);v.comments[index].updatedAt=new Date().toISOString();}
      else if(operation==="delete-comment")v.comments.splice(index,1);
      else throw Error("Unknown saved operation");
    }
    v.version=revision();write(dir,v);return {...(comment?{id:comment.id}:{}),version:v.version,comments:v.comments};
  });
}
