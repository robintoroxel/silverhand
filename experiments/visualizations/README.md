# Visualisation experiments

Exploratory pages for looking at a whole warehouse's history at once, built on synthetic data. Each file in `pages/` is a standalone HTML page: open it in a browser. The 3D pages load three.js (r128) from a CDN; the fonts come from Google Fonts.

## Pages

### Business metrics (30 synthetic tables, 68 numeric columns)

| Page | What it is |
|---|---|
| `thirty-years-minute.html` | Zoomable nested heat map, 1996–2025 down to the minute (years › months › days › 4×6 hours › minutes). Messy data: late launches, gaps, double loads, stuck sensors, holidays, DM→EUR switch. Colour = position in the 68-dimensional quantile space (normal scores → PCA → OKLab), or a 1D quantile ramp. |
| `ten-years-day.html` | The same map, 2016–2025 at day grain. |
| `spiral.html` | Ten years wound into a spiral, one turn per year; days split into table rings or column strands when zoomed. |
| `ridges.html` | 3,653 stacked "pulsar" ridgelines, one per day across the 68 columns. |
| `ridges3d.html` | The ridgelines in rotatable 3D with time as depth: lines, faceted mesh with movable sun and shadows, or smooth surface. |
| `land.html` | UMAP-style layout of days rendered as a relief map (density = height). Decorative. |
| `islands.html` | Honest version: trend removed, Louvain communities on the kNN graph, each island named from its days and backed by evidence (weekday mix, timeline, columns that differ, cohesion). |
| `flowers.html` | Calendar meadow: one flower per day, one petal per table. |
| `rhythm.html` | Daily-rhythm landscape: 3 years of quarter-hours × 4 metrics; deviation in robust spreads vs the median of the last 8 same weekdays, events, unexplained 2-hour surprises. |

### Pipeline loads (20 years of daily new-row counts, 30 tables in source → staging → mart lineage)

| Page | What it is |
|---|---|
| `monitor3d.html` | 3D load monitor: one lane per table in lineage order, days in depth with month/year gaps, lineage graph, incidents grouped per day with root table and downstream impact. |
| `calendar3d.html` | One table as a 3D calendar: 53 weeks × 7 days across, 20 years deep. |
| `pipemap.html` | 2D nested heat map: years › months › days › 30 table cells; blocks glow with their worst load problem. |
| `nested3d.html` | 3D nested variant (month blocks of mini monitors). |
| `column.html` | Sculpture: fluted column, height = time, flute = table, thickness = volume, problems as scars. |
| `helix.html` | Sculpture: widening spiral tower, one turn per year; from above a 20-ring spiral calendar. |
| `galaxy.html` | Sculpture: every day a star placed by PCA of the 30 tables' deviations; core of normal days, labelled outliers. |

### Value-level checks (10 tables, 67 columns, 120 daily batches of raw string values)

| Page | What it is |
|---|---|
| `checkmap.html` | Zoomable check matrix: tables › columns › 13 checks × 120 batches, with a batch-size strip per table. "New problems" lights cells where a batch breaks the column's own learned rule clearly more often than usual; "Standing dirt" shows chronic rule breaks. Click a cell for the rate chart, offending values, a proposed control-schema rule and a verdict (open / real problem / expected, kept in localStorage). |
| `fingerprints.html` | Every column as a 13-spoke star (spoke = how often a check is broken, rim marks = batches where a problem appeared, core = learned type). Laid out by profile similarity, so keys, references, categories, dates, amounts and free text group themselves; click for the contract learned from the values. |
| `shapes.html` | Shape river: each value reduced to its shape (A, a, 9) and every column drawn as a stacked bar per batch. Usual shapes in slate, rare shapes in hot hues, disguised nulls amber, nulls black; format switches, dropped leading zeros, cents and truncation show up as colour changes. |

The 13 checks need no domain knowledge; each learns its rule from the column first: true nulls, disguised nulls (`n/a`, `-`, `9999`, `1900-01-01`…), mixed types (main type by majority), rare shapes (shapes making up ≥ 5% of a typical batch count as usual), text hygiene (stray spaces, control characters, UTF-8 read as Latin-1), spelling variants (case, spacing and punctuation variants of a main spelling), new values (not seen in the first two weeks), outliers (beyond 10 robust spreads of the first three weeks), distribution shift (median or value mix against the first three weeks), truncation (values pile up at a length shorter than they used to reach), duplicate keys (columns that are unique per batch), orphan references (values that first appeared in another table's key column) and time order (date pairs where one is almost always on or after the other, and dates that never lie after the batch date). A batch is flagged when its rate exceeds the column's lower-quartile rate by more than 3 points, 4 median deviations and a binomial noise margin. Twenty problems are planted in the generator (`QUAL.LOG`); the checks never read that list.

Load problems are classified per table-day against the usual value (median of the last 12 same weekdays, or same day of month for monthly tables), measured on a log scale in robust spreads: zero rows, partial load, loaded twice, catch-up after gap, spike, unusual, public holiday.

## Source

`src/pages/*.html` are templates with placeholders (`/*COMMON_CSS*/`, `/*CORE_JS*/`, `/*UI_JS*/`, `/*ROWS_JS*/`, `/*BARS_JS*/`, `/*SCULPT_JS*/`, `/*QUAL_JS*/`) that `src/build.py` replaces with the shared files:

- `core.js`: 10-year business-metrics generator, quantiles, normal scores, PCA colour
- `rows.js`: 20-year pipeline row-count generator, deviation, pattern classification, incident grouping by lineage
- `ui.js`, `common.css`: zoomable 2D canvas view, tooltip, panel styles
- `bars3d.js`: stepped-strip meshes, labels, camera moves, small line charts for the 3D pages
- `sculpt.js`: weekly aggregates and scene setup for the sculptures
- `quality.js`: raw-value warehouse generator (10 tables, 120 batches), semantics-free profiling, 13 checks, findings and rule proposals

The two minute/day maps are self-contained and have no template parts.

```bash
cd experiments/visualizations/src
python build.py              # rebuild all pages into ../pages/
python build.py spiral.html  # rebuild one
```
