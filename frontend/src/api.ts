// API types, fetch helpers and binary tile decoding.

export type ColumnKind = "numeric" | "boolean" | "categorical" | "timestamp";

export interface ColumnInfo {
  name: string;
  kind: ColumnKind;
  role: "value" | "id" | "x";
  log: boolean;
  categories: string[];
  lo: number | null;
  hi: number | null;
  min: number | null;
  max: number | null;
  null_rate: number;
}

export interface TableInfo {
  name: string;
  /** Catalog location (meta.json); table names are unique across it. */
  database?: string;
  schema?: string;
  order?: number;
  x: string;
  key: string[];
  rows: number;
  x_min: number;
  x_max: number;
  /** rows outside [x_min, x_max]: far from the bulk of the data (placeholder timestamps) */
  strays?: number;
  /** rows whose time is empty: on no day at all */
  undated?: number;
  columns: ColumnInfo[];
}

export interface Catalog {
  /** The dataset these tables belong to (see /api/datasets). */
  dataset: string;
  generation: number;
  origin_ms: number;
  base_ms: number;
  tile_bins: number;
  top_k: number;
  tables: TableInfo[];
}

export interface WhereClause {
  column: string;
  op: string;
  values?: (string | number | boolean)[];
  value?: string | number;
  /** Classifier rules: a threshold on "value minus the other entities' median", not a filter. */
  relative?: boolean;
  /** Classifier rules: "<column> Δ", change from the entity's previous reading ÷ the others' typical change. */
  derived?: boolean;
}

export interface Predicate {
  table: string;
  time?: { column: string; start: string | null; end: string | null };
  value?: { column: string; lo: number | null; hi: number | null };
  where?: WhereClause[];
}

export interface TruthItem {
  id: string;
  type: string;
  table: string;
  columns: string[];
  predicate: Predicate;
  description: string;
  countermeasure?: { kind: string; params: Record<string, unknown> } | null;
  detectors?: string[];
  rows_affected?: number;
}

export interface Truth {
  anomalies: TruthItem[];
  decoys: TruthItem[];
}

export interface ContrastRow {
  column: string;
  kind: string;
  score: number;
  driver: string;
  median_sel?: number | null;
  median_non?: number | null;
  delta?: number | null;
  robust_z?: number | null;
  iqr_ratio?: number | null;
  null_sel?: number;
  null_non?: number;
  distinct_sel?: number;
  distinct_non?: number;
  p95_sel?: number | null;
  p95_non?: number | null;
  changes?: { value: string; share_sel: number; share_non: number }[];
  new_categories?: number;
  psi?: number;
  psi_adj?: number;
  dist?: NumericDist | CategoricalDist;
}

/** Shares of all non-null rows per bin (sel / ref), plus under/overflow and null shares as [sel, ref]. */
export interface NumericDist {
  type: "numeric";
  scale: "linear" | "log" | "int";
  edges: number[];
  sel: number[];
  ref: number[];
  under: [number, number];
  over: [number, number];
  null: [number, number];
  range?: [number | null, number | null];
  rug?: number[];
  shift?: { q: number[]; sel: number[]; ref: number[]; diff: number[]; lo: number[]; hi: number[] } | null;
}

export interface CategoricalDist {
  type: "categorical";
  items: { value: string; sel: number; ref: number; new: boolean; other?: boolean; new_share?: number }[];
  null: [number, number];
}

