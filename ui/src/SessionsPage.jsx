import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { Window, Notice } from "./Window.jsx";
import { Text, date, labels } from "./SessionText.jsx";
import { ManagedSessions } from "./ManagedSessions.jsx";
import { SavedSessions, SaveCopy } from "./SavedSessions.jsx";
import { mergeEarlier, mergeLatest } from "./sessionHistory.js";
import "./sessions.css";

const PAGE = 50;

export function SessionsPage({ scopeId, title }) {
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState("");
  const [needsAuth, setNeedsAuth] = useState(false);
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState("");
  const [runtime, setRuntime] = useState("");
  const [status, setStatus] = useState("recent");
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [view, setView] = useState("live");
  const [savedTick, setSavedTick] = useState(0);
  const [savedCopy, setSavedCopy] = useState(null);
  useEffect(() => { setSelected(null); setDetail(null); setSavedCopy(null); setView("live"); setPayload(null); }, [scopeId]);
  const savedButton = useRef(null);
  useEffect(() => {
    let live = true;
    api.sessions(scopeId).then(p => { if (live) { setPayload(p); setError(""); setNeedsAuth(false); } },
      e => { if (live) { setPayload(null); setNeedsAuth(e.status === 401); setError(e.status === 401 ? "Authenticate with the local Sessions gateway, then refresh this view." : e.message); } });
    return () => { live = false; };
  }, [scopeId, tick]);
  useEffect(() => {
    if (view !== "live") return;
    const timer = setInterval(() => { if (!document.hidden) setTick(t => t + 1); }, 30000);
    return () => clearInterval(timer);
  }, [view]);
  useEffect(() => {
    let live = true;
    setDetailError("");
    if (!selected) { setDetail(null); return; }
    api.session(selected.project.id, selected.id).then(p => { if (live) setDetail(d => mergeLatest(d, p)); },
      e => { if (live) { setDetail(null); setDetailError(e.message); } });
    return () => { live = false; };
  }, [selected, tick]);
  const current = useRef(null);
  current.current = selected;
  const loadEarlier = () => {
    const session = selected;
    setLoadingEarlier(true); setDetailError("");
    api.session(session.project.id, session.id, detail.earlier).then(
      p => { if (current.current === session) setDetail(d => mergeEarlier(d, p)); },
      e => { if (current.current === session) setDetailError(e.message); },
    ).finally(() => { if (current.current === session) setLoadingEarlier(false); });
  };
  useEffect(() => { setLoadingEarlier(false); }, [selected]);
  useEffect(() => { setShown(PAGE); }, [scopeId, runtime, status, query]);
  const savedAvailable = payload?.savedAvailable === true;
  const managedAvailable = payload?.managedAvailable === true && !!scopeId;
  const processes = (payload?.processes ?? []).filter(p => (!runtime || p.runtime === runtime) && [p.project?.name,p.project?.label,p.ticket,String(p.pid)].join(" ").toLowerCase().includes(query.toLowerCase()));
  const quietCount = (payload?.sessions ?? []).filter(s => s.status === "quiet").length;
  const total = payload?.sessions?.length ?? 0;
  const rows = useMemo(() => (payload?.sessions || []).filter(s =>
    (!runtime || runtime === s.runtime) && (!status || (status === "archived" ? s.archived : status === s.status && !(status === "quiet" && s.archived))) &&
    [s.project?.name, s.project?.label, s.model, s.ticket, s.id].join(" ").toLowerCase().includes(query.toLowerCase())
  ).sort((a,b) => b.lastActivity.localeCompare(a.lastActivity)), [payload, runtime, status, query]);
  return <Window title={title} kind="sessions" actions={<button type="button" className="text-btn" onClick={() => (view === "live" ? setTick : setSavedTick)(t => t + 1)}>Refresh</button>}>
    <div className="session-intro"><strong>Agent activity / <bdi lang="fa" dir="rtl">فعالیت دستیارها</bdi></strong>
      <span>Live logs are read-only. Private saved copies support comments; observed processes and log activity are separate.</span>
      <span>Selected visible messages only. Hidden reasoning and tool payloads are not shown. Redaction is best effort.</span></div>
    <div className="session-views" role="group" aria-label="Sessions view">
      <button type="button" className="btn" aria-pressed={view === "live"} onClick={() => setView("live")}>Live</button>
      <button type="button" className="btn" disabled={!savedAvailable} ref={savedButton} aria-pressed={view === "saved"} onClick={() => setView("saved")}>Saved</button>
      {payload?.managedAvailable && <button type="button" className="btn" disabled={!scopeId} aria-pressed={view==="managed"} onClick={()=>setView("managed")}>Managed prompts</button>}
    </div>
    {view==="managed" && managedAvailable && <ManagedSessions scopeId={scopeId}/>}
    {/* Always mounted (it renders nothing while inactive) so unsaved comment drafts survive a look at the live view. */}
    <SavedSessions scopeId={scopeId} active={view === "saved" && savedAvailable} tick={savedTick} selected={savedCopy} onSelect={setSavedCopy}/>
    {view === "live" && <>
    <div className="toolbar session-filters" role="search">
      <label>Search <input type="search" value={query} placeholder="Project, model, ticket" onChange={e => setQuery(e.target.value)} /></label>
      <label>Runtime <select value={runtime} onChange={e => setRuntime(e.target.value)}><option value="">All</option><option>Claude</option><option>Codex</option></select></label>
      <label>Activity <select value={status} onChange={e => setStatus(e.target.value)}><option value="">All history</option><option value="recent">Recent (default)</option><option value="quiet">Quiet history</option><option value="archived">Archived</option></select></label>
      <span className="version">{rows.length} of {total} sessions</span>
    </div>
    {error && <Notice title="Local Sessions unavailable" lines={[error]} tone="warn"/>}
    {needsAuth && <p className="pad"><a href="/api/sessions/auth" target="_blank" rel="noopener noreferrer">Authenticate local Sessions</a></p>}
    {!payload && !error && <p className="muted pad" role="status">Loading sessions…</p>}
    {payload?.errors?.length > 0 && <Notice title="Some projects unavailable" lines={payload.errors.map(e => e.project.name + ": " + e.error)} tone="warn"/>}
    {payload?.unsupportedArchives > 0 && <Notice title="Some archived sessions are not listed" lines={[payload.unsupportedArchives + " compressed Codex logs need Node.js 22.15 or later on the server."]} tone="warn"/>}
    {payload?.unreadableLogs > 0 && <Notice title="Some logs could not be read" lines={[payload.unreadableLogs + " local log files are damaged, linked, or do not name their project within the first 8 MB."]} tone="warn"/>}
    {payload?.ambiguousSessions > 0 && <Notice title="Some sessions match more than one project" lines={[payload.ambiguousSessions + " sessions ran in deleted folders of a repository that is registered more than once, so they are not listed."]} tone="warn"/>}
    {payload?.historyUnavailable && <Notice title="Some history is not available" lines={["A log folder could not be opened. It may be on a disconnected drive, not readable, or writable by other users."]} tone="warn"/>}
    {payload?.historyIncomplete && <Notice title="History is incomplete" lines={["There are more local log files than this view can list."]} tone="warn"/>}
    {payload && <section className="agent-processes" aria-label="Observed agent processes">
      <div className="agent-process-head"><strong>Running processes / <bdi lang="fa" dir="rtl">پردازش‌های فعال</bdi></strong><span className="version">{payload.processesAvailable ? processes.length + " observed" : "Unknown"} · {quietCount} quiet logs</span></div>
      {payload.processesAvailable === false && <p className="muted">Process inspection is unavailable on this system. Log activity does not establish process liveness.</p>}
      {payload.processesAvailable && !processes.length && <p className="muted">No matching current-user Claude or Codex processes observed at registered worktree roots.</p>}
      {processes.length > 0 && <ul className="agent-process-list">{processes.map(p => <li key={p.project.id + ":" + p.pid}><span className="session-state recent">Process observed</span><strong><bdi>{p.project.label || p.project.name}</bdi> · {p.runtime}</strong><span className="version">PID {p.pid} {p.ticket && "· " + p.ticket}</span></li>)}</ul>}
      <p className="muted">These process rows are not linked to a specific transcript. Direct input requires a managed session, not an arbitrary terminal.</p>
      {quietCount > 0 && status === "recent" && <button type="button" className="text-btn" onClick={() => setStatus("")}>Show all {total} sessions</button>}
    </section>}
    {payload && <div className="session-grid">
      <div className="session-list" aria-label="Sessions">
        {!rows.length && <p className="muted pad">No matching transcript logs. Choose All history to see quiet and archived logs.</p>}
        {rows.slice(0, shown).map(s => <button type="button" className="session-row" key={s.project.id + s.id} aria-pressed={selected?.id === s.id}
          onClick={() => { if (selected?.id !== s.id) { setDetail(null); setSelected(s); } }}>
          <span className="session-row-head"><bdi>{s.project.label || s.project.name}</bdi><span className={"session-state " + s.status}>{s.archived ? "Archived" : labels[s.status]}</span></span>
          <span className="session-row-meta"><bdi>{s.runtime}</bdi> · <bdi>{s.model || "Model unknown"}</bdi> {s.ticket && <>· <bdi>{s.ticket}</bdi></>}{s.removed && " · Folder removed"}</span>
          <time dateTime={s.lastActivity}>{date(s.lastActivity)}</time>
        </button>)}
        {rows.length > shown && <button type="button" className="btn session-more" onClick={() => setShown(n => n + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more of {rows.length - shown}</button>}
      </div>
      <section className="session-detail" aria-label="Session transcript">
        {!selected && <p className="muted pad">Select a session to inspect its recent messages.</p>}
        {selected && <header><strong>{selected.project.label || selected.project.name} · {selected.runtime}</strong><span className="version">Read-only</span>
          {savedAvailable && <SaveCopy key={selected.project.id + selected.id} project={selected.project.id} sessionId={selected.id} ready={detail?.events.length > 0}
            onOpen={copy => { setSavedCopy(copy); setView("saved"); savedButton.current?.focus(); }}/>}</header>}
        {detailError && <Notice lines={[detailError]}/>}
        {selected && !detail && !detailError && <p className="muted pad" role="status">Loading messages…</p>}
        {detail?.earlier != null && <p className="session-earlier"><button type="button" className="btn" disabled={loadingEarlier} onClick={loadEarlier}>{loadingEarlier ? "Loading…" : "Load earlier messages"}</button></p>}
        {detail?.earlier === null && detail.events.length > 0 && <p className="muted pad">Start of this session.</p>}
        {detail?.elsewhere && <p className="muted pad">Messages written in another project are not shown.</p>}
        {detail?.damaged && <p className="muted pad">This log is damaged. Only the part that could be read is shown.</p>}
        {detail && !detail.events.length && <p className="muted pad">No safe visible messages in this recent portion.</p>}
        {detail?.events.map((e, i) => <article key={e.at === undefined ? i : e.at + ":" + e.part} className={"session-message " + e.role}>
          <div className="session-message-meta"><strong>{labels[e.role]}</strong><time>{date(e.timestamp)}</time></div>
          <Text text={e.text}/>
        </article>)}
      </section>
    </div>}
    </>}
  </Window>;
}
