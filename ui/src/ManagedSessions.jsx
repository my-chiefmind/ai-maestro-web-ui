import {useEffect,useState,useRef} from "react";
import {api} from "./api.js";
import {Text} from "./SessionText.jsx";
import {Notice} from "./Window.jsx";

export function ManagedSessions({scopeId}){
  const [data,setData]=useState({worktrees:[],sessions:[]}),[runtime,setRuntime]=useState("Claude"),[worktree,setWorktree]=useState(""),[selected,setSelected]=useState(""),[draft,setDraft]=useState(""),[error,setError]=useState(""),[actionError,setActionError]=useState(""),[busy,setBusy]=useState(false);
  const pending=useRef(false);
  const load=async()=>{try{setData(await api.managedSessions(scopeId));setError("");}catch(e){setData({worktrees:[],sessions:[]});setError(e.message);}};
  useEffect(()=>{let live=true;setActionError("");const refresh=async()=>{if(pending.current)return;try{const payload=await api.managedSessions(scopeId);if(live&&!pending.current){setData(payload);setError("");}}catch(e){if(live){setData({worktrees:[],sessions:[]});setError(e.message);}}};refresh();const timer=setInterval(refresh,1000);return()=>{live=false;clearInterval(timer);};},[scopeId]);
  const current=data.sessions.find(s=>s.id===selected);
  const run=async(fn)=>{if(pending.current)return;pending.current=true;setBusy(true);setActionError("");try{await fn();await load();}catch(e){setActionError(e.message);}finally{pending.current=false;setBusy(false);}};
  return <section className="pad" aria-label="Managed CLI prompts" style={{overflowWrap:"anywhere"}}>
    <h2>Managed prompts / <bdi lang="fa" dir="rtl">گفتگوی مدیریت‌شده</bdi></h2>
    <p>Start a new private prompt-only session on a registered ticket worktree. Observed or historical sessions cannot accept input. Tools and writes requiring approval are not enabled; continue in native CLI for those actions.</p>
    <div className="toolbar session-filters">
      <label>Runtime <select value={runtime} onChange={e=>setRuntime(e.target.value)}><option>Claude</option><option>Codex</option></select></label>
      <label>Ticket worktree <select value={worktree} onChange={e=>setWorktree(e.target.value)}><option value="">Select ticket</option>{data.worktrees.map(w=><option key={w.id} value={w.id}>{w.ticket} · {w.label}</option>)}</select></label>
      <button type="button" className="btn" disabled={busy||!worktree} onClick={()=>run(async()=>{const result=await api.startManaged(scopeId,runtime,worktree);setSelected(result.id);})}>Start managed session</button>
    </div>
    {actionError&&<div><Notice lines={[actionError]} tone="warn"/><button type="button" className="btn" style={{margin:"8px 16px 0"}} onClick={()=>setActionError("")}>Dismiss</button></div>}
    {error&&error!==actionError&&<Notice lines={[error]} tone="warn"/>}
    <div className="session-grid"><div className="session-list" aria-label="Managed sessions">
      {data.sessions.map(s=><button className="session-row" type="button" key={s.id} aria-pressed={selected===s.id} onClick={()=>{setActionError("");setSelected(s.id);setDraft("");}}><bdi>{s.runtime} · {s.worktree.ticket}</bdi><span>{s.state}</span></button>)}
      {!data.sessions.length&&<p>No managed sessions. Starting is explicit; existing agents are untouched.</p>}
    </div><section className="session-detail" aria-label="Managed conversation">
      {current&&<><header><strong>{current.runtime} · {current.worktree.label}</strong> <span className="version">{current.state}</span>
        <button type="button" className="btn" disabled={busy||["stopped","failed","stopping","recovery-required"].includes(current.state)} onClick={()=>run(()=>api.stopManaged(scopeId,current.id))}>Stop managed session</button></header>
        {current.error&&<Notice lines={[current.error]} tone="warn"/>}
        {current.events.map(e=><article key={e.id} className={"session-message "+e.role}><div className="session-message-meta">{e.role==="user"?"You":e.role==="assistant"?"Agent":"Activity"}</div><Text text={e.text}/>{e.cut&&<p className="muted">Part of this reply is not shown: it passed the display limit or was held back for privacy.</p>}</article>)}
        <form className="pad" onSubmit={e=>{e.preventDefault();if(current.state==="ready"&&draft.trim())run(async()=>{await api.promptManaged(scopeId,current.id,draft);setDraft("");});}}>
          <label htmlFor="managed-prompt">Prompt (text only)</label><textarea id="managed-prompt" dir="auto" value={draft} maxLength={16000} rows={4} style={{width:"100%"}} onChange={e=>setDraft(e.target.value)}/>
          <button type="submit" className="btn btn-primary" disabled={busy||current.state!=="ready"||!draft.trim()}>Send prompt</button>
        </form>
      </>}
    </section></div>
  </section>;
}