/** One finding of the generic scan (backend scan.py): a stretch of time where one test fired on one table. */
export interface Finding {
  id: string;
  table: string;
  test: string; // rows | duplicates | nulls | extremes | level | spread | mix | new values | shape | key reuse | column order | rules | references | sequence | column swap | time precision | digits | pile-up | distinct values | clock shift | relation
  test_label: string;
  column: string | null;
  entity_column: string | null;
  entities: string[] | null;
  value: string | null;
  start: number;
  end: number;
  grain: "hour" | "day";
  bins: number;
  severity: number; // "× normal": one scale for every test
  direction: "up" | "down";
  text: string;
  also: { test: string; severity: number; text: string; entities?: string[] | null }[];
  predicate: Predicate;
  dismissed: boolean;
  /** a person's decision that the finding is ordinary */
  dismissal: { by: string; at: number | null; comment: string } | null;
  /** the recorded anomaly a person attached this finding to */
  anomaly_id: string | null;
  /** taken out of its automatic group by a person */
  solo: boolean;
  /** rule tests: the rule the data kept until the finding, learned from the data alone */
  rule?: { test: string; column: string; text: string; applies: string; value?: string | null; expr?: string | null };
  /** gaps between two time columns: the SQL of the derived column */
  expr?: string;
  log?: boolean;
  /** clock shift and relation judge whole days */
  grid?: "day";
  pair?: [string, string];
  pile?: "value" | "length";
}

/** A finding's number over its window with and without another finding's rows, next to its earlier weeks. */
export interface Without {
  unit: "rows" | "share" | "median" | "IQR";
  value: number | null;
  without: number | null;
  n_without: number | null;
  usual: number | null;
  lo: number | null;
  hi: number | null;
}

/** Measured relations between two findings on one table (GET /api/scan/findings/{id}/related). */
export interface Relation {
  id: string;
  rows?: { this: number; other: number; shared: number };
  other_without_this?: Without;
  this_without_other?: Without;
}

export interface ScanState {
  state: "idle" | "running" | "done" | "error";
  done: number;
  total: number;
  current: string | null;
  findings: Finding[];
  started: number | null;
  finished: number | null;
  error: string | null;
  tz: string | null;
}

type Num = number | null;

/** What a finding's test measured around it: GET /api/scan/findings/{id}/context. */
export interface FindingContext {
  id: string;
  grain: "hour" | "day";
  bin_ms: number;
  tz: string;
  t: number[];
  t_end: number[];
  /** counting tests: the metric per bin (rows, or a share of rows) and its usual median and 10–90 % range */
  series?: { unit: "rows" | "share" | "value"; value: Num[]; k: Num[]; n: Num[]; usual: Num[]; lo: Num[]; hi: Num[] };
  /** numeric tests: quantiles of the column per bin; usual_* the same slot in earlier weeks; peer_* the other entities' medians */
  fan?: Record<string, Num[]>;
  log?: boolean;
  /** level and spread: the number the test watches per bin (median or IQR) with its usual value and 10–90 % range */
  dev?: { label: string; value: Num[]; usual: Num[]; lo: Num[]; hi: Num[] };
  /** extremes: the usual range, beyond which a value counts as far out */
  range?: [number, number];
  weeks: {
    unit: "rows" | "share" | "median" | "IQR" | "value";
    windows: { k: number; start: number; end: number; partial?: boolean; value: Num; count: Num; n: Num; peers: Num }[];
  };
  /** the same number per week (or several weeks per point) over all the data, weeks aligned on the finding's start */
  history: {
    unit: "rows" | "share" | "median" | "IQR";
    step_ms: number;
    windows: { k: number; start: number; end: number; partial?: boolean; value: Num; count: Num; n: Num; peers: Num }[];
  };
  breakdown:
    | null
    | { kind: "hist"; edges: number[]; log: boolean; during: number[]; before: number[]; weeks: number; range?: [number, number]; stats: Record<string, { median: Num; p25: Num; p75: Num }> }
    | { kind: "cats" | "entities"; unit: "rows" | "share"; column?: string; title?: string; what?: string; weeks: number; items: { label: string; during: number; before: number; flagged: boolean }[] }
    | { kind: "new"; values: { value: string; rows: number; first: number }[]; distinct: number; rows: number };
  examples: { columns: string[]; rows: (string | number | boolean | null)[][]; note: string; highlight: string | null; highlights?: string[] };
}

export type RefMode = "auto" | "rest" | "around" | "weekly" | "earlier" | "prev" | "window";

/** The reference a selection was compared with (contrast and PCA share it). */
export interface RefInfo {
  ref: RefMode;
  ref_label: string;
  ref_note: string | null;
  ref_windows: [number, number][];
}

