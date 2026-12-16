// Weekday Patterns: every table as weeks across and weekdays down, each day split into its hours (or one cell per day
// when the data spans years). The same hour of the same weekday lines up in a row, which is how the scan judges a
// slot: against the median of that slot in earlier weeks. Colour is that ratio (the Daily Counts scale) or the
// table's rhythm (rows per hour). Row-count and duplicate-row findings are outlined on their hours. Click an hour
// to compare it with the same slot in every week and to propose an anomaly for the hour or the day.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Anomaly, type Catalog, type Loom, type ScanState } from "../api";
import { fmtSeverity, toMarks, type Mark } from "../shared/findings";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { clampCam, fit, fly, prepare, useSize, zoomAt, type Camera } from "../shared/canvas";
import { countColor, countCss } from "../shared/countScale";
import { countsHash, dayOf, findingHash, fitsLoom, hourOf, loomHash, navigate } from "../links";
import { brief, fmtNum, isoNoZ } from "../format";
import { fmtDay, fmtMult, localToUtc, MONTHS, pad2, parseDay, tzOffset, WEEKDAYS } from "./time";

const BG = "#0f1114";
const OUT = "#14171b"; // outside the data
const LABEL_W = 46; // sticky weekday labels, px
const RIGHT_W = 42; // the same labels again at the right edge, px
const TOP = 12; // px kept free above the tables, and for the week axis below them
const BOTTOM = 24;
const DAY_MS = 86_400_000;

/** World layout: a slot is 1 wide, with a gap between weeks that depends on the grain. Heights are multiples of a
 * weekday row's, which is set so that a row is ROW_MIN to ROW_MAX px high when every week is in view: labels stay
 * readable however long the data is, and tables that don't fit are a scroll away. */
const WEEK_GAP = { hour: 2.5, day: 0.25 };
const ROW_GAP = 0.12;
const WEEKEND_GAP = 0.45; // extra, between Friday and Saturday: the rows read as 5 + 2
const HEAD = 1.8; // a table's header
const BLOCK = HEAD + 7 * (1 + ROW_GAP) + WEEKEND_GAP + 0.4; // a whole table
const ROW_MIN = 13;
const ROW_MAX = 24;
const IMG_ROW = 5; // px per weekday in the cell image; its middle one is drawn, so smoothing never mixes two weekdays
/** Top of a weekday's row below the first one's, in row heights. */
const rowTop = (wd: number) => wd * (1 + ROW_GAP) + (wd >= 5 ? WEEKEND_GAP : 0);

/** Calm unless the slot is off by more than a quarter and by more than Poisson noise (3 sd): halving 300 rows
 * shows, 5 rows where 10 are usual does not. Returns log10(n / baseline) for the Daily Counts colour scale. */
export function ratioValue(n: number, b: number | null): number | null {
  if (b == null) return null;
  if (n === 0 && b < 3) return null;
  const calm = Math.abs(n - b) < 3 * Math.sqrt(b + 1) || Math.abs(Math.log2((n + 1) / (b + 1))) < 0.32;
  if (calm) return 0;
  return Math.max(-1.3, Math.min(2, Math.log10(Math.max(n, 0.05 * Math.max(b, 1)) / Math.max(b, 1))));
}
const flow = (t: number) => {
  // teal ramp for the rhythm view
  const s: [number, [number, number, number]][] = [
    [0, [0x12, 0x16, 0x1a]],
    [0.2, [0x0f, 0x3a, 0x3d]],
    [0.6, [0x1f, 0x8a, 0x82]],
    [1, [0xb8, 0xf5, 0xec]],
  ];
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < s.length; i++)
    if (t <= s[i][0]) {
      const [t0, a] = s[i - 1];
      const [t1, b] = s[i];
      const k = (t - t0) / (t1 - t0);
      return `rgb(${a.map((x, j) => Math.round(x + (b[j] - x) * k)).join(",")})`;
    }
  return "rgb(184,245,236)";
};
const rgb = (c: [number, number, number]) => `rgb(${c.map((x) => Math.round(x * 255)).join(",")})`;

