# Silver Hand

Version 0.3.2. There is no stable version yet: expect breaking changes. 0.3.2 makes spikes and gaps stand out in the Map look of Daily Counts: their cells leave the colour ramp, glowing rims nest around them from the day to the table to the hour, and a list flies to each one. 0.3 adds three alternative datasets next to the original one, with a switch in the header, and twelve new generic tests that learn rules from the data itself (key reuse, column order, rules, references, sequences, column swaps, time precision, digits, pile-ups, distinct values, clock shifts, relations). 0.3.1 makes every page load fast (results are saved on disk and prepared in the background) and stops the pages from freezing while they draw. 0.2 replaced 0.1's Explore page (every column as a track on one time axis) with three pages: Daily Counts, Weekday Patterns and Value Shapes. 0.2.1 shows the tables in every day of Daily Counts from the first view, keeps stray placeholder timestamps (1970-01-01, 1900-01-01) from stretching any page, keeps the zoomable views from being dragged out of sight, and turns each row's status on the Anomalies page into the control for its next step (rejected anomalies now show as dismissed, and can be reopened).

Anomaly management, integrated into the ETL silver layer. See [docs/plan.md](docs/plan.md).

It runs fully locally on synthetic data with planted anomalies.

## Quick start

```bash
uv sync --all-packages                 # Python workspace: lib, synth, backend
uv run silverhand-synth                # all eight datasets into data/<name>/ (raw, silver, clean, truth.json, meta.json)
(cd frontend && npm install && npm run build)
uv run silverhand-api                  # http://127.0.0.1:8000 (serves the built frontend)
```

`silverhand-synth --dataset atelier,freight` generates only some datasets (`--seed`, `--scale` as before). Generating `stream` takes about 3 minutes and 800 MB on disk. A `data/` from 0.2 (one dataset directly in `data/`) is moved into `data/warehouse/` on the first run, recorded anomalies, dismissals and scan results included.

### Datasets

A dataset is everything the app reads: one directory with `raw/`, `silver/`, `clean/`, `meta.json`, `truth.json`, `dataset.json`, and its own `control.sqlite` and `scan.json`. They differ in size and in which kind of finding dominates. Every planted anomaly is meant to be found without domain knowledge or column semantics.

| Dataset | Size | Span | What dominates |
|---|---|---|---|
| `warehouse` (default) | 3M rows, 10 tables | 6 months | row counts, shares, levels, formats (the original data) |
| `atelier` | 12k rows, 4 tables | 9 months | rules learned from the data: a key that restarts, start and end swapped, a course with the old price, truncated names, rounded amounts, dangling references |
| `freight` | 1.5M rows, 3 tables | 1 year | relationships: weight and volume swapped, a depot in two cities, references that arrive before their target, a status sequence that goes backwards, a price that follows the wrong column, a clock-cut timestamp |
| `stream` | 27M rows, 5 tables | 5 years | time, volume and cardinality: one platform's clock 5 h off, a constant user id, one session id per event, a replay, an ingest lag, INT_MAX durations, a missing week, timestamps in 2099 |
| `inventory` | 0.7M rows, 2 tables | 11 months | tables that are not events: a daily full snapshot (missing, loaded twice, missing a warehouse, a copy of the day before) and a price history with `valid_from`/`valid_to` (a version left open, ends before starts, back-dated history; `9999-12-31` and `1900-01-01` on purpose) |
| `meters` | 2.8M rows, 3 tables | 1 year | readings on a fixed 15-minute grid: a feeder offline, Wh instead of kWh, frozen meters, a register that restarts at 0, a day loaded twice, local time written as UTC; 23- and 25-hour days are real |
| `registry` | 22k rows, 2 tables | 11 months | hand-kept Excel uploads: day and month swapped, Excel serial numbers, Excel's day 0 (`1899-12-30`), amounts in thousands, month-only dates, a file uploaded twice, an upload without a time |
| `tenants` | 2.7M rows, 3 tables | 9 months | very unequal tenants and two times per event (happened, landed): a large tenant silent, one sending everything twice, a pipeline hours behind, a replayed day, a clock 3 h ahead, events dated a year ahead, a 16-bit overflow, one user for a whole tenant |

