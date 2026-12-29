import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { HttpError } from "./http.mjs";
import { cleanText, observeAgentProcesses, projectRoots } from "./sessions.mjs";

const hash=x=>createHash("sha256").update(x).digest("hex").slice(0,32);
const fail=(status,error)=>{throw new HttpError(status,{error})};
const real=p=>{try{return fs.realpathSync(p)}catch{return null}};
const LIMIT=256*1024, MAX_EVENTS=80, MAX_SESSIONS=8, TEXT_LIMIT=12000, RAW_LIMIT=24000;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function privateDir(p){try{fs.mkdirSync(p,{mode:0o700})}catch(e){if(e.code!=="EEXIST")throw e}const st=fs.lstatSync(p);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)||real(p)!==p)throw Error("Private directory unavailable");return p;}
function readMeta(f){try{const st=fs.lstatSync(f);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)||st.size>4096)return null;return JSON.parse(fs.readFileSync(f,"utf8"));}catch{return null}}
// A chunk can end inside a secret: hold back the unfinished last word (ASCII only, so unspaced scripts still stream),
// the whole word when it could be a credential or address, and everything after a private tag that is still open.
const PRIVATE_TAG=/<(private|PRIVATE|context|developer|permissions)(?=[\s>])/g;
function wholeWords(text){
  let n=text.length;while(n&&text.charCodeAt(n-1)>32&&text.charCodeAt(n-1)<127)n--;
  let word=text.length;while(word&&!/\s/.test(text[word-1]))word--;
  text=text.slice(0,text.length-word<=2000&&/[:=@]/.test(text.slice(word))?word:n); // longer runs are unspaced prose
  for(const m of text.matchAll(PRIVATE_TAG))if(!text.includes("</"+m[1]+">",m.index))return text.slice(0,m.index);
  return text;
}
function recoveryHelp(lock){
  const pid=readMeta(path.join(lock,"metadata.json"))?.pid,known=Number.isSafeInteger(pid)&&pid>1;
  return "This worktree is locked by a managed session this Hub does not control, usually because the Hub crashed. To recover: (1) If another Hub is running, stop the session there and skip the other steps. (2) "+
    (known?`In a terminal run: ps -p ${pid} -o pid,lstart,command. If it lists that Claude or Codex session, stop it with: kill ${pid} (if it is still listed after a few seconds: kill -9 ${pid}), and check again that it is gone. A different program means the session already ended; leave it alone.`:"No process ID was recorded, so confirm in your terminals and Activity Monitor that no Claude or Codex process is using this worktree.")+
    ` (3) Only then remove this one lock: rm -r ~/.maestro-managed-sessions/${path.basename(lock)} (4) Start a new session.`;
}
export function managedWorktrees(board,home=os.homedir()) {
  const canonical=real(path.dirname(board.capsuleDir));
  return projectRoots(board,real(home)).filter(cwd=>cwd!==canonical).flatMap(cwd=>{
    const label=path.basename(cwd),ticket=label.match(/(?:^|[-_])T[-_]?([0-9]{2,6})(?:[-_]|$)/i)?.[1];
    return ticket?[{id:hash(board.id+"\0"+cwd),label,ticket:"T-"+ticket,cwd}]:[];
  });
}
// Codex keeps many features on by default. These are switched off, then checked in its own feature list before launch.
const CODEX_OFF=["shell_tool","shell_snapshot","plugins","apps","hooks","browser_use","browser_use_external","browser_use_full_cdp_access","computer_use","in_app_browser","multi_agent","image_generation","view_image","sleep_tool","unified_exec"];
// Every feature must be confirmed off; unsupported Codex versions fail closed.
const codexSwitches=CODEX_OFF.flatMap(f=>["--disable",f]);
const CODEX_TALK=new Set(["userMessage","agentMessage","reasoning","plan","contextCompaction"]);
export function codexStillOn(list){
  const state=codexFeatureStates(list);
  return CODEX_OFF.filter(f=>state.get(f)!=="false");
}
function codexFeatureStates(list){
  return new Map(String(list).split("\n").map(l=>l.trim().split(/\s+/)).filter(w=>w.length>2).map(w=>[w[0],w.at(-1)]));
}
const readCodexFeatures=(cmd,env)=>execFileSync(cmd.file,[...codexSwitches,"features","list"],{cwd:cmd.cwd,env,encoding:"utf8",timeout:10000,maxBuffer:LIMIT,stdio:["ignore","pipe","ignore"]});
export function cliCommand(runtime,id,cwd,privateRoot,home=os.homedir()){
  if(runtime==="Claude")return {file:path.join(home,".local/bin/claude"),args:["--print","--input-format","stream-json","--output-format","stream-json","--verbose","--include-partial-messages","--session-id",id,"--restricted","--tools","","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',"--permission-mode","manual","--permission-prompts","none","--disable-slash-commands","--no-session-persistence"],cwd};
  if(runtime==="Codex"){
    const codeHome=privateDir(path.join(privateRoot,"codex-home"));
    for(const [file,where] of [[path.join(codeHome,"config.toml"),"~/.maestro-managed-sessions/codex-home/config.toml"],[path.join(cwd,".codex","config.toml"),".codex/config.toml in this worktree"]])
      if(fs.existsSync(file))fail(409,`Managed Codex does not start with custom settings. Review ${where}, then move it away or use native Codex.`);
    return {file:"/opt/homebrew/bin/codex",args:["app-server","--listen","stdio://",...codexSwitches,"-c","mcp_servers={}","-c","web_search=\"disabled\"","-c","sandbox_mode=\"read-only\"","-c","approval_policy=\"never\""],cwd,env:{CODEX_HOME:codeHome}};
  }
  throw Error("Unsupported runtime");
}
export class ManagedCli {
  constructor({board,worktree,runtime,id,child,onState=()=>{}}) {
    Object.assign(this,{board,worktree,runtime,id,child,onState});
    this.state=runtime==="Claude"?"ready":"starting";this.events=[];this.sequence=0;this.buffer="";this.decoder=new StringDecoder("utf8");this.pending=new Map();this.threadId=null;this.turnId=null;this.requestId=0;this.streaming=false;this.raw="";this.error=null;this.exited=false;
    child.stdout.on("data",b=>this.receive(b));child.stderr.resume();child.stdin.on("error",()=>{if(this.state!=="stopping"&&!this.exited)this.protocolFailure("CLI input closed.");});
    child.on("error",()=>{this.finish("failed","CLI could not start. Check installed CLI and authentication.");});
    child.on("close",code=>{this.exited=true;clearTimeout(this.timer);clearTimeout(this.deadline);this.finish(this.state==="stopping"?"stopped":this.state==="failed"?"failed":code===0?"stopped":"failed",this.error);});
    if(runtime==="Codex"){this.arm(30000);this.rpc("initialize",{clientInfo:{name:"maestro-managed",version:"0.1.12"}}, "initialize");}
  }
  info(){return {id:this.id,runtime:this.runtime,worktree:{id:this.worktree.id,label:this.worktree.label,ticket:this.worktree.ticket},state:this.state,providerSessionId:this.runtime==="Claude"?this.id:this.threadId,events:this.events.filter(e=>e.text||e.cut),error:this.error};}
  set(state,error=null){if(state!=="running")this.raw="";this.state=state;this.error=error;try{this.onState(this);}catch{this.state="failed";this.error="Private lifecycle audit unavailable; CLI stopped.";if(!this.exited)this.child.kill("SIGTERM");}}
  finish(state,error=null){this.set(state,error);}
  write(value){if(this.exited||!this.child.stdin.writable)throw Error("CLI unavailable");this.child.stdin.write(JSON.stringify(value)+"\n");}
  rpc(method,params,kind){const id=++this.requestId;this.pending.set(id,kind);this.write({jsonrpc:"2.0",id,method,params});}
  event(role,text,append=false){
    if(typeof text!=="string"||!text)return;
    let last=this.events.at(-1);
    if(!append||last?.role!==role||!last.streaming){
      if(!append&&!cleanText(text).trim())return;
      last={id:++this.sequence,role,text:"",streaming:append,cut:false};this.raw="";
      this.events.push(last);this.events=this.events.slice(-MAX_EVENTS);
    }
    if(this.raw.length>RAW_LIMIT)return;
    this.raw=(this.raw+text).slice(0,RAW_LIMIT+1);this.show(last,!append);
  }
  // Redacts the whole raw message every time; the raw text itself stays in memory and never reaches an event.
  show(event,complete){
    const over=this.raw.length>RAW_LIMIT,raw=complete&&!over?this.raw:wholeWords(this.raw),safe=cleanText(raw);
    event.text=safe.slice(0,TEXT_LIMIT);event.cut=over||(safe.length>=TEXT_LIMIT&&safe!==raw);
  }
  stop(){if(this.exited||this.state==="stopping")return;clearTimeout(this.timer);clearTimeout(this.deadline);this.set("stopping");this.child.stdin.end();this.child.kill("SIGTERM");this.timer=setTimeout(()=>{if(!this.exited)this.child.kill("SIGKILL");},3000);this.timer.unref?.();}
  protocolFailure(message){this.error=message;this.set("failed",message);clearTimeout(this.deadline);clearTimeout(this.timer);if(!this.exited){this.child.kill("SIGTERM");this.timer=setTimeout(()=>{if(!this.exited)this.child.kill("SIGKILL");},3000);this.timer.unref?.();}}
  prompt(text){
    if(this.state!=="ready") fail(409,"Session is not ready for another prompt.");
    if(typeof text!=="string"||!text.trim()||text.length>16000||text.includes("\0")||/^\s*\//.test(text))fail(400,"Enter a plain text prompt (1–16000 characters; no CLI slash commands).");
    this.streaming=false;this.turnId=null;this.event("user",text);this.set("running");this.arm(15*60*1000);
    try {
      if(this.runtime==="Claude")this.write({type:"user",message:{role:"user",content:[{type:"text",text}]},parent_tool_use_id:null,session_id:this.id});
      else this.rpc("turn/start",{threadId:this.threadId,input:[{type:"text",text}],cwd:this.worktree.cwd,approvalPolicy:"never",sandboxPolicy:{type:"readOnly",networkAccess:false}},"turn");
    }catch{this.protocolFailure("Prompt could not be delivered to the CLI.");}
  }
  arm(ms){clearTimeout(this.deadline);this.deadline=setTimeout(()=>this.protocolFailure("Managed CLI timed out. Use native CLI to investigate."),ms);this.deadline.unref?.();}
  completed(){clearTimeout(this.deadline);const last=this.events.at(-1);if(last?.role==="assistant"&&last.streaming)this.show(last,true);if(last)last.streaming=false;this.set("ready");}
  receive(b){
    this.buffer+=this.decoder.write(b);
    if(this.buffer.length>LIMIT){this.protocolFailure("CLI output exceeded the safe message limit.");this.buffer="";return;}
    let n;while((n=this.buffer.indexOf("\n"))>=0){const line=this.buffer.slice(0,n);this.buffer=this.buffer.slice(n+1);try{this.handle(JSON.parse(line));}catch{this.protocolFailure("CLI protocol could not be verified.");break;}}
  }
  handle(m){
    if(["failed","stopped","stopping"].includes(this.state))return;
    if(this.runtime==="Claude"){
      if(m.session_id && m.session_id!==this.id)return this.protocolFailure("Claude session identity mismatch.");
      if(m.type==="control_request"){this.event("activity","Permission required; this prompt-only session does not approve tools.");return this.protocolFailure("Claude permission request denied; open native CLI for approval.");}
      // Prompt-only: an announced tool, or any use of one, ends the session.
      const block=m.type==="stream_event"&&m.event?.type==="content_block_start"?[m.event.content_block]:m.type==="assistant"&&Array.isArray(m.message?.content)?m.message.content:[];
      if((m.type==="system"&&m.subtype==="init"&&Array.isArray(m.tools)&&m.tools.length)||block.some(p=>/tool_use$/.test(p?.type))){this.event("activity","Claude offered or used a tool; managed sessions are prompt-only.");return this.protocolFailure("Claude did not stay prompt-only, so the session was ended. Use native Claude.");}
      if(this.state!=="running")return;
      if(m.type==="stream_event"&&m.event?.type==="content_block_delta"&&m.event.delta?.type==="text_delta"){this.streaming=true;this.event("assistant",m.event.delta.text,true);}
      else if(m.type==="assistant"&&!this.streaming){for(const part of m.message?.content??[])if(part.type==="text")this.event("assistant",part.text,true);}
      else if(m.type==="result"){if(m.session_id!==this.id)return this.protocolFailure("Claude session identity was not confirmed.");if(m.is_error||m.subtype!=="success"){this.event("activity","Claude reported a failed or denied turn.");return this.protocolFailure("Claude could not finish the turn. Check native CLI.");}this.completed();}
      return;
    }
    if(m.method&&m.id!==undefined){this.event("activity","Provider requested an approval or input; no automatic authorization.");return this.protocolFailure("Codex permission or input request denied; use native CLI.");}
    if(m.id!==undefined&&!m.method){
      const kind=this.pending.get(m.id);this.pending.delete(m.id);
      if(!kind)return this.protocolFailure("Unexpected Codex response.");
      if(m.error)return this.protocolFailure("Codex rejected the request; check CLI configuration or sign-in.");
      if(kind==="initialize"){this.write({jsonrpc:"2.0",method:"initialized"});this.rpc("thread/start",{cwd:this.worktree.cwd,approvalPolicy:"never",sandbox:"read-only",ephemeral:true,config:{...Object.fromEntries(CODEX_OFF.map(f=>["features."+f,false])),mcp_servers:{},web_search:"disabled"}},"thread");}
      if(kind==="thread"){
        const r=m.result;
        if(!r?.thread?.id||r.cwd!==this.worktree.cwd||r.approvalPolicy!=="never"||r.sandbox?.type!=="readOnly"||r.sandbox?.networkAccess===true)return this.protocolFailure("Codex did not confirm the fixed read-only policy and worktree.");
        this.threadId=r.thread.id;clearTimeout(this.deadline);this.set("ready");
      }
      if(kind==="turn"){const id=m.result?.turn?.id;if(!id||(this.turnId&&this.turnId!==id))return this.protocolFailure("Codex turn identity mismatch.");this.turnId=id;}
      return;
    }
    const p=m.params??{};
    // Prompt-only: a connector starting, or any item that is not conversation, ends the session.
    if(m.method?.startsWith("mcpServer/"))return this.protocolFailure("Codex started a connector, which managed sessions do not allow. Use native Codex.");
    if(/^item\/(?:started|completed)$/.test(m.method)&&!CODEX_TALK.has(p.item?.type)){this.event("activity","Codex tried to use a tool; managed sessions are prompt-only.");return this.protocolFailure("Codex tried to use a tool, so the session was ended. Use native Codex.");}
    if(this.state!=="running"||p.threadId!==this.threadId)return;
    if(m.method==="turn/started"){if(this.turnId&&this.turnId!==p.turn?.id)return this.protocolFailure("Codex turn identity mismatch.");this.turnId=p.turn?.id;return;}
    if(m.method==="item/agentMessage/delta"&&p.turnId===this.turnId){this.streaming=true;this.event("assistant",p.delta,true);}
    if(m.method==="turn/completed"&&p.turn?.id===this.turnId){if(p.turn.status!=="completed")return this.protocolFailure("Codex turn ended without completion.");this.completed();}
  }
}
export class ManagedSessions {
  constructor({home=os.homedir(),spawnImpl=spawn,observe=observeAgentProcesses,codexFeatures=readCodexFeatures}={}){this.home=real(home);this.spawn=spawnImpl;this.observe=observe;this.codexFeatures=codexFeatures;this.sessions=new Map();this.closing=false;}
  // A parked or removed project is no longer reachable from the page, so its CLIs must not keep running.
  // A registry file that is missing for a moment (drive, editor) says nothing about its projects.
  stopInactive({mode,registryPath,boards:all}){
    if(mode==="registry"&&!fs.existsSync(registryPath))return;
    const boards=all.filter(b=>b.status==="active");
    for(const s of this.sessions.values())if(!s.exited&&!boards.some(b=>b.id===s.board.id&&b.capsuleDir===s.board.capsuleDir))s.stop();
  }
  stopAll(){for(const s of this.sessions.values())if(!s.exited)s.stop();}
  // Resolves once every CLI has closed and released its lock; stop() escalates to SIGKILL after 3 s.
  async shutdown(ms=6000){
    this.closing=true;let timer;
    const closed=[...this.sessions.values()].filter(s=>!s.exited).map(s=>new Promise(r=>s.child.once("close",r)));
    this.stopAll();
    await Promise.race([Promise.all(closed),new Promise(r=>{timer=setTimeout(r,ms);})]);clearTimeout(timer);
  }
  list(board){
    const worktrees=managedWorktrees(board,this.home), sessions=[...this.sessions.values()].filter(s=>s.board.id===board.id&&s.board.capsuleDir===board.capsuleDir).map(s=>s.info());
    const root=path.join(this.home,".maestro-managed-sessions"), audit=path.join(root,"audit");
    if(fs.existsSync(root)&&fs.existsSync(audit)){
      privateDir(root);privateDir(audit);
      for(const name of fs.readdirSync(audit).filter(n=>UUID.test(n.slice(0,-5))&&n.endsWith(".json")).slice(0,128)){
        try{
          const m=readMeta(path.join(audit,name)), w=worktrees.find(x=>x.id===m.worktreeId);
          if(m.projectId!==board.id||!w||m.id!==name.slice(0,-5)||this.sessions.has(m.id))continue;
          const {cwd,...publicWorktree}=w, lock=path.join(root,hash(cwd)+".lock");
          // Only the session named in the lock is affected; without a readable name, any that never recorded a clean stop.
          const owner=readMeta(path.join(lock,"metadata.json"))?.id, stale=fs.existsSync(lock)&&(owner?owner===m.id:m.state!=="stopped");
          sessions.push({id:m.id,runtime:m.runtime,worktree:publicWorktree,state:stale?"recovery-required":"stopped",events:[],error:stale?recoveryHelp(lock):"Earlier managed session; it is not reattached after a Hub restart."});
        }catch{/* unreadable metadata is omitted */}
      }
    }
    return {worktrees:worktrees.map(({cwd,...w})=>w),sessions};
  }
  get(board,id,forPrompt=false){const s=this.sessions.get(id);if(!UUID.test(id)||!s||s.board.id!==board.id||s.board.capsuleDir!==board.capsuleDir)fail(404,"Managed session not found.");if(forPrompt&&!managedWorktrees(board,this.home).some(w=>w.id===s.worktree.id&&w.cwd===s.worktree.cwd))fail(409,"The registered worktree changed. Stop the managed session.");return s;}
  start(board,runtime,worktreeId){
    if(this.closing)fail(503,"The Hub is shutting down or restarting. Try again after it is back.");
    if(!["Claude","Codex"].includes(runtime))fail(400,"Unsupported CLI.");
    const w=managedWorktrees(board,this.home).find(w=>w.id===worktreeId);if(!w)fail(404,"Registered ticket worktree not found.");
    for(const [oldId,s] of this.sessions)if(s.exited&&this.sessions.size>=MAX_SESSIONS)this.sessions.delete(oldId);
    if(this.sessions.size>=MAX_SESSIONS)fail(409,"Managed session limit reached.");
    const root=path.join(this.home,".maestro-managed-sessions"), lock=path.join(root,hash(w.cwd)+".lock");
    const locked=()=>fail(409,[...this.sessions.values()].some(s=>!s.exited&&s.worktree.cwd===w.cwd)?"This worktree already has a managed session. Stop it before starting another.":recoveryHelp(lock));
    if(fs.existsSync(lock))locked(); // before the process check, so a surviving CLI still gets the recovery steps
    const obs=this.observe();if(!obs.available||obs.processes.length>=200)fail(409,"Cannot determine active CLI processes; launch refused.");
    if(obs.processes.some(p=>{const cwd=real(p.cwd);return cwd===w.cwd||cwd?.startsWith(w.cwd+path.sep);}))fail(409,"A CLI already owns this worktree.");
    privateDir(root);const audit=privateDir(path.join(root,"audit")); // before the lock, so a bad folder leaves none
    try{fs.mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==="EEXIST")locked();throw e;}
    const id=randomUUID();let child;
    if(fs.readdirSync(audit).filter(n=>n.endsWith(".json")).length>=128){fs.rmdirSync(lock);fail(409,"Managed audit limit reached; review the private metadata before starting more sessions.");}
    try{
      const cmd=cliCommand(runtime,id,w.cwd,root,this.home);
      if(!fs.existsSync(cmd.file))fail(409,"CLI is not installed at the fixed local path.");
      const env={HOME:this.home,USER:process.env.USER??"",LOGNAME:process.env.LOGNAME??"",PATH:"/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",TMPDIR:os.tmpdir(),LANG:"en_US.UTF-8",...cmd.env};
      if(runtime==="Codex"){
        let on;try{on=codexStillOn(this.codexFeatures(cmd,env));}catch{fail(409,"Codex features could not be checked, so it was not started. Check that the installed Codex version is supported.");}
        if(on.length)fail(409,"Codex was not started: this version does not confirm these features are off: "+on.join(", ")+".");
      }
      child=this.spawn(cmd.file,cmd.args,{cwd:w.cwd,env,shell:false,stdio:["pipe","pipe","pipe"]});
      const record=state=>{const meta={id,runtime,worktreeId:w.id,projectId:board.id,pid:child.pid??null,state,time:new Date().toISOString()};const tmp=path.join(lock,randomUUID()+".tmp");fs.writeFileSync(tmp,JSON.stringify(meta),{mode:0o600,flag:"wx"});fs.renameSync(tmp,path.join(lock,"metadata.json"));const auditTmp=path.join(audit,randomUUID()+".tmp");fs.writeFileSync(auditTmp,JSON.stringify(meta),{mode:0o600,flag:"wx"});fs.renameSync(auditTmp,path.join(audit,id+".json"));};
      const session=new ManagedCli({board,worktree:w,runtime,id,child,onState:s=>record(s.state)});
      this.sessions.set(id,session);record(session.state);
      child.once("close",()=>{try{fs.unlinkSync(path.join(lock,"metadata.json"));fs.rmdirSync(lock);}catch{/* fail closed */}});
      return session.info();
    }catch(e){if(child)child.kill("SIGTERM");else fs.rmdirSync(lock);throw e;}
  }
}