/** A weekday's name at both edges of its row. */
function drawLabel(ctx: CanvasRenderingContext2D, wd: number, y: number, h: number, w: number, color: string, bold: boolean) {
  ctx.fillStyle = color;
  ctx.font = `${bold ? "600 " : ""}${Math.max(11, Math.min(13, h * 0.7))}px system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillText(WEEKDAYS[wd], LABEL_W - 7, y + h / 2 + 0.5);
  ctx.textAlign = "left";
  ctx.fillText(WEEKDAYS[wd], w - RIGHT_W + 7, y + h / 2 + 0.5);
}

interface Props {
  catalog: Catalog;
  scan: ScanState | null;
  anomalies: Anomaly[];
  table: string | null;
  day: string | null;
  hour: number | null;
  findingId: string | null;
  onCreated: () => void;
  onLink: (ids: string[], anomalyId: string) => Promise<void>;
}

interface T {
  name: string;
  scan_grain: string;
  n: number[];
  b: (number | null)[];
  p99: number;
  y: number; // world y of the header
}

export function WeekdayPatterns({ catalog, scan, anomalies, table, day, hour, findingId, onCreated, onLink }: Props) {
  const [loom, setLoom] = useState<Loom | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null); // the hovered cell's outline, so that hovering does not redraw everything
  const [cam, setCam] = useState<Camera | null>(null);
  const [mode, setMode] = useState<"ratio" | "rows">(() => (localStorage.getItem("sh.loom.mode") === "rows" ? "rows" : "ratio"));
  const [allFindings, setAllFindings] = useState(() => localStorage.getItem("sh.loom.all") === "1");
  const [hover, setHover] = useState<{ t: T; k: number; x: number; y: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  useEffect(() => localStorage.setItem("sh.loom.mode", mode), [mode]);
  useEffect(() => localStorage.setItem("sh.loom.all", allFindings ? "1" : "0"), [allFindings]);

  useEffect(() => {
    setLoom(null);
    setCam(null);
    api.loom().then(setLoom).catch((e) => setErr(String(e.message ?? e)));
  }, [catalog.generation]);

  const tz = loom?.tz ?? "UTC";
  const SL = loom?.slots ?? 24;
  const CW = SL + WEEK_GAP[loom?.grain ?? "hour"]; // a week column
  const NW = loom?.weeks ?? 0;
  const viewW = Math.max(10, size.w - LABEL_W - RIGHT_W);
  const viewH = Math.max(10, size.h - TOP - BOTTOM);
  const homeS = (viewW / (NW * CW + 2)) * 0.98; // every week in view
  const RH = Math.min(ROW_MAX, Math.max(ROW_MIN, viewH / (BLOCK * Math.max(1, loom?.tables.length ?? 1)))) / homeS; // a weekday row
  const TH = HEAD * RH;
  const TB = BLOCK * RH;
  const mondayMs = loom?.monday ? Date.UTC(...(parseDay(loom.monday) as [number, number, number])) : 0;
  const slotMs = SL === 24 ? 3_600_000 : DAY_MS;

  const tables: T[] = useMemo(
    () =>
      (loom?.tables ?? []).map((t, i) => {
        const s = t.n.filter((x) => x > 0).sort((a, b) => a - b);
        return { ...t, p99: s[Math.floor(s.length * 0.99)] || 1, y: i * TB };
      }),
    [loom, TB],
  );
  const H = tables.length * TB;
  /** every cell's colour, and the same as an image (a pixel per hour, IMG_ROW equal rows per weekday) for when cells are tiny */
  const paint = useMemo(
    () =>
      new Map(
        tables.map((t): [string, { css: string[]; img: HTMLCanvasElement | null }] => {
          const css = t.n.map((n, k) => {
            if (!loom || k < loom.lo || k > loom.hi) return OUT;
            const v = mode === "ratio" ? ratioValue(n, t.b[k]) : null;
            const u = Math.sqrt(Math.min(1, n / t.p99));
            return mode === "rows" ? flow(u) : v == null ? flow(u * 0.35) : rgb(countColor(v));
          });
          if (SL !== 24) return [t.name, { css, img: null }];
          const img = document.createElement("canvas");
          img.width = Math.max(1, NW * SL);
          img.height = 7 * IMG_ROW;
          const ctx = img.getContext("2d")!;
          css.forEach((c, k) => {
            const g = Math.floor(k / SL);
            ctx.fillStyle = c;
            ctx.fillRect(Math.floor(g / 7) * SL + (k % SL), (g % 7) * IMG_ROW, 1, IMG_ROW);
          });
          return [t.name, { css, img }];
        }),
      ),
    [tables, mode, loom, SL, NW],
  );

  // grid arithmetic: cell k = slot k % SL of grid day ⌊k / SL⌋, counted from the Monday in the reporting zone
  const inData = (k: number) => !!loom && k >= loom.lo && k <= loom.hi;
  const dayKeyOf = (g: number) => new Date(mondayMs + g * DAY_MS).toISOString().slice(0, 10);
  const slotOfMs = (ms: number) => Math.floor((ms + tzOffset(ms, tz) - mondayMs) / slotMs);
  const cellStart = (k: number) => {
    const d = new Date(mondayMs + Math.floor(k / SL) * DAY_MS);
    return localToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SL === 24 ? k % SL : 0, 0, tz);
  };
  const xOfCell = (k: number) => {
    const g = Math.floor(k / SL);
    return Math.floor(g / 7) * CW + (k % SL);
  };
  const yOfRow = (t: T, wd: number) => t.y + TH + rowTop(wd) * RH;

  const marks = useMemo(() => toMarks((scan?.findings ?? []).filter((f) => allFindings || fitsLoom(f)), anomalies), [scan, anomalies, allFindings]);
  const loomMarks = useMemo(() => toMarks((scan?.findings ?? []).filter(fitsLoom), anomalies), [scan, anomalies]);

  const sel = useMemo(() => {
    const t = tables.find((x) => x.name === table);
    if (!t || !day || !loom) return null;
    const g = Math.round((Date.UTC(...(parseDay(day) as [number, number, number])) - mondayMs) / DAY_MS);
    if (g < 0 || g >= NW * 7) return null;
    return { t, g, h: SL === 24 && hour != null ? hour : null };
  }, [tables, table, day, hour, loom, mondayMs, NW, SL]);

  // ---------------------------------------------------------------- camera: everything first; links fly to their cell
  const content = () => ({ x: -1, y: -2, w: NW * CW + 2, h: H + 4 });
  const view = { x: LABEL_W, y: TOP, w: viewW, h: viewH };
  /** The tables can't be dragged out of view: zoomed out they stay centred between the labels, zoomed in their edges stop at the view's. */
  const bound = (c: Camera): Camera => (size.w ? clampCam(c, content(), view, size.w, size.h) : c);
  const home = () => bound({ s: homeS, cx: 0, cy: -1e9 }); // every week, from the first table down
  // a resize changes the row height: keep the same rows in view, and all weeks if they were
  const laidOut = useRef({ RH, homeS });
  useEffect(() => {
    const was = laidOut.current;
    laidOut.current = { RH, homeS };
    if (loom && size.w) setCam((c) => (c ? bound({ ...c, s: c.s <= was.homeS * 1.01 ? homeS : Math.max(homeS, c.s), cy: (c.cy * RH) / was.RH }) : c));
  }, [size.w, size.h]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (loom && size.w && !cam) setCam(home());
  }, [loom, size.w, cam]); // eslint-disable-line react-hooks/exhaustive-deps
  const target = findingId ? (loomMarks.find((m) => m.f.id === findingId)?.f ?? null) : null;
  const shown = useRef<string | null>(null);
  const flight = useRef<(() => void) | null>(null);
  useEffect(() => () => flight.current?.(), []);
  useEffect(() => {
    if (!loom || !cam || !size.w) return;
    if (target && (target.table !== table || dayOf(target.start, tz) !== day)) {
      navigate(loomHash({ table: target.table, day: dayOf(target.start, tz), hour: SL === 24 ? hourOf(target.start, tz) : null, finding: target.id }), true);
      return;
    }
    const key = `${table}.${day}.${hour}`;
    if (!sel || shown.current === key) return;
    shown.current = key;
    // fly to the selected week and the weeks around it, all seven weekdays of the table
    const w = Math.floor(sel.g / 7);
    const box = { x: Math.max(0, w - 3) * CW - 1, y: sel.t.y - 1, w: Math.min(NW, 7) * CW, h: TB + 2 };
    flight.current?.();
    // not the effect's cleanup: the camera changes every frame of the flight, which re-runs this effect
    flight.current = fly(cam, bound(fit(box, viewW, viewH, 0.9)), setCam, 450);
  }, [loom, cam, size.w, size.h, sel, target, table, day, hour, tz]); // eslint-disable-line react-hooks/exhaustive-deps

  const toS = (x: number, y: number, c: Camera) => [(x - c.cx) * c.s + size.w / 2, (y - c.cy) * c.s + size.h / 2] as const;
  const toW = (px: number, py: number, c: Camera) => [c.cx + (px - size.w / 2) / c.s, c.cy + (py - size.h / 2) / c.s] as const;

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !loom || !cam || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    const s = cam.s;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size.w, size.h);
    const [wx0, wy0] = toW(0, 0, cam);
    const [wx1, wy1] = toW(size.w, size.h, cam);
    const w0 = Math.max(0, Math.floor(wx0 / CW));
    const w1 = Math.min(NW, Math.ceil(wx1 / CW));
    const bars = SL === 24 && s >= 7; // far enough in: each hour a bar with its baseline as a tick
    const sw = Math.max(0.6, s - (s > 3 ? 0.5 : 0));
    ctx.imageSmoothingEnabled = s < 1; // shrunk, every hour still counts; enlarged, cells stay crisp
    for (const t of tables) {
      const { css, img } = paint.get(t.name)!;
      if (t.y > wy1 || t.y + TB < wy0) continue;
      const [, hy] = toS(0, t.y, cam);
      if (TH * s > 10) {
        const info = catalog.tables.find((x) => x.name === t.name);
        ctx.fillStyle = "#e8eaee";
        ctx.font = `600 ${Math.min(14, TH * s * 0.45)}px system-ui, sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(`${info?.database ?? ""}.${info?.schema ?? ""}.${t.name}`, Math.max(LABEL_W + 4, toS(0, 0, cam)[0]), hy + TH * s * 0.45);
      }
      for (let wd = 0; wd < 7; wd++) {
        const [, ry] = toS(0, yOfRow(t, wd), cam);
        const rh = RH * s;
        if (ry > size.h || ry + rh < 0) continue;
        for (let w = w0; w < w1; w++) {
          const g = w * 7 + wd;
          const [cx] = toS(w * CW, 0, cam);
          if (bars) {
            ctx.fillStyle = "#15191e";
            ctx.fillRect(cx, ry, SL * s, rh);
          }
          if (img && s <= 3) {
            ctx.drawImage(img, w * SL, wd * IMG_ROW + 2, SL, 1, cx, ry, SL * s, rh);
            continue;
          }
          for (let h = 0; h < SL; h++) {
            const k = g * SL + h;
            const x = cx + h * s;
            if (!inData(k)) {
              ctx.fillStyle = OUT;
              ctx.fillRect(x, ry, sw, rh);
              continue;
            }
            const n = t.n[k];
            ctx.fillStyle = css[k];
            if (bars) {
              const bh = Math.min(1, n / t.p99) * (rh - 2);
              ctx.fillRect(x, ry + rh - 1 - bh, sw, Math.max(n ? 1 : 0, bh));
              const b = t.b[k];
              if (b != null) {
                ctx.fillStyle = "#ffd166";
                ctx.fillRect(x, ry + rh - 1 - Math.min(1, b / t.p99) * (rh - 2) - 0.75, sw, 1.5);
              }
            } else ctx.fillRect(x, ry, sw, rh);
          }
        }
      }
      // findings: an outline over their hours, one box per day they touch, in the finding's status colour
      for (const m of marks) {
        if (m.f.table !== t.name) continue;
        const k0 = slotOfMs(m.f.start);
        const k1 = slotOfMs(m.f.end - 1);
        for (let g = Math.floor(k0 / SL); g <= Math.floor(k1 / SL); g++) {
          const w = Math.floor(g / 7);
          if (w < w0 - 1 || w > w1) continue;
          const a = Math.max(k0, g * SL) - g * SL;
          const b = Math.min(k1, g * SL + SL - 1) - g * SL;
          const [x, y] = toS(w * CW + a, yOfRow(t, g % 7), cam);
          ctx.strokeStyle = m.color;
          ctx.lineWidth = m.f.id === findingId ? 2.5 : s > 4 ? 1.8 : 1.2;
          ctx.strokeRect(x - 0.5, y - 0.5, Math.max(2, (b - a + 1) * s) + 1, RH * s + 1);
        }
      }
      if (sel && sel.t === t) {
        const w = Math.floor(sel.g / 7);
        const [x, y] = toS(w * CW + (sel.h ?? 0), yOfRow(t, sel.g % 7), cam);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.strokeRect(x - 1, y - 1, (sel.h != null ? Math.max(3, s) : SL * s) + 2, RH * s + 2);
        if (sel.h != null) {
          // the same slot in every other week
          ctx.fillStyle = "rgba(255,255,255,0.55)";
          for (let k = w0; k < w1; k++) if (k !== w) ctx.fillRect(toS(k * CW + sel.h, 0, cam)[0], y - 3, Math.max(1.5, s), 2);
        }
      }
      // weekday labels, sticky at both edges
      const selWd = sel?.t === t ? sel.g % 7 : -1;
      ctx.fillStyle = "rgba(15,17,20,0.92)";
      const ly = toS(0, yOfRow(t, 0), cam)[1] - 2;
      const lh = (rowTop(6) + 1) * RH * s + 4;
      ctx.fillRect(0, ly, LABEL_W, lh);
      ctx.fillRect(size.w - RIGHT_W, ly, RIGHT_W, lh);
      for (let wd = 0; wd < 7; wd++) drawLabel(ctx, wd, toS(0, yOfRow(t, wd), cam)[1], RH * s, size.w, wd === selWd ? "#ffffff" : wd >= 5 ? "#8f98a5" : "#c3c9d2", wd === selWd);
    }
    // week axis along the bottom: the Monday of each week, hours when a week is wide
    ctx.fillStyle = "rgba(15,17,20,0.9)";
    ctx.fillRect(0, size.h - 20, size.w, 20);
    ctx.fillStyle = "#8a919c";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const colPx = CW * s;
    const every = colPx > 60 ? 1 : colPx > 30 ? 2 : colPx > 12 ? 4 : 13;
    for (let w = w0; w < w1; w++) {
      if (w % every) continue;
      const d = new Date(mondayMs + w * 7 * DAY_MS);
      const x = toS(w * CW, 0, cam)[0];
      if (x > LABEL_W && x < size.w - 40) ctx.fillText(`${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${d.getUTCMonth() === 0 || w === w0 ? " " + d.getUTCFullYear() : ""}`, x + 1, size.h - 10);
    }
    if (SL === 24 && colPx > 260)
      for (let w = w0; w < w1; w++)
        for (let h = 6; h < 24; h += 6) {
          const x = toS(w * CW + h, 0, cam)[0];
          if (x > LABEL_W) {
            ctx.fillStyle = "#5b626d";
            ctx.fillText(pad2(h), x + 1, size.h - 10);
          }
        }
  }, [loom, cam, size, tables, paint, marks, sel, findingId, catalog, tz]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const c = over.current;
    const ctx = c && cam && size.w ? prepare(c, size.w, size.h) : null;
    if (!ctx || !cam) return;
    ctx.clearRect(0, 0, size.w, size.h);
    if (!hover) return;
    const wd = Math.floor(hover.k / SL) % 7;
    const [x, y] = toS(xOfCell(hover.k), yOfRow(hover.t, wd), cam);
    // the whole weekday: its row lit from label to label
    ctx.fillStyle = "rgba(255,255,255,0.09)";
    ctx.fillRect(LABEL_W, y, size.w - LABEL_W - RIGHT_W, RH * cam.s);
    ctx.fillStyle = "#e8eaee";
    ctx.fillRect(6, y, LABEL_W - 8, RH * cam.s);
    ctx.fillRect(size.w - RIGHT_W + 2, y, RIGHT_W - 8, RH * cam.s);
    drawLabel(ctx, wd, y, RH * cam.s, size.w, "#0f1114", true);
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x - 0.5, y - 0.5, Math.max(2, cam.s) + 1, RH * cam.s + 1);
  }, [hover, cam, size]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- interaction
  const hit = (px: number, py: number): { t: T; k: number } | null => {
    if (!cam || !loom || px < LABEL_W || px > size.w - RIGHT_W || py > size.h - 20) return null;
    const [x, y] = toW(px, py, cam);
    const t = tables.find((q) => y >= q.y && y < q.y + TB);
    if (!t) return null;
    const ry = (y - t.y - TH) / RH;
    const wd = WEEKDAYS.findIndex((_, i) => ry >= rowTop(i) && ry <= rowTop(i) + 1);
    if (wd < 0) return null;
    const w = Math.floor(x / CW);
    const h = Math.floor(x - w * CW);
    if (w < 0 || w >= NW || h >= SL) return null;
    const k = (w * 7 + wd) * SL + h;
    return inData(k) ? { t, k } : null;
  };
  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!cam) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        setCam(bound({ ...g.cam, cx: g.cam.cx - dx / g.cam.s, cy: g.cam.cy - dy / g.cam.s }));
        setHover(null);
        return;
      }
    }
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    setHover(h ? { ...h, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    if (!h) return navigate(loomHash({}), true);
    navigate(loomHash({ table: h.t.name, day: dayKeyOf(Math.floor(h.k / SL)), hour: SL === 24 ? h.k % SL : null }), true);
  };
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      flight.current?.();
      setHover(null);
      setCam((cm) => {
        if (!cm) return cm;
        if (e.ctrlKey || e.metaKey) return bound(zoomAt(cm, e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * k * 0.003), size.w, size.h, homeS, 200));
        const dx = e.shiftKey ? e.deltaY || e.deltaX : e.deltaX;
        return bound({ ...cm, cx: cm.cx + (dx * k) / cm.s, cy: cm.cy + (e.shiftKey ? 0 : (e.deltaY * k) / cm.s) });
      });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- panel
  const cellMarks = (t: string, a: number, b: number) => loomMarks.filter((m) => m.f.table === t && m.f.start < b && m.f.end > a);
  const propose = (whole: boolean) => {
    if (!sel || !loom) return;
    const t = catalog.tables.find((x) => x.name === sel.t.name)!;
    const g = sel.g;
    const k0 = g * SL + (whole || sel.h == null ? 0 : sel.h);
    const k1 = whole || sel.h == null ? g * SL + SL : k0 + 1;
    const start = cellStart(k0);
    const end = cellStart(k1);
    let rows = 0;
    let usual = 0;
    for (let k = k0; k < k1; k++) {
      rows += sel.t.n[k];
      usual += sel.t.b[k] ?? 0;
    }
    const when = `${fmtDay(dayKeyOf(g))}${!whole && sel.h != null ? ` ${pad2(sel.h)}:00` : ""}`;
    setProposal({
      table: t.name,
      predicate: { table: t.name, time: { column: t.x, start: isoNoZ(start), end: isoNoZ(end) } },
      title: `${t.name}: ${fmtNum(rows)} rows where ~${fmtNum(usual)} are usual on ${when}`,
      columns: [],
      snapshot: { source: "week-loom", day: dayKeyOf(g), hour: !whole && sel.h != null ? sel.h : null, tz, rows, usual, multiple: rows / Math.max(usual, 1) },
      findings: cellMarks(t.name, start, end).map((m) => m.f),
    });
  };

  if (err) return <div className="empty">Couldn't load the weekday patterns: {err}</div>;

  const selK = sel ? sel.g * SL + (sel.h ?? 0) : -1;
  const selDayRows = sel ? sel.t.n.slice(sel.g * SL, sel.g * SL + SL) : [];
  const selDayBase = sel ? sel.t.b.slice(sel.g * SL, sel.g * SL + SL) : [];
  const slotEveryWeek = sel ? Array.from({ length: NW }, (_, w) => (inData((w * 7 + (sel.g % 7)) * SL + (sel.h ?? 0)) ? (w * 7 + (sel.g % 7)) * SL + (sel.h ?? 0) : -1)) : [];
  const sum = (a: (number | null)[]) => a.reduce<number>((x, y) => x + (y ?? 0), 0);
  const selStart = sel ? cellStart(sel.g * SL) : 0;
  const selEnd = sel ? cellStart(sel.g * SL + SL) : 0;

  return (
    <div className="page-canvas">
      <div className="canvas-wrap" ref={setWrap}>
        <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)} />
        <canvas ref={over} className="over" />
        {!loom ? <div className="canvas-note">Lining up the weeks…</div> : null}
        {hover && loom ? <LoomTip t={hover.t} k={hover.k} x={hover.x} y={hover.y} w={size.w} SL={SL} day={dayKeyOf(Math.floor(hover.k / SL))} marks={cellMarks(hover.t.name, cellStart(hover.k), cellStart(hover.k + 1))} /> : null}
      </div>
      <aside className="side">
        <div className="side-row">
          <span className="seg">
            <button className={mode === "ratio" ? "active" : ""} onClick={() => setMode("ratio")} title="Each slot against the median of the same slot in earlier weeks (the scan's baseline)">
              vs earlier weeks
            </button>
            <button className={mode === "rows" ? "active" : ""} onClick={() => setMode("rows")} title="Rows per slot: each table's rhythm">
              rows per {loom?.grain ?? "hour"}
            </button>
          </span>
          <label className="check" title="Also outline value findings (levels, mixes, nulls, shapes …): only their time, not their colour, shows here">
            <input type="checkbox" checked={allFindings} onChange={(e) => setAllFindings(e.target.checked)} /> all findings
          </label>
        </div>
        <p className="muted small">
          Weeks across, weekdays down, {SL === 24 ? "each day split into its 24 hours" : "one cell per day (the data spans years)"}, in {tz}. The same {SL === 24 ? "hour of the same weekday" : "weekday"} lines up in a row: the scan
          judges a slot against the median of that slot in the previous {loom?.baseline_weeks ?? 6} weeks (the next ones while history is short). Colours follow Daily Counts:{" "}
          <span className="dot" style={{ background: countCss(-1.3) }} /> empty, <span className="dot" style={{ background: countCss(-0.6) }} /> fewer, <span className="dot" style={{ background: countCss(0.6) }} /> more,{" "}
          <span className="dot" style={{ background: countCss(1.5) }} /> far more. A slot within a quarter of usual, or within counting noise, stays calm. Row-count and duplicate-row findings are outlined in
          their status colour. Point at a row to light up its weekday. Scroll for more tables, Ctrl+scroll or pinch to zoom, drag to pan; zoomed in, hours turn into bars with the baseline as a yellow tick.
        </p>
        {sel && loom ? (
          <section className="side-sel">
            <h3>{sel.t.name}</h3>
            <p>
              <b>
                {fmtDay(dayKeyOf(sel.g))}
                {sel.h != null ? ` ${pad2(sel.h)}:00` : ""}
              </b>
            </p>
            <table className="grid small">
              <thead>
                <tr>
                  <th />
                  <th className="num">rows</th>
                  <th className="num">earlier weeks</th>
                  <th className="num">×</th>
                </tr>
              </thead>
              <tbody>
                {sel.h != null ? <CellRow label={`${pad2(sel.h)}:00`} n={sel.t.n[selK]} b={sel.t.b[selK]} /> : null}
                <CellRow label="whole day" n={sum(selDayRows)} b={selDayBase.every((x) => x == null) ? null : sum(selDayBase)} />
              </tbody>
            </table>
            <h4>
              {sel.h != null ? `${WEEKDAYS[sel.g % 7]} ${pad2(sel.h)}:00` : WEEKDAYS[sel.g % 7]}, every week
            </h4>
            <Bars vals={slotEveryWeek.map((k) => (k < 0 ? null : sel.h != null || SL === 1 ? sel.t.n[k] : sum(sel.t.n.slice(k, k + SL))))} line={slotEveryWeek.map((k) => (k < 0 ? null : sel.h != null || SL === 1 ? sel.t.b[k] : sum(sel.t.b.slice(k, k + SL))))} hi={Math.floor(sel.g / 7)} />
            {SL === 24 ? (
              <>
                <h4>The day, hour by hour</h4>
                <Bars vals={selDayRows} line={selDayBase} hi={sel.h ?? -1} onPick={(h) => navigate(loomHash({ table: sel.t.name, day: dayKeyOf(sel.g), hour: h }), true)} />
              </>
            ) : null}
            <p className="muted small">Bars: rows; yellow: the median of the same slot in earlier weeks.</p>
            <div className="side-row">
              {sel.h != null ? (
                <button className="primary" onClick={() => propose(false)}>
                  Propose this hour…
                </button>
              ) : null}
              <button className={sel.h == null ? "primary" : ""} onClick={() => propose(true)}>
                Propose the day…
              </button>
              <a className="small" href={countsHash({ day: dayKeyOf(sel.g), pick: sel.t.name })}>
                Daily Counts ↗
              </a>
            </div>
            <FindingList title="Findings on this table that day" marks={cellMarks(sel.t.name, selStart, selEnd)} hl={findingId} tz={tz} onPick={(m) => navigate(loomHash({ table: m.f.table, day: dayOf(m.f.start, tz), hour: SL === 24 ? hourOf(m.f.start, tz) : null, finding: m.f.id }), true)} empty="None on this day." />
          </section>
        ) : null}
        {!sel ? (
          <FindingList
            title="Row-count and duplicate-row findings"
            marks={[...loomMarks].sort((a, b) => b.f.severity - a.f.severity)}
            hl={findingId}
            tz={tz}
            onPick={(m) => navigate(loomHash({ table: m.f.table, day: dayOf(m.f.start, tz), hour: SL === 24 ? hourOf(m.f.start, tz) : null, finding: m.f.id }), true)}
            empty={scan?.findings.length ? "None: the scan flagged no row counts or duplicates." : "Run the tests on the Anomalies page to see findings here."}
          />
        ) : null}
      </aside>
      {proposal ? (
        <ProposeDialog
          p={proposal}
          table={catalog.tables.find((t) => t.name === proposal.table)!}
          onCancel={() => setProposal(null)}
          onDone={async (a, ids) => {
            setProposal(null);
            if (ids.length) await onLink(ids, a.anomaly_id);
            onCreated();
          }}
        />
      ) : null}
    </div>
  );
}