The last four are built to show what the tests do not catch yet as much as what they do. Their `truth.json` names a detector that does not exist for 7 of their 32 anomalies (a snapshot that repeats the day before, a history version never closed, local time stored as UTC, swapped day and month, month-only dates, rows without a time, one tenant collapsing onto one user); `tests/test_new_datasets.py` lists them as known gaps.

The header's dataset picker switches between them; the choice is in the page URL (`?ds=freight`) and remembered in the browser. The backend picks the dataset per request from the `X-Silverhand-Dataset` header (or `?ds=`); `GET /api/datasets` lists them. At most two datasets stay loaded (`SILVERHAND_MAX_LOADED`); `SILVERHAND_DATASET` sets the default. If `SILVERHAND_DATA` points at a single dataset directory (it has a `meta.json`), the app serves just that one, as before.

DuckDB's memory is capped at 40 % of the machine's (`SILVERHAND_MEMORY`, e.g. `6GB`), and it spills to a temporary directory beyond that (`SILVERHAND_TMP`).

What the pages load first (catalog, calendar, counts, grains, loom, shapes) is computed once and saved in `data/<name>/cache/`, so it is there at once after a restart, without loading the tables. Once a dataset is opened, the backend computes the missing results and loads the tables in the background. A result belongs to one version of the dataset: its silver files and `meta.json` (modification time and size), the time zone and the backend's code; the newest three versions are kept, and the directory can be deleted at any time. Requests don't look at the files: the backend checks them every 2 seconds (`SILVERHAND_WATCH`), reloads what changed, and open pages pick up the new version within another 4.

`uv run silverhand-eval [--data data] [atelier freight …]` scans each dataset and holds the findings against its `truth.json`: which planted anomalies were found and by which test (✓ by the test meant for it, ~ by another), the findings by test, the decoys that fired, and the findings that match nothing (`--json out.json` writes the same).

For frontend development, run `npm run dev` in `frontend/` (Vite on :5173, proxies `/api` to :8000).

The header links keep your place between Daily Counts, Weekday Patterns and Value Shapes: the same table, day, selected window, segment, time in view and, where the page shows it, finding (a day lands in the week or month that holds it on Value Shapes, and the table is picked on Daily Counts, never filtered). **Ctrl+drag** (⌘ on a Mac) across cells on any of the three pages selects a span instead of panning: on Daily Counts from the first cell (a day, a table in it, an hour or a finer cell) to the last, of the table it starts on; on Weekday Patterns every hour between the first and the last cell, wrapping from one weekday to the next; on Value Shapes a run of periods of one column. Started on a whole day (its edge, or a day too small to show its tables), or ending on another table than it started on, with every table shown, it selects every table, whole days, at any zoom; a span of one table also has a link to the same days of every table: each day gets a white box, and the panel lists each table's rows in the span against its usual (the sum of its days' medians), farthest from usual first in counting-noise steps, so a table of a few rows does not lead by chance; a table's name opens it for the same span. A span of every table keeps when you switch pages: on Weekday Patterns every table gets the box and the panel lists the tables against the median of the same span in the 6 weeks before; on Value Shapes every column gets the band and the panel lists each table's rows and rare shapes in it. **Ctrl+click** on a cell instead extends the selection of the same table (on Value Shapes, column) to it. Not Shift: pressing it often turns on Windows Sticky Keys (Einrastfunktion). On Daily Counts and Weekday Patterns everything outside it steps back, so its cells keep their colours; on Value Shapes every selection, one period or many, is a band with a white outline. The panel reads the whole span. The window is the selected time where it is not a whole day: an hour or finer cell picked on Daily Counts, an hour on Weekday Patterns, a week or month on Value Shapes; a window of one hour selects that hour on Weekday Patterns. The time in view is fitted once on the next page: the days in view on Daily Counts, the weeks on Weekday Patterns, the periods on Value Shapes. Where the selection would be too small to read in it (a day under 40 px on Daily Counts, more than 2.5 times the weeks or periods a link otherwise flies to on the other two), the page flies in to the selection instead. The hour of Weekday Patterns and the column of Value Shapes come back when you return to their page on the same table. From the Anomalies page they open the selected finding's, group's or anomaly's table and start. A suspicious date or **No date** keeps only the table. The current page's own link still opens it afresh. A link flies in to its day on every page; on Value Shapes a table's day without a column is outlined on each of its columns, and the panel lists them for that day.

