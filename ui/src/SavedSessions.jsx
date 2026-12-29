/**
 * Saved session copies: the list, one copy with its messages, and the owner's comments on the
 * copy or on a single message. Comment writes carry `expectVersion`; on a 409 the fresh comments
 * are shown, the typed text is kept, and nothing is retried until the user saves again.
 */
import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api.js";
import { rebaseCommentDrafts } from "./logic.js";
import { Notice } from "./Window.jsx";
import { Text, date, labels } from "./SessionText.jsx";
import "./savedSessions.css";

const MAX_COMMENT = 4000;
const CONFLICT = "Comments changed elsewhere. Your text is kept; review and save again.";
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const projectName = p => p?.label || p?.name || "Unknown project";
const copyKey = (project, id) => project + "/" + id;
// The server's own message wins; these cover a response that arrives without one.
const FALLBACK = {
  "nothing-to-save": "This session has no visible messages to save.",
  "saved-limit": "The limit for saved copies or comments is reached.",
  "saved-busy": "The project is busy with another change. Try again in a moment.",
  "saved-invalid": "This saved copy could not be read.",
  403: "Local Sessions is disabled.", 404: "Not found. It may have been removed; refresh to check.", 413: "This is too large to save.",
};
const explain = e => e.body?.error || FALLBACK[e.body?.code] || FALLBACK[e.status] || e.message || "Request failed.";

/** Save button for the live detail. Mount it with a per-session `key` so it resets on selection. */
export function SaveCopy({ project, sessionId, ready, onOpen }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const save = async () => {
    if (busy) return;
    setBusy(true); setResult(null); setError("");
    try { setResult(await api.saveSession(project, sessionId)); }
    catch (e) { setError(explain(e)); }
    finally { setBusy(false); }
  };
  return <div className="saved-save">
    <button type="button" className="btn" disabled={!ready} aria-disabled={busy || undefined} onClick={save}>{busy ? "Saving…" : "Save copy"}</button>
    <span className="muted">Saved privately on this Mac, outside project repositories. A copy captures the current bounded messages; redaction is best effort.</span>
    {result && <div className="notice notice-ok" role="status"><span>{result.created ? "Saved" : "Already saved"}</span>
      <button type="button" className="btn" onClick={() => onOpen({ project: { id: project }, id: result.saved.id })}>Open saved copy</button></div>}
    {error && <Notice lines={[error]}/>}
  </div>;
}

export function SavedSessions({ scopeId, active, tick, selected, onSelect }) {
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState("");
  // Comment drafts by copy, then by target, so a refresh, an error or another copy never loses text.
  const [drafts, setDrafts] = useState({});
  useEffect(() => {
    if (!active) return;
    let live = true;
    api.savedSessions(scopeId).then(p => { if (live) { setPayload(p); setError(""); } },
      e => { if (live) { setPayload(null); setError(explain(e)); } });
    return () => { live = false; };
  }, [scopeId, active, tick]);
  if (!active) return null;
  const rows = payload?.saved || [];
  const unreadable = (Array.isArray(payload?.unreadable) ? payload.unreadable : [{ count: payload?.unreadable || 0 }]).filter(u => u.count > 0);
  const key = selected && copyKey(selected.project.id, selected.id);
  return <>
    {error && <Notice title="Saved copies unavailable" lines={[error]} tone="warn"/>}
    {!payload && !error && <p className="muted pad" role="status">Loading saved copies…</p>}
    {payload?.errors?.length > 0 && <Notice title="Some projects unavailable" lines={payload.errors.map(e => projectName(e.project) + ": " + e.error)} tone="warn"/>}
    {unreadable.length > 0 && <Notice lines={unreadable.map(u => (u.project ? projectName(u.project) + ": " : "") + plural(u.count, "copy", "copies") + " could not be read")} tone="warn"/>}
    {(payload || selected) && <div className="session-grid">
      <div className="session-list" role="group" aria-label="Saved copies">
        {payload && !rows.length && <p className="muted pad">No saved copies yet. Open a live session and choose Save copy.</p>}
        {rows.map(s => <button type="button" className="session-row" key={copyKey(s.project.id, s.id)} aria-pressed={key === copyKey(s.project.id, s.id)}
          onClick={() => onSelect({ project: s.project, id: s.id })}>
          <span className="session-row-head"><bdi>{projectName(s.project)}</bdi></span>
          <span className="session-row-meta"><bdi>{s.runtime}</bdi> · <bdi>{s.model || "Model unknown"}</bdi> {s.ticket && <>· <bdi>{s.ticket}</bdi></>}</span>
          <span className="session-row-meta">Saved <time dateTime={s.savedAt}>{date(s.savedAt)}</time></span>
          <span className="session-row-meta">{plural(s.eventCount, "message")} · {plural(s.commentCount, "comment")}</span>
        </button>)}
      </div>
      <section className="session-detail" aria-label="Saved copy">
        {!selected && <p className="muted pad">Select a saved copy to read it and comment.</p>}
        {selected && <SavedDetail key={key} project={selected.project.id} id={selected.id} tick={tick} drafts={drafts[key] || {}}
          setDrafts={fn => setDrafts(all => ({ ...all, [key]: fn(all[key] || {}) }))}
          onDeleted={() => { setPayload(p => p && {...p, saved:p.saved.filter(s=>copyKey(s.project.id,s.id)!==key)}); setDrafts(all=>{const {[key]:_,...rest}=all;return rest;}); onSelect(null); }}
          onComments={({ version, comments }) => setPayload(p => p && { ...p, saved: p.saved.map(s => copyKey(s.project.id, s.id) === key ? { ...s, version, commentCount: comments.length } : s) })}/>}
      </section>
    </div>}
  </>;
}

