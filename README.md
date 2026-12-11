# Silver Hand

Anomaly management, integrated into the ETL silver layer. See [docs/plan.md](docs/plan.md).

Version 1 runs fully locally on synthetic data with planted anomalies.

## Quick start

```bash
uv sync --all-packages                 # Python workspace: lib, synth, backend
uv run silverhand-synth                # data/raw, data/silver, data/clean, truth.json, meta.json
(cd frontend && npm install && npm run build)
uv run silverhand-api                  # http://127.0.0.1:8000 (serves the built frontend)
```

For frontend development, run `npm run dev` in `frontend/` (Vite on :5173, proxies `/api` to :8000).

The end-to-end loop:

1. **Explore** (`#/eda`). Every column is a track on a shared time axis.
   - The left side is the catalog tree: database ▸ schema ▸ table ▸ columns, from `database` / `schema` in `meta.json`. Click a database or schema row to collapse it; a collapsed group keeps showing the finding ticks of its tables in its lane. Table names stay unique across the catalog.
   - Fold any track to a thin strip that still draws its data, like folding a track in a DAW: click its ▾. Alt+click folds or unfolds every track of that table; Alt+U folds or unfolds all tracks. Collapsed and folded state is remembered in the browser. Selecting something in a hidden table opens its database and schema.
   - The wheel scrolls the tracks. Ctrl+wheel or a trackpad pinch zooms time; Shift+wheel, a sideways swipe or a drag pans it. The view stops at the data range, with a small margin.
   - Zoomed out, numeric tracks show a density: each time bin is split into 16 value bins, shaded by row count, with the median as a line. Category tracks show stacked shares; booleans, the share of true. A red strip marks nulls. Bins are never narrower than what holds about 30 rows of that table on average, so sparse tables stay readable. Zoomed in to about 2.5 rows per pixel (or at any zoom for tables under 40k rows), it crossfades to raw dots.
   - A numeric track's value range is its 3×IQR fences, capped at p0.5/p99.5, so a few sentinels or a unit change don't squash the rest. Values outside are clipped to the edge.
   - **Run tests** (in the toolbar of the **Anomalies** page) scans every table with generic statistical tests that need no domain knowledge and no column semantics. A progress bar shows the test that is running, and findings appear in the list on that page as each table finishes. The tests are:
     - row count (spikes, gaps, backfills);
     - exact duplicate rows;
     - null share;
     - extreme values: share outside 3×IQR fences, on the log scale for log columns;
     - level shift: the median, at 1 h / 6 h / 1 d / 1 w scales;
     - spread change: the IQR;
     - category mix: also for numeric columns whose top 12 values hold 99 % of rows;
     - new values: categories first seen after a two-week warm-up.

     Rows go into hour bins (≥ 40 rows/hour on average) or day bins in the reporting time zone. Each bin is compared with the median of the same weekday (and hour) over the previous six weeks, and with the same day of month / days-before-month-end, so month-end habits don't fire. Where a categorical column splits a table evenly (devices), rows, nulls, level and spread also run per entity, level relative to the other entities so shared swings such as weather cancel.

     Share tests (nulls, extremes, category mix, duplicates) test against an expectation with a floor, so a value that is usually absent doesn't make one row look infinitely unusual; the finding's words quote the earlier weeks as they were ("232 of 39,883 rows, none in the same slot of earlier weeks"), never the floor. The detail view adds the counts behind a share and how many rows the finding's bins hold compared with the bins around it, since a share can move because a bulk load of different rows arrived.

     Every finding has one **severity, "× normal"**, so all tests rank on one scale. For counts it is (observed+1)/(expected+1), or the inverse for drops, gated by a Poisson tail and by the series' own overdispersion. For level it is the shift in units of its typical movement. For spread it is the IQR ratio.

     Consecutive bins merge into one finding. Findings of one test merge across entities, and on one column only the strongest test is kept (the others are listed). Click a finding to open its detail view at the bottom of the page (↑/↓ step through the list, Esc closes it). The view shows the finding in context, for every test:
     - **around the finding**: the number the test watches per bin (rows, a share, the median, the IQR) against its usual 10–90 % range: the same weekday and hour in earlier weeks; for shares, the range expected for that many rows; per entity, given the other entities. **vs usual** plots the distance from the usual value in units of that range, so the band is a flat strip (the default when the usual range has some width); **absolute** plots the number itself (the default for numbers that are usually exactly 0, such as new values or duplicates); **values** (numeric columns) plots the column's median, middle 50 % and 90 % per bin against the usual middle 50 % or the other entities' medians (for extremes also min, max and the usual range's edges). The finding's most extreme bin is labelled with its real value. The finding's bins that are more than 3 ranges out get a dot. A zoom on the finding sits under an overview of the whole context (drag in it to zoom elsewhere, double-click to reset); share charts have a strip of rows per bin. The axis turns to a log around the usual value when the data strays far beyond the usual range;
     - **the same window in other weeks**: the finding's number next to the same window 1–6 weeks earlier and one week later;
     - **over all the data**: the same number per week (weeks aligned on the finding's start; several weeks per point for long tables), the finding's week in yellow: a one-off, the start of something that stays (a value that first appears in a bulk load and then becomes common), or a habit;
     - **what it is made of**: the values' histogram (numeric tests, with the usual range for extremes), the category shares (mix), the new values with their first sighting, or the entities (rows, nulls, duplicates), each during the finding vs. the earlier weeks;
     - **example rows**: the null, far-out, duplicated or new ones where the test singles rows out, a sample otherwise.

     - **related findings, measured, not interpreted**: for every finding on the same table that overlaps it in time, how many flagged rows the two share, and each one's number over its window with the other's rows left out, next to its earlier weeks ("40,043 → 39,914, still outside its earlier weeks' range"; "nothing of its window is left without those rows"). Findings at the same time in other tables, and the same test and column at other times, are listed too. Nothing is called a cause, root or incident: shares add up to one, a common outside cause moves several things at once, and which of two findings "explains" the other is often symmetric. Above the chart, an "also here" lane shows the table's other findings in view: solid where a measured tie exists, faint where they only overlap in time; click one to open it.

     **Automatic groups.** Findings on the same table whose windows match (start and end within one bin of the group's most severe finding) are folded into one row of the list, "▸ 6 findings · same window": they are about the same rows, and nothing more is claimed. There is no chaining (a long finding that merely overlaps stays out and is listed next to the group as overlapping) and nothing groups across tables. The group's detail view (`#/manage?group=<table>~<start>~<end>`) shows:
     - one sentence that restates what was measured, volume first: "40,043 rows arrived in 60 min (usually ~43). Among them: source_system = app 0.03% (usually 30%); …". Findings whose strongest bin is no further from usual than the strongest bin around them are named as mild at the end;
     - **how far from usual**, every finding on one log axis: its number in the window ÷ the same window in earlier weeks (median), with the earlier weeks' range as a grey bar, "none now" and "new" slots at the ends, and mild ones as hollow dots;
     - **on one time axis**, strongest first and the mild ones folded: each finding's own number on its own scale with its usual range, the window in the accent colour and the rest quiet, its "usual → now" written beside the window, the rows per bin underneath, and lanes for findings that overlap without being in the group (**window** / **context** zoom). Hover reads every row at one bin; click a bin for its rows;
     - **rows**: a sample of the window, or of the clicked bin (`GET /api/sample/{table}?start=&end=`);
     - **what the window's rows are made of**: for the columns a category-mix finding is about, the value shares in the window next to earlier weeks;
     - **measured between them** (flagged rows in common, and whether leaving one's rows out moves the other's number) and the Explore contrast table with the flagged columns marked, both foldable;
     - **Propose as one anomaly…** (Explore opens with the window selected and the dialog seeded; every member is attached once it is recorded), **Dismiss all…** with one reason, and **take out** per finding (kept in `data/scan.json` across reruns; **put back** from the finding's view).

     Grouping beyond that is yours: **Attach to anomaly…** attaches the finding, and the related ones you ticked, to a recorded anomaly (kept in `data/scan.json` across reruns; they fold under the anomaly in the list, and their ticks take its status). Proposing an anomaly from a finding attaches that finding.

     The selected finding (and a non-default chart view) is in the URL, `#/manage?finding=<id>&table=…&start=…&end=…`; **Copy link** copies it. The id hashes table, test, column, entities, value and start, so it survives reruns on the same data; a link to a finding the current scan does not have says so and offers the time range in Explore.

     Deciding on a finding:
     - **Propose as anomaly…** promotes it: Explore opens on the finding with the propose dialog already open, its title, description and column taken from the finding. The predicate is the finding's; edit the selection there before proposing if it should cover more or less. Nothing is recorded automatically: a finding's predicate is not always a safe target for a countermeasure.
     - **Dismiss…** records that it is ordinary, with an optional reason: who, when and why are kept in `data/scan.json` by finding id, so the decision survives reruns on the same data. **Reopen** withdraws it.
     - **Open in Explore ↗** zooms the Explore page to the finding and selects it, to look closer.

     The context comes from `GET /api/scan/findings/{id}/context`.

     Results, dismissals and attachments persist in `data/scan.json`; open findings never go into `data/control.sqlite`. On the planted data, 20 of the 22 anomalies are found in ~10 s. The two misses, a correlation break and scattered fat-finger rows, need relationships or semantics.
   - **Finding ticks** on the time axis (and on the track each was found in, with a thin bar for its extent) are coloured by status:
     - violet: open (the scan flagged it, nobody has decided);
     - once an anomaly is recorded over it, that anomaly's status (yellow proposed, blue confirmed, green deployed, grey rejected). A finding belongs to an anomaly when it is attached to it, or when it is on the same table and overlaps in time; a rejected anomaly only keeps the findings attached to it;
     - dark grey: dismissed.

     Hover a tick for the finding.
   - Switch the toolbar from **values** to **row counts** to turn every track into a strip of calendar cells: rows per cell, or non-null values per cell for a column. Cells are days (or hours, with the **hour** toggle) in the reporting time zone, `Europe/Berlin` by default, from `meta.json`, overridable with `SILVERHAND_TZ`. Each cell is coloured by n ÷ the median of the same weekday (and hour) over ±9 weeks, centred and zero-filled, on a log scale clamped to 0.05×–100×. Near 1× stays dark, cyan means nothing arrived, orange and red mean spikes. Cells are flagged as events when:
     - **day spike:** > 10× and ≥ 100 rows;
     - **hour spike:** > 2.5× and ≥ 50 rows;
     - **gap:** 0 rows where the median is ≥ 10.

     Unfinished periods and partly covered edge cells are left blank. Events get size-scaled markers, with a green ring if an anomaly record already covers them. They are listed in a panel below the timeline. Click one to zoom in and select it.
2. **Select.** Shift+drag selects a time range. Its edges snap to finding ticks within 10 px, with a small triangle showing the snap; hold Alt to place them freely. Selections are [start, end): a left edge snaps to where a finding begins and a right edge to where it ends, so snapping both edges onto one tick selects the whole finding. In a numeric track, drag up or down as well to select a value range too (time × value). The detail panel then shows:
   - a contrast table of the selection vs. a reference, with an optional pivot. The reference is a matched window from before the selection, shaded blue on the timeline. PCA is fitted on it too, and rows of recorded (not rejected) anomalies never count as reference.
     - Under a day: the same clock window on each of the 7 previous days.
     - Longer: the preceding period, about 3× as long, in whole days.
     - Open-ended: up to 28 days before the start.
     - Too little data before the selection: the period after it, with a note.

     The selection's category filters carry over, so dev-07 is compared with dev-07. The API also accepts `ref=rest|around|weekly`.

     Each row draws both distributions on shared bins: the reference in grey, the selection as an outline. Side slots hold values below or above the column's usual p0.5–p99.5 range (where sentinels and unit changes land) and nulls. Rows rank by the strongest of robust z, null shift, spread and PSI on those same bins. PSI is reduced by what sampling noise alone would give, so a 12-row selection doesn't look dramatic by chance. Click a row for a larger histogram (with every value marked when the selection is small) and a shift function: selected minus reference per quantile, with a bootstrap band and a one-line reading (level shift, unit change, spread, tails only),
   - two tabs on the right, both plotted for the before | selected | after windows (`context ×` sets their length), zoomable (Ctrl+wheel or pinch, drag to pan, double-click resets), with the finding ticks above:
     - **Classifier** (default): a LightGBM model learns to tell selected rows from reference rows on all columns at once: numeric, categorical, boolean, nulls and their combinations. Everything it reports is out-of-sample (5-fold cross-fitting): a score per row (how many times more likely the row is under the selection than the reference), a limit at the reference's (1−α) quantile and the share of each window above it, AUC against what chance gives, per-column contributions (TreeSHAP) and up to three rules in real values, checked on held-out rows, that a click turns into filters. A verdict compares the selection with up to three comparable ordinary periods (same length, nearby, each against its own reference), on both the average separation and the share of rows above the limit: *clearly different*, *slightly different*, *within normal variation* (as different as ordinary periods are, e.g. weather) or *no different from normal*. Id-like columns, columns that follow time and the columns that define the selection are left out. When the selection picks some devices (the table's entity column), numeric columns are taken relative to all devices at the same moment, (value − median) / spread, and each also gets "Δ", the change from the device's previous reading relative to the others' typical change: weather and table-wide changes cancel, each device is compared with its own past, and a stuck or oscillating sensor shows in how its readings move. Rules on such columns are shown but cannot become filters.
     - **PCA**: T²/Q fitted on the reference, with Q contributions.
3. **Propose anomaly…** saves the predicate, a stats snapshot, a thumbnail and a suggested countermeasure.
4. **Anomalies** (`#/manage`). One list and one lifecycle for recorded anomalies and scan findings: **open** (the scan flagged it) → **proposed** (a person recorded it) → **confirmed** → **deployed**; or **dismissed** (a finding judged ordinary) or **rejected** (a recorded anomaly turned down).
   - Recorded anomalies come first, ordered by status (proposed, confirmed, deployed, rejected), then newest first; **▸ N findings** unfolds the scan findings under each. Open findings follow, most severe first, then dismissed ones.
   - The list fills the page until a row is selected; then a bar splits it from the detail view. Drag the bar to share the height (remembered in the browser); double-click it to reset.
   - The status buttons above the list show or hide each status (rejected and dismissed are hidden by default; the choice is remembered), next to a table filter.
   - Click an anomaly for its detail view below: confirm, deploy, roll back or reject, with a comment for the history; dry run; edit the countermeasure (each edit is a new version, locked while deployed); its findings, each opening the finding's own view; the snapshot taken at proposal; history; delete. The selected anomaly is in the URL, `#/manage?anomaly=<id>`.
5. Run the ETL job:
   ```bash
   uv run python examples/etl_job.py
   ```
   It reads `data/raw`, applies the deployed countermeasures, writes `data/silver` and logs the rows touched. The app reloads on its own and the anomaly's detail view shows "touched N rows in the last ETL run".

Tick **show planted anomalies** in the toolbar to overlay `truth.json`: red for planted anomalies, green for decoys. Click a marker to select it.

## Layout

| Path | What |
|---|---|
| `lib/silverhand/` | ETL library: predicates, 9 declarative countermeasures, control schema, `sh.connect(...).apply(df, table=...)` |
| `synth/` | `silverhand-synth`: seeded generator with 22 planted anomalies and 4 decoys |
| `backend/` | FastAPI: catalog, LOD quantile and density tiles, raw tiles, generic scan (background job), contrast with distributions, PCA, anomaly CRUD and workflow, dry run |
| `frontend/` | Vite + React + TS, raw WebGL2 renderer (`src/gl/renderer.ts`) |
| `examples/etl_job.py` | Demo silver job |
| `tests/` | Ground-truth tests: contrast ranks the planted column first, Q catches the correlation break, `apply` restores clean values and is idempotent |

`uv run pytest` runs the tests. The fixture generates its own data, so you don't need to run the generator first.

## The synthetic data

There are ten tables in three databases. The planted anomalies are in the first three; the others are supporting tables with ordinary business rhythms and no planted anomalies (`synth/.../extra.py`, on their own random stream, so the main tables don't change):

| Database | Schema | Table | Rows |
|---|---|---|---|
| `shop` | `sales` | `orders` | about 575k (535k + duplicates, backfill and a 40k bulk import) |
| | | `customers` | 37k (about 200 CDC updates a day) |
| | | `returns` | 23k (4.5% of orders, a few days later) |
| | `catalog` | `products` | 2.1k (420 products, re-saved a few times) |
| | | `price_changes` | 7.4k (nightly bot, analysts on weekdays, a promo round before Black Friday) |
| `plant` | `telemetry` | `sensor_readings` | 2.1M (12 devices, every 90 s) |
| | | `machine_events` | 42k (starts and stops at the 06/14/22 shift changes) |
| | `maintenance` | `work_orders` | 3.2k |
| `finance` | `ledger` | `invoices` | 63k (business hours, plus a month-end batch at 23:30) |
| | | `payments` | 52k (SEPA batches at 10:00 and 15:00 on weekdays) |

The data covers six months, 1 June – 30 November 2026, so the ±9-week weekday baselines have history and the 25 October DST change falls inside it. The baseline has daily and weekly seasonality, an August holiday dip in orders, a yearly temperature cycle with mean-reverting weather, a trend, heavy tails and sporadic nulls. The planted anomalies all sit in November. The planted anomalies are:

| Table | Anomalies |
|---|---|
| `orders` | ×50 spike · correlation break (legacy_pos amounts shuffled: marginals intact, only Q sees it) · FR cancellation wave · triple-written load · outage with a backfill wall stamped at load time · −999999 sentinels · sign flip from an app release · 31 fat-finger orders of qty 9999 · orphan customer ids · 40k-row migration bulk import in 25 minutes (flagged, not dropped) |
| `customers` | credit limit in cents · free-text countries (`'Germany'`, `'de'`, `'DE '`…) · age 126 from a 1900-01-01 default · 2,500 customers re-saved in a 10-minute batch |
| `sensor_readings` | +5 °C recalibration (confounded with a legit firmware rollout on the same devices) · Pa instead of hPa for a day · 2 h null burst · power meter frozen for 6 h · one device reporting °F · humidity sensor fouling (slow drift) · control-loop oscillation · feed down for a whole day (no countermeasure: the rows are gone) |

The decoys are legitimate events that look anomalous: Black Friday, Cyber Monday, a heatwave (high T² with normal Q), and a firmware rollout.

## Deviations from the plan

- **SQLite control schema:** the control schema is a SQLite file (`data/control.sqlite`), not DuckDB. DuckDB allows only one writing process, so the web app and the ETL job couldn't use the file at the same time. The tables map 1:1 to the plan.
- **Tiles on demand:** quantile tiles are computed when requested and kept in an LRU cache, instead of precomputing the whole pyramid.
- **`scale` takes an offset:** `scale` accepts an optional `offset` (`value·factor + offset`), which covers level shifts and °F → °C.
- **Idempotency marker:** idempotency uses a `_sh_applied` lineage column. Rows that already carry a countermeasure id are skipped, so `scale` never applies twice.
- **Row-level pseudo-rows:** the contrast table adds two pseudo-rows, `(row rate / h)` and `(duplicate keys)`, so outages and duplicate bursts rank as well.
