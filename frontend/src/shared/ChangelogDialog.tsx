// The changelog, opened from the version in the header. Its text is the repo's CHANGELOG.md, bundled at build time:
// one "## <version> · <date>" section per version, a summary paragraph, then a list of its pull requests.

import { useEffect, type ReactNode } from "react";
import changelog from "../../../CHANGELOG.md?raw";

const PULLS = "https://github.com/robintoroxel/silverhand/pull/";

interface Entry {
  version: string;
  date: string;
  summary: string[];
  items: string[];
}

function parse(md: string): Entry[] {
  return md
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [head, ...lines] = section.split("\n");
      const [version, date = ""] = head.split("·").map((s) => s.trim());
      const summary: string[] = [];
      const items: string[] = [];
      for (const l of lines) {
        const t = l.trim();
        if (t.startsWith("- ")) items.push(t.slice(2));
        else if (t) summary.push(t);
      }
      return { version, date, summary, items };
    });
}

const ENTRIES = parse(changelog);

/** Pull request numbers like (#45) become links; `code` becomes code. */
function inline(text: string): ReactNode[] {
  return text.split(/(#\d+|`[^`]+`)/).map((part, i) => {
    if (/^#\d+$/.test(part))
      return (
        <a key={i} href={PULLS + part.slice(1)} target="_blank" rel="noreferrer">
          {part}
        </a>
      );
    if (part.startsWith("`") && part.endsWith("`") && part.length > 1) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
}

export function ChangelogDialog({ current, onClose }: { current: string; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal changelog" role="dialog" aria-modal="true" aria-label="Changelog" onClick={(e) => e.stopPropagation()}>
        <div className="changelog-head">
          <h2>Changelog</h2>
          <button className="changelog-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <p className="changelog-note">No stable version yet: expect breaking changes.</p>
        {ENTRIES.map((e) => (
          <section key={e.version} className={e.version === current ? "changelog-entry current" : "changelog-entry"}>
            <h3>
              {e.version}
              {e.version === current ? <span className="changelog-tag">this version</span> : null}
              <span className="changelog-date">{e.date}</span>
            </h3>
            {e.summary.map((s, i) => (
              <p key={i}>{inline(s)}</p>
            ))}
            {e.items.length ? (
              <ul>
                {e.items.map((it, i) => (
                  <li key={i}>{inline(it)}</li>
                ))}
              </ul>
            ) : null}
          </section>
        ))}
      </div>
    </div>
  );
}