**What's in the selection.** On all three pages the selected cell, with or without a finding, has the same panel below the page's own reading (`frontend/src/shared/SelectionPanel.tsx`):

- **Rows** in the selection against the reference, the same slot in the 6 weeks before (the next ones while history is short), as their median and as one bar per week. A window longer than a week is compared with the time before it instead.
- **Columns against the reference** (`POST /api/contrast` with `ref: "earlier"`), the most changed first, with what moved in a few words; click a column for both distributions.
- **Example rows** (`GET /api/sample/{table}`). Click an underlined value (a category with at most 100 values, a flag, or the id of what the rows belong to) to keep the selection to its **segment**, `column = value`: the rows, the comparison and the examples follow it, and **Propose** records it. The diagrams still count all rows. The segment is in the URL (`seg=channel%3Dphone`), belongs to its table, and goes with the × on its chip or when another table is picked.

The end-to-end loop:

1. **Daily Counts** (`#/counts`, the start page). Rows per cell of a zoomable, nested calendar in the reporting time zone (`Europe/Berlin` by default, from `meta.json`, overridable with `SILVERHAND_TZ`).
   - The levels are decided by the data, not fixed: the top level is years when the data spans more than about three years, months otherwise; then days; then, for one table, hours and finer cells (15, 5 or 1 minute) only as long as an average cell, over the hours that ever have rows, still holds 5 rows (`GET /api/calendar`). On the synthetic data: orders go down to 5 minutes, sensor readings to single minutes, products, price changes and work orders stop at days.
   - Each cell is coloured by n ÷ the median of the same weekday (and hour, and minute) within ±9 weeks, on a log scale clamped to 0.05×–100×. Near 1× stays dark, cyan means nothing arrived, orange and red mean spikes.
   - **All tables** (the default) nests the tables in each day. Every day holds one cell per table, in rows per database as wide as the day (long rows wrap), at every zoom and always in the same place, with its name small in the corner (cut where it doesn't fit) and its rows below once there is room. Coloured by rows, a table's cell keeps to the middle of the ramp while it is hardly off the median of the table's cells of its level (within about 5 % or one Poisson standard deviation; the full rank shows from about a quarter off and 3 standard deviations), so a steady or very small table doesn't spread its noise over every colour. Empty cells stay dark. The tooltip gives the rank itself. A table without rows in the calendar takes no space, except on a day it has suspicious rows. Zoomed out, the gaps between days, tables and hours close so that the calendar reads as solid; they open as you zoom in. Zoomed out, a table's cell is one colour, with any odd hour marked in white or blue where that hour will be; its hours (4 across, 6 down) fade in between 34 and 56 px. A day under 64 px is pointed at as a whole: its tooltip lists every table. Each table cell shows its hours first and its finer cells once they are 3 px wide, as deep as its own data goes. Choosing one table in the picker fills every day with that table instead.
   - Rows far outside their table's span (placeholder timestamps: the synthetic data has 140 orders at 1970-01-01, the Unix epoch, and 85 customers at 1900-01-01) don't stretch the calendar. A table's span is its largest cluster of days (60 days without rows split clusters); the rest are strays. Each such date is one hatched grey tile right above (or below) the calendar, behind a dashed line, with its rows per table and, for 1970-01-01, 1900-01-01 and 9999-12-31, what it is known as; where the tiles don't all fit, the dates with the most rows have one. Nothing is usual there, so they have no multiple, no rim and no place among the spikes: the panel lists them under **Suspicious dates**. A date that is far off for one table but inside the calendar hatches that table's cell. The scan and the other pages work on the span.
   - Rows whose time is empty are on no day at all (in `registry`, a file of 16 contracts uploaded without a time). They have a **No date** tile, the first one in the same strip, and an entry under **Suspicious dates**. **Propose anomaly…** on it records the condition "time is null" instead of a day; such an anomaly claims no findings by time, only those attached to it. The scan does not report these rows.
   - Cells far from usual leave the colour ramp at the deepest level drawn: white-hot for a spike, bright blue for a gap (an hour over 2.5×, the **Hours** slider, and ≥ 50 rows, or empty where ≥ 10 are usual; inside such an hour, the finer cells that cause it). The boxes around such a cell have a glowing rim, stronger the further from usual, and the rims nest: the day, the table in it, the hour in that (each once it is drawn big enough), so the odd table shows as soon as the day splits into its tables. Days get a rim only by the count rule (over 10×, the **Days** slider, and ≥ 100 rows, or empty where ≥ 10 are usual) or a row-count finding of the scan, not for single busy hours. **Spikes and gaps** in the panel lists them; click one to fly to its cell. A finding on one group of rows (one carrier's scans) has only the rim, because the table's total hides it. Ordinary cells stay in the background: their ramp is dark and muted from the fewest rows to the most, so only spikes and gaps are bright. A white box shows what is selected, once, as on the other pages: an hour or finer cell, else the table picked in the day, else the day; a span has a box around each of its cells, everything else stepping back.
   - **Far from usual** sets how many times usual makes a spike, from 1.5× to 100×: **Days** (10× by default) and, when coloured by rows, **Hours** (2.5×). White cells, rims and the list follow while you drag; click the value to go back to the default. The choice is remembered in the browser. It changes neither the minimum row counts nor what is marked regardless of a multiple: empty cells and scan findings (their rim stays). The scan on the Anomalies page has its own thresholds.
   - Scan findings on row counts (spikes, gaps, backfills) outline their day, table cell and hours in their status colour and are listed in the side panel; ↗ opens a finding on the Anomalies page.
   - Ctrl+scroll or pinch zooms, scroll or drag pans (Shift+scroll sideways), as on the other two pages. Double-click to dive one level (month, day, table, hour). Click a day, a table inside it, or an hour or finer cell of a table, to read it (the hour or cell is the selected window, in the URL as `from` and `to`): rows against usual, count-rule events, columns whose non-null count moved apart from the rows, every table's day, and the findings on that day. **Propose anomaly…** records the picked table's day (one button per table in the list), the findings on it ticked to attach.
   - The day is in the URL: `#/counts?day=2026-11-18&pick=orders` (a table picked inside the day), or `#/counts?table=orders&day=2026-11-18` (one table filling every day).
2. **Weekday Patterns** (`#/weekdays`). Every table as weeks across and weekdays down, each day split into its 24 hours (one cell per day when the data spans more than about two years), in the reporting time zone. The same hour of the same weekday lines up in a row, which is how the scan judges a slot: against the median of that slot over the previous 6 weeks, or the next ones while history is short (`GET /api/loom`, using the scan's own baseline).
   - **vs earlier weeks** colours each hour by that ratio on the Daily Counts scale; a slot within a quarter of usual, or within counting noise (3 Poisson standard deviations), stays calm, so halving 300 rows shows and 5 rows where 10 are usual does not. **rows per hour** shows each table's rhythm instead (office hours, night batches, shift changes).
   - Tables with findings come first, the worst open one at the top, and each header says what is odd (click it to fly there). Next come tables with slots at least 5× off that the scan did not flag (whole days, or three hours in a row, for tables too small to judge by the hour). The rest fold into one line, which a click opens; until the tests have run, every table is shown. The side panel lists the findings by table, dismissed ones last.
   - Weekdays are named at both edges, with a gap before the weekend; pointing at an hour lights up its whole weekday. The page opens with every week in view and two to three tables, large enough to read. Scroll, or the bar at the right edge, moves through the others; Ctrl+scroll or pinch zooms, drag pans.
   - Row-count and duplicate-row findings are outlined on their hours in their status colour; **all findings** adds the value findings (only their time shows here). Zoomed in, each hour turns into a bar with its baseline as a yellow tick.
   - Click an hour for that slot in every week and the day hour by hour, both against the baseline, the findings on that day, **Propose this hour…** or **Propose the day…**, and a link to the day on Daily Counts. The selection is in the URL: `#/weekdays?table=orders&day=2026-11-18&hour=3`.
   - A white notch in the top edge of an hour marks a clock change in the reporting time zone (of a day, where a cell is a day): in spring that hour is skipped, in autumn it is counted twice, and neither is a fault. Beside it stands how far the clock was moved, +1 h or −1 h, once a row is 10 px high; point at either to read what it means, and click to hide or show the text at every notch (remembered in the browser).
   - It shows load faults by their hour: the bulk import (40,043 orders at Wed 18 Nov 03:00 where ~47 are usual), the triple-written batch, the re-saved customers at 02:00, the sensor feed's empty Tuesday, and the outage on Sun 22 Nov afternoon with its backlog at 17:00. A real event (Black Friday) runs hot across every hour instead.
3. **Value Shapes** (`#/shapes`). Every value reduced to its shape: `A` for a run of capitals, `a` for a run of lower case, `9` for digits. One river per column (text and numbers; ids, time and booleans are left out), grouped by table, one stacked bar per day (weeks or months for long spans), nulls as dark gaps on top. Above each river, rare shapes have a **lane** of their own.
   - Digits: a column with a fixed layout (its three most common exact shapes cover 99 % of its values: counts, ages, codes) keeps the exact digit count, so a quantity of `9999` stands out among `9` and `99`; anywhere else each run of digits is one `9`, so an amount of 1519.95 is as usual as 31.50.
   - Usual shapes are at least 5 % of the column's values over all the data, or seen on at least half of its days (a steady minority format, such as customer ids below 1000), in dark slate; rare shapes in hot colours, one hue per shape. The river shows true shares; the lane shows how many values are rare, on a log scale shared by all columns, so a single value is visible and bursts compare. The biggest burst in view has an example value and its count beside it. **bright rivers** draws the usual shapes in lighter tones, to tell them apart; Columns with a rare shape or a finding are drawn taller; those with neither, nor a likely placeholder, are folded into one line per table, which names them and any that have nulls; click it to show them. **only columns with rare shapes** hides those lines too.
   - Numbers with a long tail of decimals are rounded on screen, here and in every finding's text: `≈36.596 (15 decimals)` for 36.596000000000004. The panel and the findings show the stored value on hover; nothing in the data is rounded.
   - A light **placeholder?** badge under a column's name lists values that probably stand for a missing one, with a light cap on the periods that have them and a table in the panel. It is a hint, not a finding: numbers of all nines (`-999999`, `9999`) or 32-bit limits outside the column's usual range, and, when under 5 % of the column's values, words such as `N/A` or `unknown`, empty text, and default dates such as `1900-01-01`. What may well be real (`999`, `1970-01-01`) has to occur three times.
   - Scan findings on format shapes are bars above their river, in their status colour. Click a bar for that day's shapes with counts and examples, the column's shape inventory, the findings on the column, and **Propose anomaly…** for the column on that day.
   - Ctrl+scroll or pinch zooms time, drag pans, scroll or the bar at the right edge moves through the columns; the name of the table at the top stays in view. The selection is in the URL: `#/shapes?table=customers&column=country&day=2026-11-25`.
4. **Anomalies** (`#/manage`). One list and one lifecycle for recorded anomalies and scan findings: **open** (the scan flagged it) → **proposed** (a person recorded it) → **confirmed** → **deployed**; or **dismissed** (a finding judged ordinary) or **rejected** (a recorded anomaly turned down).
   - **Run tests** (in the toolbar) scans every table with generic statistical tests that need no domain knowledge and no column semantics. A progress bar shows the test that is running, and findings appear in the list on that page as each table finishes. The tests are:
     - row count (spikes, gaps, backfills);
     - exact duplicate rows;
     - null share;
     - extreme values: share outside 3×IQR fences, on the log scale for log columns;
     - level shift: the median, at 1 h / 6 h / 1 d / 1 w scales;
     - spread change: the IQR;
     - category mix: also for numeric columns whose top 12 values hold 99 % of rows;
     - new values: categories first seen after a two-week warm-up;
     - format shape: values in a shape the column rarely has (see Value Shapes), such as free-text countries, sentinels or a sign flip;
     - pile-up: the share of rows at one single value (or text length, for text) the column usually spreads out over: a default, a cap, a truncation;
     - distinct values: distinct values per row, for columns with many values (a constant id, or one new id per row);
     - time precision and digits: the share of timestamps at whole seconds, minutes, hours or midnight, and of numbers with a given number of decimals or trailing zeros;
     - gaps between time columns: extremes, level and spread of `b − a` for every pair of timestamps where `a` usually comes first;
     - clock shift: the hour of day at which one category's rows arrive, against all rows, per day;
     - relation: how closely two related numeric columns follow each other per day (correlation of signed logs), overall and per category.

     Six tests learn a rule from the data first (`backend/.../rules.py`), and then count the rows that break it. A rule must hold for nearly all rows (or break only on a few days) before it is tested:
     - key reuse: a column that was unique for the first 30 % of the data; rows that repeat an earlier key with different content;
     - column order: time column `a` before `b`;
     - rules: each value of A goes with one value of B (a functional dependency, learned week by week);
     - references: the values of a column appear in another table's column (and not later than the row itself);
     - sequence: the steps between states within a group;
     - column swap: two numeric columns that live in ranges that never overlap.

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
     - **measured between them** (flagged rows in common, and whether leaving one's rows out moves the other's number) and the contrast of the window against its reference with the flagged columns marked, both foldable;
     - **Propose as one anomaly…** (the propose dialog, seeded from the group; every member is attached once it is recorded), **Dismiss all…** with one reason, and **take out** per finding (kept in `data/scan.json` across reruns; **put back** from the finding's view).

     Grouping beyond that is yours: **Attach to anomaly…** attaches the finding, and the related ones you ticked, to a recorded anomaly (kept in `data/scan.json` across reruns; they fold under the anomaly in the list, and their ticks take its status). Proposing an anomaly from a finding attaches that finding.

     The selected finding (and a non-default chart view) is in the URL, `#/manage?finding=<id>&table=…&start=…&end=…`; **Copy link** copies it. The id hashes table, test, column, entities, value and start, so it survives reruns on the same data; a link to a finding the current scan does not have says so and offers its day on Daily Counts.

     Deciding on a finding:
     - **Propose as anomaly…** promotes it: the propose dialog opens with its title, description, column and predicate taken from the finding. Nothing is recorded automatically: a finding's predicate is not always a safe target for a countermeasure.
     - **Dismiss…** records that it is ordinary, with an optional reason: who, when and why are kept in `data/scan.json` by finding id, so the decision survives reruns on the same data. **Reopen** withdraws it.
     - **Daily Counts ↗** and **Weekday Patterns ↗** (row-count findings), **Weekday Patterns ↗** (duplicate rows) or **Value Shapes ↗** (format-shape findings) show the finding on that page. A finding that folded such a test in ("+1") opens there too.

     The context comes from `GET /api/scan/findings/{id}/context`. For the rule tests, the number is the share of the rows the rule speaks about that break it, the example rows are the breaking ones, and the finding carries its rule.

     Results, dismissals and attachments persist in `data/scan.json`; open findings never go into `data/control.sqlite`. On `warehouse`, 23 of the 24 planted anomalies are found in about a minute (the placeholder timestamps as strays); the miss, 31 scattered fat-finger rows, is too small for any bin. `atelier` (10 of 10, 4 s), `freight` (9 of 9, 23 s) and `stream` (11 of 11, about 3.5 minutes and 7 GB at most) are each found by the test meant for every anomaly. Of the 25 anomalies of `inventory`, `meters`, `registry` and `tenants` that an existing test is meant for, all 25 are found by that test at full size (scans of about 20 s each, `registry` 2 s); the other 7 are the known gaps.
   - Recorded anomalies come first, ordered by status (proposed, confirmed, deployed, rejected), then newest first; **▸ N findings** unfolds the scan findings under each. Open findings follow, most severe first, then dismissed ones.
   - The list fills the page until a row is selected; then a bar splits it from the detail view. Drag the bar to share the height (remembered in the browser); double-click it to reset.
   - The status buttons above the list show or hide each status (rejected and dismissed are hidden by default; the choice is remembered), next to a table filter.
   - Click an anomaly for its detail view below: confirm, deploy, roll back or reject, with a comment for the history; dry run; edit the countermeasure (each edit is a new version, locked while deployed); its findings, each opening the finding's own view; the snapshot taken at proposal; history; delete; **Daily Counts ↗**, **Weekday Patterns ↗** and **Value Shapes ↗** open its first day (or hour). The selected anomaly is in the URL, `#/manage?anomaly=<id>`.
4. Run the ETL job:
   ```bash
   uv run python examples/etl_job.py
   ```
   It reads `data/raw`, applies the deployed countermeasures, writes `data/silver` and logs the rows touched. The app reloads on its own and the anomaly's detail view shows "touched N rows in the last ETL run".


## Layout

| Path | What |
|---|---|
| `lib/silverhand/` | ETL library: predicates, 9 declarative countermeasures, control schema, `sh.connect(...).apply(df, table=...)` |
| `synth/` | `silverhand-synth`: seeded generators for the eight datasets (`generate.py` is warehouse, then `atelier.py`, `freight.py`, `stream.py`, `inventory.py`, `meters.py`, `registry.py`, `tenants.py`, sharing `common.py`), each with planted anomalies and decoys in its `truth.json` |
| `backend/` | FastAPI: datasets (`datasets.py`), catalog, day/hour/minute count cells and the calendar plan, the weekday patterns (`loom.py`), value shapes, generic scan (background job) with rules learned from the data (`rules.py`), `silverhand-eval` (`evaluate.py`), contrast with distributions, PCA, anomaly CRUD and workflow, dry run |
| `frontend/` | Vite + React + TS: Daily Counts, Weekday Patterns and Value Shapes (canvas, `src/pages/`), Anomalies (`src/manage/`) |
| `examples/etl_job.py` | Demo silver job |
| `tests/` | Ground-truth tests: contrast ranks the planted column first, Q catches the correlation break, `apply` restores clean values and is idempotent; each new dataset's anomalies are found by the test meant for them, and every finding has a detail view (`test_datasets.py`); the snapshot, grid, Excel and tenant datasets find what they should, keep their known gaps marked, load every page and apply their countermeasures (`test_new_datasets.py`) |

`uv run pytest` runs the tests. The fixture generates its own data, so you don't need to run the generator first.

## The synthetic data

This section describes `warehouse`; the other datasets describe themselves in their `dataset.json` and `truth.json`.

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
