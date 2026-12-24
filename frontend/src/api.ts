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

export type KeyKind = "counter" | "spread" | "block" | "stripes" | "ranges";

/** A range of a key column's values, with its own part of the panel. */
export interface KeyBand {
  lo: number;
  hi: number;
  /** cells up */
  rows: number;
  count: number;
  red: number;
  /** the first and last period with rows */
  first: number | null;
  last: number | null;
  /** seen throughout: part of the numbering, not a finding */
  steady: boolean;
}

/** A change in how a column is numbered, from period i to last. */
export type KeyFinding = { i: number; last: number; band: number } & (
  | { what: "range"; lo: number; hi: number; rows: number }
  | { what: "restart" | "kind" | "level"; before: KeyKind; after: KeyKind; from: number; value: number }
);

export interface KeyColumn {
  table: string;
  column: string;
  /** key: the table's own key · ref: found in another table's key · entity: what a versioned table is about · id: refers to nothing found */
  mode: "key" | "ref" | "entity" | "id";
  /** share: of the column's distinct values that are there · uses: of the other key's values that the column has */
  ref: { table: string; column: string; share: number; uses: number } | null;
  distinct: number;
  count: number;
  /** rows that break the rule: a number used before (key), or one with no row there (ref) */
  red: number;
  kind: KeyKind;
  phases: { from: number; to: number; kind: KeyKind }[];
  findings: KeyFinding[];
  bands: KeyBand[];
  /** period, cell from the bottom (through all bands), rows, red rows; four numbers per cell, by period */
  cells: number[];
}

/** Every key column on the period grid of Value Shapes (GET /api/keys). */
export interface KeyProfile {
  grain: "day" | "week" | "month";
  tz: string;
  starts: number[];
  ends: number[];
  labels: string[];
  columns: KeyColumn[];
}

export interface KeyVerdict {
  subject: string;
  target: string;
  verdict: "confirmed" | "rejected";
}

/** Rows per hour (or day) of every table on a weeks × weekdays grid (GET /api/loom). Cell k is slot k % slots of
 * grid day ⌊k / slots⌋, counted from `monday` in `tz`; `b` is the baseline (median of the same slot in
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
  tables: { name: string; slot_grain: "hour" | "day"; n: number[]; b: (number | null)[] }[];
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

/** what Flag for review filed in the rules repo (SILVERHAND_RULES_REPO), when one is set */
export interface Filed {
  issue_number: number;
  issue_url: string;
  rule_id: string | null;
  rule_path: string | null;
  /** rules proposed together: one file each, in one pull request */
  rule_paths?: string[];
  pull_number: number | null;
  pull_url: string | null;
  pull_error: string | null;
  labels: string[];
  /** what it covers in silver at filing time */
  impact: { rows: number; matches: number; touched: number | null; kind: string | null } | null;
}

/** a proposal filed as an issue in the rules repo, and what became of it */
export interface ProposalInfo {
  number: number;
  title: string;
  url: string;
  status: "proposed" | "in-review" | "deployed" | "dismissed" | "closed";
  /** the verdict on it, from the issue's labels (null: filed before there was triage) */
  triage: "needs-triage" | "confirmed" | "expected" | "duplicate" | "unclear" | null;
  /** what it looks like, in words */
  symptom: string | null;
  created_at: string;
  closed_at: string | null;
  table: string | null;
  columns: string[];
  scope: "standing" | "one-off" | null;
  predicate: Partial<Predicate>;
  rule_id: string | null;
  pull: { number: number; url: string; state: string; draft: boolean; merged: boolean } | null;
  /** the time it covers, ms; null: open at that end (both null: no time) */
  start: number | null;
  end: number | null;
}