export interface Pivot {
  by: string;
  columns: string[];
  groups: { group: string; n_sel: number; share_sel: number; share_non: number; cells: Record<string, { score: number; label: string }> }[];
}

export interface Contrast extends RefInfo {
  table: string;
  n_sel: number;
  n_non: number;
  /** rows in each of `ref_windows` */
  ref_counts: number[];
  rows: ContrastRow[];
  pivot: Pivot | null;
}

export interface PcaWindow {
  name: "before" | "selected" | "after";
  n: number;
  x: number[];
  t2: number[];
  q: number[];
  share_t2: number | null;
  share_q: number | null;
  median_t2?: number;
  median_q?: number;
  imputed_share?: number;
}

export interface Pca extends Partial<RefInfo> {
  error?: string;
  table: string;
  features: string[];
  log_features: string[];
  k: number;
  explained: number;
  eigenvalues: number[];
  n_ref: number;
  alpha: number;
  t2_limit: number;
  q_limit: number;
  windows: PcaWindow[];
  contributions: { column: string; q: number; q_share: number; t2: number; t2_share: number }[];
  note: string;
}

export interface ClassifyWindow {
  name: "before" | "selected" | "after";
  n: number;
  x: number[];
  /** Out-of-sample log likelihood ratio: ln p(row | selected) / p(row | reference). */
  score: number[];
  share_above: number | null;
  median_score: number | null;
}

export interface ClassifyRule {
  where: WhereClause[];
  sel_share: number;
  ref_share: number;
  lift: number;
  checked: string;
  /** False when a condition is relative to other entities: it cannot become a selection filter. */
  applicable: boolean;
}

/** Classifier two-sample test (backend classify.py). */
export interface Classify extends Partial<RefInfo> {
  error?: string;
  table: string;
  features: string[];
  excluded: { column: string; reason: string }[];
  n_sel: number;
  n_sel_used: number;
  n_ref: number;
  auc: number;
  chance_auc: number;
  verdict: "clearly different" | "slightly different" | "within normal variation" | "no different from normal";
  /** Same test on comparable ordinary periods; divergence = mean score selected − mean score reference (nats). */
  placebos: { start: number; end: number; auc: number; divergence: number }[];
  divergence: number;
  typical_divergence: number | null;
  /** Share of selected rows above the limit, and the most among comparable periods: catches short faults. */
  share_above: number;
  typical_share_above: number | null;
  /** Entity column when numeric columns were taken relative to the other entities at the same moment. */
  relative_to: string | null;
  alpha: number;
  limit: number;
  median_sel_score: number;
  windows: ClassifyWindow[];
  contributions: { column: string; logodds: number; factor: number; share: number }[];
  rules: ClassifyRule[];
  note: string;
}

export type Grain = "day" | "hour";

export interface CountEvent {
  track: string; // "__rows" or a column name
  kind: "spike" | "gap";
  i0: number;
  i1: number;
  start: number; // UTC ms
  end: number;
  cells: number;
  n: number;
  median: number; // summed baseline over the run
  multiple: number; // peak multiple in the run
}

/** Row and non-null counts on a fixed calendar grid (reporting time zone). */
export interface Counts {
  table: string;
  grain: Grain;
  tz: string;
  rule: { multiple: number; min_rows: number; gap_baseline: number };
  floor: number;
  ceiling: number;
  starts: number[];
  ends: number[];
  tracks: Record<string, { n: number[]; median: number[]; value: (number | null)[] }>;
  events: CountEvent[];
  /** rows outside the table's span (placeholder timestamps such as 1970-01-01), per cell; nothing is usual there */
  strays: StrayCell[];
  /** rows whose time is empty: in no cell */
  undated: number;
}

export interface StrayCell {
  start: number;
  end: number;
  n: number;
}

export const ROWS_TRACK = "__rows";