function CellRow({ label, n, b }: { label: string; n: number; b: number | null }) {
  const v = ratioValue(n, b);
  return (
    <tr>
      <td>{label}</td>
      <td className="num">{fmtNum(n)}</td>
      <td className="num">{b == null ? "–" : fmtNum(b)}</td>
      <td className="num">{b == null ? "–" : <span className="mult" style={{ background: countCss(v ?? 0) }}>{fmtMult(n / Math.max(b, 1))}</span>}</td>
    </tr>
  );
}

/** Small bar chart: rows as bars, the baseline as a yellow line, one bar highlighted; clickable bars when onPick. */
function Bars({ vals, line, hi, onPick }: { vals: (number | null)[]; line: (number | null)[]; hi: number; onPick?: (i: number) => void }) {
  const W = 300;
  const Hh = 56;
  const n = vals.length;
  const mx = Math.max(1e-9, ...vals.map((v) => v ?? 0), ...line.map((v) => v ?? 0));
  const bw = W / Math.max(1, n);
  let d = "";
  line.forEach((v, i) => {
    if (v == null) return;
    d += `${d && line[i - 1] != null ? "L" : "M"}${((i + 0.5) * bw).toFixed(1)},${(Hh - (v / mx) * (Hh - 2)).toFixed(1)}`;
  });
  return (
    <svg className="loom-bars" viewBox={`0 0 ${W} ${Hh}`} preserveAspectRatio="none">
      {vals.map((v, i) =>
        v == null ? null : (
          <rect key={i} x={i * bw + 0.5} y={Hh - Math.max(v > 0 ? 1 : 0, (v / mx) * (Hh - 2))} width={Math.max(0.6, bw - 1)} height={Math.max(v > 0 ? 1 : 0, (v / mx) * (Hh - 2))} fill={i === hi ? "#ffffff" : "#3fa79c"} onClick={onPick ? () => onPick(i) : undefined} style={onPick ? { cursor: "pointer" } : undefined}>
            <title>{fmtNum(v)}</title>
          </rect>
        ),
      )}
      <path d={d} fill="none" stroke="#ffd166" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function LoomTip({ t, k, x, y, w, SL, day, marks }: { t: T; k: number; x: number; y: number; w: number; SL: number; day: string; marks: Mark[] }) {
  const n = t.n[k];
  const b = t.b[k];
  const v = ratioValue(n, b);
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 300), top: y + 14 }}>
      <b>
        {t.name} · {fmtDay(day)}
        {SL === 24 ? ` ${pad2(k % SL)}:00` : ""}
      </b>
      <div className="tip-row">
        <span>rows</span>
        <span>{fmtNum(n)}</span>
      </div>
      <div className="tip-row">
        <span>earlier weeks (median)</span>
        <span>{b == null ? "too little history" : fmtNum(b)}</span>
      </div>
      {b != null && (b > 0 || n > 0) ? (
        <div className="tip-row">
          <span>
            <span className="dot" style={{ background: countCss(v ?? 0) }} /> ratio
          </span>
          <span>{fmtMult(n / Math.max(b, 1))}</span>
        </div>
      ) : null}
      {marks.map((m) => (
        <div key={m.f.id} className="tip-row">
          <span>
            <span className="dot" style={{ background: m.color }} /> {m.f.test_label}
          </span>
          <span>{fmtSeverity(m.f.severity)}</span>
        </div>
      ))}
    </div>
  );
}

function FindingList({ title, marks, hl, onPick, tz, empty }: { title: string; marks: Mark[]; hl: string | null; onPick: (m: Mark) => void; tz: string; empty?: string }) {
  return (
    <section className="side-findings">
      <h4>{title}</h4>
      {marks.length ? (
        <ul className="flist">
          {marks.map((m) => (
            <li key={m.f.id} className={hl === m.f.id ? "hl" : ""}>
              <span className="dot" style={{ background: m.color }} title={m.status} />
              <span className="flist-text" title={m.f.text} onClick={() => onPick(m)} style={{ cursor: "pointer" }}>
                <span className="muted">
                  {m.f.table} · {dayOf(m.f.start, tz)} {pad2(hourOf(m.f.start, tz))}:00
                </span>{" "}
                {m.f.test_label} {fmtSeverity(m.f.severity)} · {brief(m.f.text)}
              </span>
              <a href={findingHash(m.f)} title="Open the finding on the Anomalies page">
                ↗
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">{empty ?? "None."}</p>
      )}
    </section>
  );
}
