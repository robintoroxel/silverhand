// A row's status in the Anomalies list, as a pill in the status colour that is also where the row moves on:
// click it for the next steps (open → propose or dismiss; proposed → confirm or reject; …).

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { STATUS_COLORS, STATUS_LABEL, type FindingStatus } from "../shared/findings";

export interface Step {
  label: string;
  help: string;
  primary?: boolean;
  run: () => void | Promise<unknown>;
}

export function StatusPill({ status, steps, small }: { status: FindingStatus; steps: Step[]; small?: boolean }) {
  const name = status === "rejected" ? "dismissed (rejected after review)" : STATUS_LABEL[status];
  const [at, setAt] = useState<{ x: number; y: number; up: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const color = STATUS_COLORS[status];

  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) {
        if (e instanceof KeyboardEvent) e.stopPropagation(); // Esc closes the menu, not the detail view
        setAt(null);
      }
    };
    const away = () => setAt(null);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, [at]);

  const toggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!steps.length) return;
    if (at) return setAt(null);
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 34 * steps.length + 12 > window.innerHeight;
    setAt({ x: r.left, y: up ? r.top - 4 : r.bottom + 4, up });
  };

  return (
    <>
      <button
        ref={btn}
        className={`status-pill${small ? " small" : ""}${steps.length ? "" : " still"}${at ? " active" : ""}`}
        style={{ "--st": color } as React.CSSProperties}
        onClick={toggle}
        title={steps.length ? `${name}: click for the next step` : name}
        disabled={busy}
      >
        <i className="status-dot" style={{ background: color }} />
        <span>{STATUS_LABEL[status]}</span>
        {steps.length ? <span className="caret">▾</span> : null}
      </button>
      {at ? createPortal(
        // on the page, not in the row: a dismissed row is faded, its menu shouldn't be
        <div
          ref={menu}
          className="status-menu"
          style={{ left: at.x, ...(at.up ? { bottom: window.innerHeight - at.y } : { top: at.y }) }}
          onClick={(e) => e.stopPropagation()}
        >
          {steps.map((s) => (
            <button
              key={s.label}
              className={s.primary ? "primary" : ""}
              title={s.help}
              onClick={async () => {
                setAt(null);
                setBusy(true);
                try {
                  await s.run();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {s.label}
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
    </>
  );
}
