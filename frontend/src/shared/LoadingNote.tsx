// The note a page shows while it waits for the server. When the dataset's tables are loading (the first time a
// dataset is used, or after its files changed), the wait is that: the note shows how far it is, by table.

import { useEffect, useState } from "react";
import { api, type Loading } from "../api";

const POLL_MS = 400;

export function LoadingNote({ children, className = "canvas-note" }: { children: React.ReactNode; className?: string }) {
  const [loading, setLoading] = useState<Loading | null>(null);
  useEffect(() => {
    let live = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const poll = () =>
      api
        .loading()
        .then((r) => live && setLoading(r.loading))
        .catch(() => live && setLoading(null))
        .finally(() => {
          if (live) t = setTimeout(poll, POLL_MS);
        });
    t = setTimeout(poll, 150); // a saved result comes back sooner: no request then
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, []);
  if (!loading) return <div className={className}>{children}</div>;
  const pct = Math.round(loading.fraction * 100);
  return (
    <div className={className}>
      <div className="loading-note">
        <div>
          Loading the tables: <b>{loading.table ?? "…"}</b> ({Math.min(loading.tables_done + 1, loading.tables)} of {loading.tables})
        </div>
        <div className="loading-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div style={{ width: `${pct}%` }} />
        </div>
        <div className="loading-sub">{pct} % · done once: next time they are read from disk</div>
      </div>
    </div>
  );
}