/** Levels of the Daily Counts calendar, decided by the data (GET /api/calendar). */
export interface CalendarPlan {
  top: "year" | "month";
  start: number;
  end: number;
  tz: string;
  /** per table: cell sizes below a day, in minutes, coarse to fine ([] = days only) */
  tables: Record<string, { rows_per_active_hour: number; steps: number[]; /** the finest step whose cells tell more than counting noise */ telling: number | null }>;
  /** days with rows far outside their table's span (1970-01-01, 1900-01-01 …): drawn as tiles outside the calendar */
  strays: (StrayCell & { table: string })[];
  /** tables with rows whose time is empty: one tile for all of them */
  undated: { table: string; n: number }[];
}

/** Rows per `step`-minute cell of one local day against the same weekday in the weeks around it. */
export interface FineCells {
  table: string;
  day: string;
  step: number;
  start: number;
  weeks: number;
  n: number[];
  median: number[];
  value: (number | null)[];
}

/** Rows per `step`-minute cell of every day of a table's span, day-major (Daily Counts, map look). */
export interface GrainCells {
  table: string;
  step: number;
  first: string; // the first local day, YYYY-MM-DD
  days: number;
  n: number[];
}

export interface ShapeInfo {
  shape: string;
  usual: boolean;
  share: number;
  count: number;
  first: number;
  last: number;
  example: string;
  /** [period index, values, example] */
  cells: [number, number, string][];
}

export interface Placeholder {
  value: string;
  what: string;
  count: number;
  cells: [number, number][];
}

/** Quantiles of a number (or of a lag, in seconds) per period, on a scale most periods fit. */
export interface Bands {
  log: boolean;
  axis: [number, number];
  /** beyond it a value is extreme */
  range: [number, number];
  median: number;
  /** 5 %, 25 %, 50 %, 75 %, 95 %: one value per period, null without values */
  q: (number | null)[][];
  /** values beyond the range: [period, values, the farthest] */
  below: [number, number, number][];
  above: [number, number, number][];
}

/** Profiles of a timestamp column (or of text that holds dates): values per class and period. */
export interface TimeProfile {
  /** nearly every value is at midnight: a date */
  day_only: boolean;
  hours: number[][] | null;
  days: number[][] | null;
  /** classes: ShapeProfile.precisions */
  precision: number[][];
  lags: (Bands & { to: string })[];
}

export interface ShapeColumn {
  table: string;
  column: string;
  kind: string;
  role: string;
  /** values that are not null, and distinct values, per period */
  nonnull: number[];
  distinct: number[];
  /** false: distinct values are estimates (± 2 %) */
  distinct_exact: boolean;
  bands: Bands | null;
  times: TimeProfile | null;
  /** exact: digit counts kept (fixed layouts); runs: each run of digits is one 9 */
  digits: "exact" | "runs";
  usual: string[];
  /** the table's rows per period (nulls are rows minus nonnull) */
  rows: number[];
  shapes: ShapeInfo[];
  /** values that probably stand for a missing one, most first; cells: [period, values] */
  placeholders: Placeholder[];
}

/** Rows per hour (or day) of every table on a weeks × weekdays grid (GET /api/loom). Cell k is slot k % slots of
 * grid day ⌊k / slots⌋, counted from `monday` in `tz`; `b` is the scan's baseline (median of the same slot in
 * earlier weeks), null outside the data [lo, hi]. */
export interface Loom {
  tz: string;
  grain: "hour" | "day";
  slots: number;
  monday: string | null;
  weeks: number;
  lo: number;
  hi: number;
  baseline_weeks: number;
  min_history: number;
  tables: { name: string; scan_grain: "hour" | "day"; n: number[]; b: (number | null)[] }[];
}

/** Every column per period: its shapes, and what else fits its type (GET /api/shapes). */
export interface ShapeProfile {
  grain: "day" | "week" | "month";
  tz: string;
  usual_share: number;
  precisions: string[];
  starts: number[];
  ends: number[];
  labels: string[];
  columns: ShapeColumn[];
}

export type Status = "proposed" | "confirmed" | "rejected" | "deployed";