export interface OpenIssue {
  number: number;
  title: string;
  url: string;
  created_at: string;
  has_fix: boolean;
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

/** GET /api/loading: the dataset's tables while they load into the server */
export interface Loading {
  /** share done, by bytes of the tables' files */
  fraction: number;
  table: string | null;
  tables_done: number;
  tables: number;
}

export const api = {
  datasets: () => window.fetch("/api/datasets").then((r) => json<{ default: string | null; datasets: DatasetInfo[] }>(r)),
  catalog: () => fetch("/api/catalog").then((r) => json<Catalog>(r)),
  /** how far the dataset's tables are in loading (null: they are not); answers at once */
  loading: () => fetch("/api/loading").then((r) => json<{ loading: Loading | null }>(r)),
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
  createAnomaly: (body: unknown) =>
    fetch("/api/anomalies", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => json<Anomaly & { github: Filed | null }>(r)),
  /** every proposal of this dataset in the rules repo (none without one); fresh: not the server's last listing */
  proposals: (fresh = false) =>
    fetch(`/api/proposals${fresh ? "?fresh=true" : ""}`).then((r) => json<{ repo: string | null; proposals: ProposalInfo[]; error?: string }>(r)),
  /** the rules repo proposals go to (null: recorded locally only), and its open proposals on this table */
  issues: (table: string) => fetch(`/api/issues?table=${encodeURIComponent(table)}`).then((r) => json<{ repo: string | null; open: OpenIssue[]; error?: string }>(r)),
  counts: (table: string, grain: Grain, where?: WhereClause[]) => fetch(`/api/counts/${encodeURIComponent(table)}?grain=${grain}${whereQ(where)}`).then((r) => json<Counts>(r)),
  /** what a finding can look like: key → words */
  symptoms: () => fetch("/api/symptoms").then((r) => json<Record<string, string>>(r)),
  kinds: () => fetch("/api/kinds").then((r) => json<string[]>(r)),
  calendar: () => fetch("/api/calendar").then((r) => json<CalendarPlan>(r)),
  countsFine: (table: string, day: string, step: number, where?: WhereClause[]) =>
    fetch(`/api/counts/${encodeURIComponent(table)}/fine?day=${day}&step=${step}${whereQ(where)}`).then((r) => json<FineCells>(r)),
  countsGrain: (table: string, step: number, where?: WhereClause[]) =>
    fetch(`/api/counts/${encodeURIComponent(table)}/grain?step=${step}${whereQ(where)}`).then((r) => json<GrainCells>(r)),
  shapes: () => fetch("/api/shapes").then((r) => json<ShapeProfile>(r)),
  /** one table's columns, or a segment's, on the grid of shapes() */
  shapesOf: (table: string, where?: WhereClause[]) => fetch(`/api/shapes/${encodeURIComponent(table)}?${whereQ(where).slice(1)}`).then((r) => json<ShapeProfile>(r)),
  /** every key column over time */
  keys: () => fetch("/api/keys").then((r) => json<KeyProfile>(r)),
  keyVerdicts: () => fetch("/api/keys/verdicts").then((r) => json<KeyVerdict[]>(r)),
  /** confirm or reject a learned reference; null takes it back */
  judgeKey: (v: { subject: string; target: string; verdict: KeyVerdict["verdict"] | null }) =>
    fetch("/api/keys/verdicts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) }).then((r) => json<KeyVerdict[]>(r)),
  loom: () => fetch("/api/loom").then((r) => json<Loom>(r)),
  /** one table, or a segment of it, on the grid of loom() */
  loomOf: (table: string, where?: WhereClause[]) => fetch(`/api/loom/${encodeURIComponent(table)}?${whereQ(where).slice(1)}`).then((r) => json<Loom>(r)),
  /** the columns a table can be split by */
  splits: (table: string) => fetch(`/api/segments/${encodeURIComponent(table)}`).then((r) => json<{ table: string; columns: SplitColumn[] }>(r)),
  /** a number column's values on the value filter's axis */
  values: (table: string, column: string) => fetch(`/api/values/${encodeURIComponent(table)}/${encodeURIComponent(column)}`).then((r) => json<ValueHistogram>(r)),
  /** the column's value closest to v: where a dragged notch lands */
  valueNearest: (table: string, column: string, v: number) =>
    fetch(`/api/values/${encodeURIComponent(table)}/${encodeURIComponent(column)}/nearest?v=${v}`).then((r) => json<{ value: number | null }>(r)),
  /** the rows that share the values of the key columns (null: the table's recorded key) */
  duplicates: (table: string, o: { key: string[] | null; where?: WhereClause[]; pattern?: string | null; on?: string | null; limit?: number }, signal?: AbortSignal) =>
    fetch(
      `/api/duplicates/${encodeURIComponent(table)}?${new URLSearchParams({
        ...(o.key ? { key: JSON.stringify(o.key) } : {}),
        ...(o.where?.length ? { where: JSON.stringify(o.where) } : {}),
        ...(o.pattern != null ? { pattern: o.pattern } : {}),
        ...(o.on ? { on: o.on } : {}),
        ...(o.limit ? { limit: String(o.limit) } : {}),
      })}`,
      { signal },
    ).then((r) => json<DuplicateRows>(r)),
  /** how unique each column is by itself */
  relations: () => fetch("/api/relations").then((r) => json<{ tz: string; relations: Relation[] }>(r)),
  /** example rows of one bar for a rule of relations() */
  relationRows: (r: Relation, on: string, signal?: AbortSignal) =>
    fetch(`/api/relations/${encodeURIComponent(r.table)}/rows?${new URLSearchParams({ kind: r.kind, a: r.a, b: r.b, by_day: String(r.by_day), on })}`, { signal }).then((x) => json<RelationRows>(x)),
  duplicateColumns: (table: string, where: WhereClause[], signal?: AbortSignal) =>
    fetch(`/api/duplicates/${encodeURIComponent(table)}/columns${where.length ? `?${new URLSearchParams({ where: JSON.stringify(where) })}` : ""}`, { signal }).then((r) =>
      json<{ table: string; columns: ColumnRepeats }>(r),
    ),
  /** what bands of conditions on a number column would set to NULL */
  valuePreview: (body: { table: string; column: string; bands: FilterBand[]; focus: number | null }, signal?: AbortSignal) =>
    fetch("/api/values/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal }).then((r) => json<ValuePreview>(r)),
};

/** A field whose value sets the rows that break a rule apart: the share of them that holds it, and of the others at the same time. */
export interface RelationField {
  column: string;
  /** midnight: a time cut to its day */
  op: "in" | "is_null" | "midnight";
  value: string | number | boolean | null;
  bad: number;
  others: number;
}

/** A rule between two columns that nearly every row follows (GET /api/relations). */
export interface Relation {
  id: string;
  table: string;
  /** order: `a` is never after `b`; lookup: each `a` has exactly one `b` */
  kind: "order" | "lookup";
  a: string;
  b: string;
  /** an order of times where one holds days only: compared by the day */
  by_day: boolean;
  /** rows with both values, and those that break the rule */
  rows: number;
  broken: number;
  grain: "day" | "week";
  buckets: string[];
  counts: number[];
  breaks: number[];
  /** the shortest time that holds most breaking rows, where that is a short part of the whole; the first and last bar */
  window: { from: string; to: string; share: number } | null;
  fields: RelationField[];
  /** how far off they are: ms too early, or the values mixed up */
  off: { median: number; max: number; always: number[] | null } | { kinds: number; top: { a: string; b: string; usual: string; share: number } } | null;
  /** the last bar with breaking rows */
  last: string | null;
  /** what a finding is filed with; from/to in ms, `rows` it covers and `broken` among them */
  scope: { from: number; to: number; where: WhereClause[]; rows: number; broken: number } | null;
}

export interface RelationRows {
  table: string;
  on: string;
  columns: string[];
  rows: { bad: boolean; /** of a lookup: what `b` usually is for this `a` */ usual: unknown; cells: unknown[] }[];
}

/** GET /api/duplicates/{table}/columns: rows that repeat a value of the column (0: it is unique) and rows where it is
 * empty. A column that mostly repeats is left out. */
export type ColumnRepeats = Record<string, { repeats: number; empty: number }>;

/** Duplicates (GET /api/duplicates/{table}): the rows that share the values of `key`, and what differs among them. */
export interface DuplicateRows {
  table: string;
  key: string[];
  columns: string[];
  rows: number;
  /** rows left out: their key is empty */
  empty: number;
  /** keys that occur more than once, the rows that have one, and those beyond the first of each */
  groups: number;
  inside: number;
  extra: number;
  /** so many rows share theirs that the key does not make a row unique: nothing below is compared */
  broad: boolean;
  /** duplicates by the columns that differ, the most frequent first; `rest` have another pattern */
  patterns: { id: string; columns: string[]; extra: number; by: string | null; median: number | null }[];
  rest: number;
  /** the chart: the first day of each bar, its rows, and its duplicates */
  grain: "day" | "week";
  buckets: string[];
  counts: number[];
  dupes: number[];
  /** what the picked pattern and bar keep to; from/to in ms */
  shown: { groups: number; extra: number; from: number | null; to: number | null; undated: number; differs: Record<string, number> } | null;
  /** gaps: ms from each row to the next, by the time column `by`; median: of all groups with the same pattern */
  sample: { n: number; differs: string[]; rows: (string | number | boolean | null)[][]; by: string | null; gaps: (number | null)[]; median: number | null }[];
  /** any row, where nothing repeats */
  example: (string | number | boolean | null)[] | null;
}

/** The value filter's axis: [lo, hi] (the usual range) in the middle, linear or log, and a log tail on each side up to
 * min and max, taking tl and tr of the width (0 where nothing lies beyond the range). */
export interface ValueAxis {
  log: boolean;
  lo: number;
  hi: number;
  min: number;
  max: number;
  tl: number;
  tr: number;
}

/** GET /api/values/{table}/{column} */
export interface ValueHistogram {
  table: string;
  column: string;
  x: string;
  rows: number;
  values: number;
  nulls: number;
  axis: ValueAxis | null;
  bins: number;
  hist: number[];
  /** the most frequent values: [value, rows] */
  top: [number, number][];
}

/** One condition on a column's values; becomes one rule. start/end: naive UTC, as in a predicate. */
export interface FilterBand {
  kind: "notch" | "high" | "low" | "band";
  value?: number;
  lo?: number;
  hi?: number;
  start?: string | null;
  end?: string | null;
  where?: WhereClause[];
  on?: boolean;
}

export interface ValueStats {
  values: number;
  mean: number | null;
  median: number | null;
  p99: number | null;
  min: number | null;
  max: number | null;
}

/** Rows right inside or outside an edge of a band: [value, time in ms], or [value, rows] where `counts`. */
export interface ValueEdge {
  edge: number;
  side: "eq" | "ge" | "le";
  inside: boolean;
  counts?: boolean;
  rows: [number, number][];
}

/** POST /api/values/preview */
export interface ValuePreview {
  predicates: Predicate[];
  matches: number[];
  /** per band, matches per period of the Value Shapes grid */
  periods: number[][];
  /** per band, per period: the values it judges among (its time window and segment), for the share it takes */
  among: number[][];
  /** [bin, band, rows]: matched values on the axis, each row with the first band that matches it */
  hist: [number, number, number][];
  stats: { rows: number; before: ValueStats; after: ValueStats };
  near: ValueEdge[];
}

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
