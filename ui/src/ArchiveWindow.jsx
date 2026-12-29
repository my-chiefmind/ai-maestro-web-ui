import { useEffect, useState, useRef } from "react";
import { api } from "./api.js";
import { Window, Notice } from "./Window.jsx";

export function ArchiveWindow({ title, primary, onClose, boardId, archiveVersion }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const observed = useRef(null);
  useEffect(() => { setPage(1); setData(null); observed.current = null; }, [boardId, archiveVersion]);
  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError("");
    api.archivePage(boardId, page).then((result) => {
      if (cancelled) return;
      // Never show a later page from a different generation. Restart at page one.
      if (page !== 1 && observed.current && observed.current !== result.archiveVersion) {
        observed.current = result.archiveVersion;
        setPage(1);
        return;
      }
      observed.current = result.archiveVersion;
      setData(result);
    }).catch((e) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [boardId, archiveVersion, page, retry]);
  const tickets = data?.tickets ?? [];
  return <Window title={title} kind="archive" onClose={onClose} primary={primary}>
    {error && <><Notice title="Archive failed to load" lines={[error]} /><button type="button" className="btn" onClick={() => setRetry((v) => v+1)}>Retry</button></>}
    {!data && !error && <p className="muted pad loading">Loading archive…<span className="spinner" aria-hidden="true" /></p>}
    {data && tickets.length === 0 && <p className="muted pad">Nothing has landed or been dropped yet.</p>}
    {tickets.length > 0 && <ol className="archive-list" aria-label="Recently landed and dropped tickets">
      {tickets.map((ticket, i) => <li key={`${ticket.id}-${ticket.doneAt ?? "archived"}`} className={`reveal st-${ticket.status}`} style={{ "--i": i }}>
        <div><span className="tid">{ticket.id}</span><strong>{ticket.name}</strong><span className={`archive-status st-${ticket.status}`}>{ticket.status}</span></div>
        {ticket.doneAt && <time dateTime={ticket.doneAt}>{new Date(ticket.doneAt).toLocaleString()}</time>}
        {(ticket.evidence || ticket.reason) && <p>{ticket.evidence || ticket.reason}</p>}
      </li>)}
    </ol>}
    {data && data.pages > 1 && <nav className="pad" aria-label="Archive pages">
      <button type="button" className="btn" disabled={data.page <= 1} onClick={() => setPage(data.page-1)}>Newer</button>
      <span className="muted" role="status"> Page {data.page} of {data.pages} · {data.total} tickets </span>
      <button type="button" className="btn" disabled={data.page >= data.pages} onClick={() => setPage(data.page+1)}>Older</button>
    </nav>}
  </Window>;
}