export interface Anomaly {
  anomaly_id: string;
  table_name: string;
  columns: string[];
  predicate: Predicate;
  predicate_text: string;
  title: string;
  description: string;
  stats_snapshot: Record<string, any>;
  has_thumbnail: boolean;
  status: Status;
  created_at: string;
  updated_at: string;
  countermeasure: { countermeasure_id: string; kind: string; params: Record<string, unknown>; version: number; created_at: string } | null;
  history?: { from_status: string | null; to_status: string; changed_by: string; comment: string; changed_at: string }[];
  last_apply?: { run_id: string; rows_touched: number; applied_at: string; version: number } | null;
}

// ------------------------------------------------------------ datasets
// Every request names its dataset (X-Silverhand-Dataset). The choice lives in the page URL (?ds=…), so a copied
// link opens the same dataset, and in localStorage for the next visit. Switching reloads the page: every page
// and cache starts over on the new data.

export interface DatasetInfo {
  name: string;
  title: string;
  description: string;
  /** the test families whose findings dominate this dataset */
  dominant: string[];
  rows: number | null;
  tables: number | null;
  span: string | null;
  tz: string;
  loaded: boolean;
}

const DATASET_KEY = "sh.dataset";

/** The dataset requests go to; null: the server's default. */
export let currentDataset: string | null = new URLSearchParams(window.location.search).get("ds") ?? localStorage.getItem(DATASET_KEY);

function setUrlDataset(name: string | null): URL {
  const u = new URL(window.location.href);
  if (name) u.searchParams.set("ds", name);
  else u.searchParams.delete("ds");
  return u;
}

/** Called once the list of datasets is known: drops a stale choice, and writes the one in use into the URL. */
export function settleDataset(list: { default: string | null; datasets: DatasetInfo[] }): string | null {
  if (currentDataset && !list.datasets.some((d) => d.name === currentDataset)) {
    localStorage.removeItem(DATASET_KEY);
    currentDataset = null;
  }
  const name = currentDataset ?? list.default;
  if (name && list.datasets.length > 1) history.replaceState(null, "", setUrlDataset(name).toString());
  return name;
}

/** Switch to another dataset: the page reloads on it, on the same page without a selection. */
export function switchDataset(name: string): void {
  localStorage.setItem(DATASET_KEY, name);
  const u = setUrlDataset(name);
  u.hash = (window.location.hash || "#/counts").split("?")[0];
  window.location.assign(u.toString());
}

function fetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!currentDataset) return window.fetch(input, init);
  const headers = new Headers(init.headers);
  headers.set("X-Silverhand-Dataset", currentDataset);
  return window.fetch(input, { ...init, headers });
}

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      const body = await r.json();
      if (body.detail) msg = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