/** `drafts` maps a target (`new:<event>` or `edit:<comment id>`) to {event, text, open, lines, id?, base?}. */
function SavedDetail({ project, id, tick, drafts, setDrafts, onComments, onDeleted }) {
  const uid = useId();
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState(null);
  const [deleteCopy, setDeleteCopy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const pending = useRef(false);
  const writes = useRef(0);
  const focusNext = useRef("");
  const elId = (part, target) => `${uid}-${part}-${target}`;
  useEffect(() => {
    let live = true;
    const seen = writes.current;
    api.savedSession(project, id).then(p => {
      if (!live) return;
      setError("");
      // A read that overlapped one of our writes may be older than what is on screen.
      if (writes.current !== seen) return;
      setRemoving(r => r && p.comments.some(c => c.id === r.id) ? r : null);
      setDetail(p); setDrafts(d => rebaseCommentDrafts(d, p.comments)); onComments(p);
    }, e => { if (live) { setDetail(null); setError(explain(e)); } });
    return () => { live = false; };
  }, [tick]);
  // Opening and closing editors swaps elements, so focus moves after the new ones exist.
  useEffect(() => {
    if (!focusNext.current) return;
    const el = document.getElementById(focusNext.current);
    focusNext.current = "";
    el?.focus();
  });

  const patch = (target, change) => setDrafts(d => d[target] ? { ...d, [target]: { ...d[target], ...change } } : d);
  const drop = target => setDrafts(({ [target]: _, ...rest }) => rest);
  const apply = ({ version, comments }) => {
    writes.current++;
    setDetail(d => ({ ...d, version, comments })); setDrafts(d => rebaseCommentDrafts(d, comments)); onComments({ version, comments });
  };
  // Only move focus after a request if the user has not moved it somewhere else meanwhile.
  const focusHeld = target => {
    const at = document.activeElement;
    return !at || at === document.body || !!document.getElementById(elId("box", target))?.contains(at);
  };
  const open = (target, blank) => {
    focusNext.current = elId("text", target);
    setDrafts(d => ({ ...d, [target]: { ...blank, ...d[target], open: true } }));
  };
  const close = (target, keep) => {
    if (busy === target) return;
    focusNext.current = elId("open", target);
    const draft = drafts[target];
    if (keep && draft.text.trim() && draft.text !== draft.base) patch(target, { open: false }); else drop(target);
  };
  const save = async (target, draft) => {
    if (pending.current) return;
    pending.current = true; setBusy(target); patch(target, { lines: [] });
    try {
      const result = draft.id ? await api.editComment(project, id, draft.id, draft.text, detail.version)
        : await api.addComment(project, id, draft.event, draft.text, detail.version);
      if (focusHeld(target)) focusNext.current = elId("open", target);
      drop(target); apply(result);
    } catch (e) {
      const fresh = e.body?.code === "saved-conflict" && e.body.saved;
      patch(target, { lines: [fresh ? CONFLICT : explain(e)] });
      if (fresh) {
        if (draft.id && !fresh.comments.some(c => c.id === draft.id) && focusHeld(target)) focusNext.current = elId("text", "new:" + draft.event);
        apply(fresh);
      }
    } finally { pending.current = false; setBusy(""); }
  };
  const remove = async comment => {
    if (pending.current) return;
    const target = "edit:" + comment.id;
    pending.current = true; setBusy(target); setRemoving({ id: comment.id, event: comment.event, lines: [] });
    try {
      const result = await api.deleteComment(project, id, comment.id, detail.version);
      if (focusHeld(target)) focusNext.current = elId("head", comment.event);
      drop(target); setRemoving(null); apply(result);
    } catch (e) {
      const fresh = e.body?.code === "saved-conflict" && e.body.saved;
      const gone = fresh && !fresh.comments.some(c => c.id === comment.id);
      if (gone && focusHeld(target)) focusNext.current = elId("head", comment.event);
      setRemoving({ id: comment.id, event: comment.event, lines: [!fresh ? explain(e) : gone ? "Comments changed elsewhere. That comment was already deleted."
        : "Comments changed elsewhere. Review the comment and confirm again."] });
      if (fresh) apply(fresh);
    } finally { pending.current = false; setBusy(""); }
  };
  const cancelRemove = comment => {
    if (busy) return;
    focusNext.current = elId("delete", comment.id); setRemoving(null);
  };

  const removeCopy = async () => {
    if (pending.current) return;
    pending.current = true; setBusy("copy"); setDeleteError("");
    try { await api.deleteSavedSession(project,id,detail.version); onDeleted(); }
    catch(e) {
      const fresh=e.body?.code==="saved-conflict" && e.body.saved;
      if(fresh) apply(fresh);
      setDeleteCopy(false);
      setDeleteError(fresh ? "Saved copy changed elsewhere. Review and confirm deletion again." : explain(e));
    } finally { pending.current=false; setBusy(""); }
  };
  const editor = (target, label) => <CommentEditor boxId={elId("box", target)} textId={elId("text", target)} label={label} draft={drafts[target]}
    saving={busy === target} blocked={!!busy} onChange={text => patch(target, { text })} onSave={() => save(target, drafts[target])}
    onClose={() => close(target, true)} onCancel={() => close(target, false)}/>;
  const thread = event => {
    const comments = detail.comments.filter(c => c.event === event);
    const place = event === null ? "this copy" : "message " + (event + 1);
    const target = "new:" + event;
    const Heading = event === null ? "h3" : "h4";
    return <div className="saved-thread">
      <Heading id={elId("head", event)} tabIndex={-1}>{event === null ? "Comments on this copy" : (comments.length ? plural(comments.length, "comment") : "No comments") + " on " + place}</Heading>
      {event === null && !comments.length && <p className="muted">No comments yet.</p>}
      {removing?.event === event && <Notice lines={removing.lines} tone="warn"/>}
      {comments.map((c, i) => {
        const edit = "edit:" + c.id;
        const editing = drafts[edit]?.open;
        const name = `comment ${i + 1} on ${place}`;
        return <div className="saved-comment" key={c.id}>
          <div className="session-message-meta"><time dateTime={c.createdAt}>{date(c.createdAt)}</time>{c.updatedAt && <time dateTime={c.updatedAt} title={date(c.updatedAt)}>edited</time>}</div>
          <Text text={c.text}/>
          {editing ? editor(edit, "Edit " + name) : removing?.id === c.id
            ? <div className="saved-actions" id={elId("box", edit)} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); cancelRemove(c); } }}>
              <button type="button" className="btn btn-danger" aria-disabled={!!busy || undefined} onClick={() => remove(c)}>{busy === edit ? "Deleting…" : "Confirm delete"}</button>
              <button type="button" className="btn" id={elId("keep", c.id)} aria-disabled={!!busy || undefined} onClick={() => cancelRemove(c)}>Cancel</button>
            </div>
            : <div className="saved-actions">
              <button type="button" className="text-btn" id={elId("open", edit)} aria-label={"Edit " + name}
                onClick={() => open(edit, { id: c.id, event, base: c.text, text: c.text })}>Edit</button>
              <button type="button" className="text-btn" id={elId("delete", c.id)} aria-label={"Delete " + name}
                onClick={() => { if (busy) return; focusNext.current = elId("keep", c.id); setRemoving({ id: c.id, event, lines: [] }); }}>Delete</button>
              {drafts[edit] && <span className="muted">Unsaved draft</span>}
            </div>}
        </div>;
      })}
      {drafts[target]?.open ? editor(target, "Comment on " + place) : <div className="saved-actions">
        <button type="button" className="btn" id={elId("open", target)} aria-label={"Comment on " + place} onClick={() => open(target, { event, text: "" })}>Comment</button>
        {drafts[target] && <span className="muted">Unsaved draft</span>}
      </div>}
    </div>;
  };

  return <>
    {error && <Notice lines={[error]}/>}
    {!detail && !error && <p className="muted pad" role="status">Loading saved copy…</p>}
    {detail && <>
      <header><strong>{projectName(detail.project)} · {detail.session.runtime}</strong><span className="version">Saved {date(detail.savedAt)}</span></header>
      {deleteError && <Notice lines={[deleteError]} tone="warn"/>}
      <div className="saved-actions pad">{deleteCopy ? <>
        <span>Delete this saved copy and all its comments? The original log is unchanged.</span>
        <button className="btn btn-danger" type="button" disabled={!!busy} onClick={removeCopy}>Confirm delete copy</button>
        <button className="btn" type="button" disabled={!!busy} onClick={()=>setDeleteCopy(false)}>Cancel delete</button>
      </> : <button className="btn btn-danger" type="button" disabled={!!busy} onClick={()=>setDeleteCopy(true)}>Delete saved copy</button>}</div>
      {detail.truncated && <p className="muted pad">This copy holds only a bounded recent portion of the history.</p>}
      {detail.elsewhere && <p className="muted pad">Messages written in another project were left out of this copy.</p>}
      {detail.damaged && <p className="muted pad">The log was damaged when this copy was saved, so it may be incomplete.</p>}
      {thread(null)}
      <h3 className="saved-messages">Messages</h3>
      {detail.events.map((e, i) => <article key={i} className={"session-message " + e.role}>
        <div className="session-message-meta"><strong>{labels[e.role]} · {i + 1}</strong><time>{date(e.timestamp)}</time></div>
        <Text text={e.text}/>
        {thread(i)}
      </article>)}
    </>}
  </>;
}

