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

Load problems are classified per table-day against the usual value (median of the last 12 same weekdays, or same day of month for monthly tables), measured on a log scale in robust spreads: zero rows, partial load, loaded twice, catch-up after gap, spike, unusual, public holiday.

## Source

`src/pages/*.html` are templates with placeholders (`/*COMMON_CSS*/`, `/*CORE_JS*/`, `/*UI_JS*/`, `/*ROWS_JS*/`, `/*BARS_JS*/`, `/*SCULPT_JS*/`) that `src/build.py` replaces with the shared files:

- `core.js`: 10-year business-metrics generator, quantiles, normal scores, PCA colour
- `rows.js`: 20-year pipeline row-count generator, deviation, pattern classification, incident grouping by lineage
- `ui.js`, `common.css`: zoomable 2D canvas view, tooltip, panel styles
- `bars3d.js`: stepped-strip meshes, labels, camera moves, small line charts for the 3D pages
- `sculpt.js`: weekly aggregates and scene setup for the sculptures

The two minute/day maps are self-contained and have no template parts.

```bash
cd experiments/visualizations/src
python build.py              # rebuild all pages into ../pages/
python build.py spiral.html  # rebuild one
```