export const api = {
  datasets: () => window.fetch("/api/datasets").then((r) => json<{ default: string | null; datasets: DatasetInfo[] }>(r)),
  catalog: () => fetch("/api/catalog").then((r) => json<Catalog>(r)),
  truth: () => fetch("/api/truth").then((r) => (r.ok ? json<Truth>(r) : { anomalies: [], decoys: [] })),
  scan: () => fetch("/api/scan").then((r) => json<ScanState>(r)),
  startScan: () => fetch("/api/scan", { method: "POST" }).then((r) => json<ScanState>(r)),
  sample: (table: string, start: number, end: number, first: string[] = [], o: { where?: WhereClause[]; limit?: number; cols?: number } = {}) =>
    fetch(
      `/api/sample/${encodeURIComponent(table)}?${new URLSearchParams({
        start: String(start),
        end: String(end),
        first: first.join(","),
        ...(o.where?.length ? { where: JSON.stringify(o.where) } : {}),
        ...(o.limit ? { limit: String(o.limit) } : {}),
        ...(o.cols ? { cols: String(o.cols) } : {}),
      })}`,
    ).then((r) =>
      json<{ columns: string[]; rows: (string | number | boolean | null)[][]; n: number }>(r),
    ),
  soloFinding: (id: string, solo: boolean) =>
    fetch(`/api/scan/findings/${id}/solo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ solo }) }).then((r) =>
      json<{ id: string; solo: boolean }>(r),
    ),
  dismissFinding: (id: string, dismissed: boolean, comment = "") =>
    fetch(`/api/scan/findings/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dismissed, comment }) }).then((r) =>
      json<{ id: string; dismissed: boolean; dismissal: Finding["dismissal"] }>(r),
    ),
  related: (id: string) => fetch(`/api/scan/findings/${id}/related`).then((r) => json<{ id: string; relations: Relation[] }>(r)),
  linkFindings: (finding_ids: string[], anomaly_id: string | null) =>
    fetch("/api/scan/links", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ finding_ids, anomaly_id }) }).then((r) =>
      json<{ finding_ids: string[]; anomaly_id: string | null }>(r),
    ),
  findingContext: (id: string) => fetch(`/api/scan/findings/${id}/context`).then((r) => json<FindingContext>(r)),
  contrast: (predicate: Predicate, pivot?: string | null, ref: RefMode = "auto", ref_win?: [number, number]) =>
    fetch("/api/contrast", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ predicate, pivot, ref, ref_win }) }).then((r) =>
      json<Contrast>(r),
    ),
  classify: (predicate: Predicate, opts: { alpha?: number; ref_len_factor?: number; ref?: RefMode }) =>
    fetch("/api/classify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ predicate, ...opts }) }).then((r) =>
      json<Classify>(r),
    ),
  pca: (predicate: Predicate, opts: { var_target?: number; alpha?: number; ref_len_factor?: number; ref?: RefMode }) =>
    fetch("/api/pca", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ predicate, ...opts }) }).then((r) =>
      json<Pca>(r),
    ),
  anomalies: (status?: string) => fetch(`/api/anomalies${status ? `?status=${status}` : ""}`).then((r) => json<Anomaly[]>(r)),
  anomaly: (id: string) => fetch(`/api/anomalies/${id}`).then((r) => json<Anomaly>(r)),
  createAnomaly: (body: unknown) =>
    fetch("/api/anomalies", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => json<Anomaly>(r)),
  patchAnomaly: (id: string, body: unknown) =>
    fetch(`/api/anomalies/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) =>
      json<Anomaly>(r),
    ),
  deleteAnomaly: (id: string) => fetch(`/api/anomalies/${id}`, { method: "DELETE" }).then((r) => json<unknown>(r)),
  setStatus: (id: string, to: Status, comment: string) =>
    fetch(`/api/anomalies/${id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to, comment }) }).then((r) =>
      json<Anomaly>(r),
    ),
  dryrun: (id: string) =>
    fetch(`/api/anomalies/${id}/dryrun`, { method: "POST" }).then((r) =>
      json<{ rows_in: number; rows_out: number; rows_touched: number; already_applied: number; kind: string; version: number }>(r),
    ),
  counts: (table: string, grain: Grain, where?: WhereClause[]) => fetch(`/api/counts/${encodeURIComponent(table)}?grain=${grain}${whereQ(where)}`).then((r) => json<Counts>(r)),
  kinds: () => fetch("/api/kinds").then((r) => json<string[]>(r)),
  calendar: () => fetch("/api/calendar").then((r) => json<CalendarPlan>(r)),
  countsFine: (table: string, day: string, step: number, where?: WhereClause[]) =>
    fetch(`/api/counts/${encodeURIComponent(table)}/fine?day=${day}&step=${step}${whereQ(where)}`).then((r) => json<FineCells>(r)),
  countsGrain: (table: string, step: number, where?: WhereClause[]) =>
    fetch(`/api/counts/${encodeURIComponent(table)}/grain?step=${step}${whereQ(where)}`).then((r) => json<GrainCells>(r)),
  shapes: () => fetch("/api/shapes").then((r) => json<ShapeProfile>(r)),
  /** one table's columns, or a segment's, on the grid of shapes() */
  shapesOf: (table: string, where?: WhereClause[]) => fetch(`/api/shapes/${encodeURIComponent(table)}?${whereQ(where).slice(1)}`).then((r) => json<ShapeProfile>(r)),
  loom: () => fetch("/api/loom").then((r) => json<Loom>(r)),
  /** one table, or a segment of it, on the grid of loom() */
  loomOf: (table: string, where?: WhereClause[]) => fetch(`/api/loom/${encodeURIComponent(table)}?${whereQ(where).slice(1)}`).then((r) => json<Loom>(r)),
  /** the columns a table can be split by */
  splits: (table: string) => fetch(`/api/segments/${encodeURIComponent(table)}`).then((r) => json<{ table: string; columns: SplitColumn[] }>(r)),
};