function CommentEditor({ boxId, textId, label, draft, saving, blocked, onChange, onSave, onClose, onCancel }) {
  const { text, lines = [], base } = draft;
  const valid = text.trim() !== "" && text.length <= MAX_COMMENT && text !== base;
  const onKeyDown = e => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (valid && !blocked) onSave(); }
  };
  return <div className="saved-editor" id={boxId} onKeyDown={onKeyDown}>
    <Notice lines={lines} tone="warn"/>
    <div className="field">
      <label className="label" htmlFor={textId}>{label}</label>
      <textarea id={textId} dir="auto" rows={4} maxLength={MAX_COMMENT} value={text} readOnly={saving} aria-describedby={textId + "-hint"} onChange={e => onChange(e.target.value)}/>
    </div>
    <p className="muted" id={textId + "-hint"}>{text.length} of {MAX_COMMENT} characters. Ctrl or Cmd+Enter saves; Escape closes and keeps the draft.</p>
    <div className="saved-actions">
      <button type="button" className="btn btn-primary" disabled={!valid} aria-disabled={blocked || undefined} onClick={() => { if (!blocked) onSave(); }}>{saving ? "Saving…" : "Save comment"}</button>
      <button type="button" className="btn" aria-disabled={saving || undefined} onClick={onCancel}>Cancel</button>
    </div>
  </div>;
}