/** `&where=…` for a segment's predicate clauses, or nothing. */
const whereQ = (where?: WhereClause[]) => (where?.length ? `&where=${encodeURIComponent(JSON.stringify(where))}` : "");

/** A column a table can be split by (GET /api/segments/{table}): its distinct values, empty ones, and the values with the most rows. */
export interface SplitColumn {
  column: string;
  kind: string;
  distinct: number;
  nulls: number;
  values: { value: string | number | boolean; n: number }[];
}

// ------------------------------------------------------------ binary tiles
export interface QuantileTile {
  table: string;
  level: number;
  tile: number;
  start_ms: number;
  bin_ms: number;
  bins: number;
  count: Float32Array;
  columns: Record<string, { kind: ColumnKind; fields: Record<string, Float32Array> }>;
  /** Numeric columns: rows per value bin h0…h{bins-1}, evenly spaced over range (signed-log scale for log columns). */
  density: { bins: number; range: Record<string, [number, number]> };
}

export interface RawTile {
  table: string;
  n: number;
  tooMany: boolean;
  x: Float64Array;
  rid: Float64Array;
  columns: Record<string, Float32Array>;
}

function unpack(buf: ArrayBuffer): { header: any; body: number } {
  const dv = new DataView(buf);
  const hlen = dv.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen)));
  let body = 4 + hlen;
  body += (8 - (body % 8)) % 8;
  return { header, body };
}

export async function fetchQuantileTile(table: string, level: number, tile: number, signal?: AbortSignal): Promise<QuantileTile> {
  const r = await fetch(`/api/tiles/${encodeURIComponent(table)}?level=${level}&tile=${tile}`, { signal });
  if (!r.ok) throw new Error(`tile ${r.status}`);
  const buf = await r.arrayBuffer();
  const { header, body } = unpack(buf);
  const n = header.bins as number;
  const arr = (i: number) => new Float32Array(buf, body + header.arrays[i], n);
  const columns: QuantileTile["columns"] = {};
  for (const [name, c] of Object.entries<any>(header.columns)) {
    const fields: Record<string, Float32Array> = {};
    (c.fields as string[]).forEach((f, j) => (fields[f] = arr(c.first + j)));
    columns[name] = { kind: c.kind, fields };
  }
  const density = header.density ?? { bins: 0, range: {} };
  return { table, level, tile, start_ms: header.start_ms, bin_ms: header.bin_ms, bins: n, count: arr(0), columns, density };
}

export async function fetchRawTile(table: string, start: number, end: number, limit: number, signal?: AbortSignal): Promise<RawTile> {
  const r = await fetch(`/api/raw/${encodeURIComponent(table)}?start=${start}&end=${end}&limit=${limit}`, { signal });
  if (!r.ok) throw new Error(`raw ${r.status}`);
  const buf = await r.arrayBuffer();
  const { header, body } = unpack(buf);
  if (header.too_many) return { table, n: header.n, tooMany: true, x: new Float64Array(), rid: new Float64Array(), columns: {} };
  const n = header.n as number;
  const x = new Float64Array(buf, body + header.arrays[0], n);
  const rid = new Float64Array(buf, body + header.arrays[1], n);
  const columns: Record<string, Float32Array> = {};
  for (const [name, c] of Object.entries<any>(header.columns)) columns[name] = new Float32Array(buf, body + header.arrays[c.index], n);
  return { table, n, tooMany: false, x, rid, columns };
}
