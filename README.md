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

`silverhand-synth --dataset atelier,freight` generates only some datasets (`--seed`, `--scale` as before). Generating `stream` takes about 3 minutes and 800 MB on disk. A `data/` from 0.2 (one dataset directly in `data/`) is moved into `data/warehouse/` on the first run, recorded anomalies included.

### Datasets

A dataset is everything the app reads: one directory with `raw/`, `silver/`, `clean/`, `meta.json`, `truth.json`, `dataset.json`, and its own `control.sqlite`. They differ in size and in which kind of finding dominates. Every planted anomaly is meant to be found without domain knowledge or column semantics.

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

For frontend development, run `npm run dev` in `frontend/` (Vite on :5173, proxies `/api` to :8000).

The header links keep your place between Daily Counts, Weekday Patterns and Value Shapes: the same table, day, selected window, segment, reference and time in view (a day lands in the week or month that holds it on Value Shapes, and the table is picked on Daily Counts, never filtered). **Ctrl+drag** (⌘ on a Mac) across cells on any of the three pages selects a span instead of panning: on Daily Counts from the first cell (a day, a table in it, an hour or a finer cell) to the last, of the table it starts on; on Weekday Patterns every hour between the first and the last cell, wrapping from one weekday to the next; on Value Shapes a run of periods of one column. Started on a whole day (its edge, or a day too small to show its tables), or ending on another table than it started on, with every table shown, it selects every table, whole days, at any zoom; a span of one table also has a link to the same days of every table: each day gets a white box, and the panel lists each table's rows in the span against its usual (the sum of its days' medians), farthest from usual first in counting-noise steps, so a table of a few rows does not lead by chance; a table's name opens it for the same span. A span of every table keeps when you switch pages: on Weekday Patterns every table gets the box and the panel lists the tables against the median of the same span in the 6 weeks before; on Value Shapes every column gets the band and the panel lists each table's rows and rare shapes in it. **Ctrl+click** on a cell instead extends the selection of the same table (on Value Shapes, column) to it. Not Shift: pressing it often turns on Windows Sticky Keys (Einrastfunktion). On Daily Counts and Weekday Patterns everything outside it steps back, so its cells keep their colours; on Value Shapes every selection, one period or many, is a band with a white outline. The panel reads the whole span. The window is the selected time where it is not a whole day: an hour or finer cell picked on Daily Counts, an hour on Weekday Patterns, a week or month on Value Shapes; a window of one hour selects that hour on Weekday Patterns. The time in view is fitted once on the next page: the days in view on Daily Counts, the weeks on Weekday Patterns, the periods on Value Shapes. Where the selection would be too small to read in it (a day under 40 px on Daily Counts, more than 2.5 times the weeks or periods a link otherwise flies to on the other two), the page flies in to the selection instead. The hour of Weekday Patterns and the column of Value Shapes come back when you return to their page on the same table. A suspicious date or **No date** keeps only the table. The current page's own link still opens it afresh. A link flies in to its day on every page; on Value Shapes a table's day without a column is outlined on each of its columns, and the panel lists them for that day.

**What's in the selection.** On all three pages the selected cell has the same panel below the page's own reading (`frontend/src/shared/SelectionPanel.tsx`):

- **Rows** in the selection against the reference (**Usual is**, below), by default the same slot in the 6 weeks before (the next ones while history is short), as their median and as one bar per week. A window longer than a week is compared with the time before it instead.
- **Columns against the reference** (`POST /api/contrast` with `ref: "earlier"`, `"prev"` or `"window"`), the most changed first, with what moved in a few words; click a column for both distributions.
- **Example rows** (`GET /api/sample/{table}`). Click an underlined value (a category with at most 100 values, a flag, or the id of what the rows belong to) to keep the selection to its **segment**, `column = value`: the rows, the comparison and the examples follow it, the diagrams too, and **Propose** records it. The segment is in the URL (`seg=channel%3Dphone`), belongs to its table, and goes with the × on its chip or when another table is picked.

**Usual is: one reference on every page.** What a cell is compared with is one choice, under **Usual is** on all three pages and carried in the URL (`ref`):

- **same slot, 6 weeks before** (the default, not in the URL): the median of the same weekday and hour in the 6 weeks before, the next ones while fewer than 3 come before; the baseline of every page. Daily Counts used the weeks around a day before (#29); every page now uses this.
- **the day before** (`ref=prev`): day-to-day change, for snapshot and versioned tables. A day is compared with the day before, an hour with the same hour the day before.
- **a picked window** (`ref=start~end`): select a span, or a day known to be good, and click **use the selection**. A day is compared with the average day in the window, an hour with the average of that hour there.

Colours, spikes and gaps, the usual in tips, lists and side tables, and the panel's comparison (`POST /api/contrast` with `ref: "prev"` or `ref: "window"` and `ref_win`) all follow it. In the panel, a part of a day is compared with the same clock window on each day of the picked window, and a window of a day or more with the picked window as a whole.

**Segments on every page.** With a table selected, the bar under the page tabs has **Only** (every page) and **Split by** (Daily Counts and Weekday Patterns), next to **Usual is** and the page's own switches. What a table can be split by is decided by the data (`GET /api/segments/{table}`): a column other than its time and its key with 2 to 100 distinct values, or more where the 8 with the most rows hold at least 30 % of the table (very unequal tenants); a number that is not an id only with at most 20 values (codes, not amounts).

- **Only** `column = value` keeps the table to its rows: on Daily Counts and Weekday Patterns its cells count only them, against their own usual, and on Value Shapes its rivers are drawn from them (`tenant_id = t-0006` shows one tenant's user ids collapsing onto one, which the whole table hides). The header of the table says so.
- **Split by** a column draws the table as one part per value with the most rows (8 at most), and one more for the other values: on Daily Counts each day holds one cell per part (a table in focus fills every day with its parts, as "All tables" does with tables), on Weekday Patterns each part is a table of its own. Spikes, gaps and the list of what is far off follow each part (`tenant_id` shows the second-largest tenant silent for five days, invisible in the table's total). Click a part's cell to select it: the segment is that part (`seg=tenant_id%3Dt-0002`, or `seg=tenant_id!=[…]` for the other values) and the panel and **Propose** keep to it. The split is in the URL (`split=tenant_id`) and belongs to its table like the segment; choosing a segment of another column ends it. Value Shapes carries it along without drawing it.

A segment is a view of its table in DuckDB, so every count, the loom and the value shapes are computed from it as from a table, on the table's own grid: `where` (predicate clauses as JSON) on `GET /api/counts/{table}`, `/api/counts/{table}/grain` and `/fine`, and `GET /api/loom/{table}` and `GET /api/shapes/{table}`, which give one table, or segment, on the grid of `GET /api/loom` and `GET /api/shapes`. They are computed on request and kept in memory.

The end-to-end loop:

1. **Daily Counts** (`#/counts`, the start page). Rows per cell of a zoomable, nested calendar in the reporting time zone (`Europe/Berlin` by default, from `meta.json`, overridable with `SILVERHAND_TZ`).
   - The levels are decided by the data, not fixed: the top level is years when the data spans more than about three years, months otherwise; then days; then, for one table, hours and finer cells (15, 5 or 1 minute) only as long as an average cell, over the hours that ever have rows, still holds 5 rows (`GET /api/calendar`). On the synthetic data: orders go down to 5 minutes, sensor readings to single minutes, products, price changes and work orders stop at days.
   - Each cell is coloured by its rows, ranked among its table's cells of its level, on a dark, muted ramp. Usual is the reference chosen under **Usual is** (below), by default the median of the same weekday (and hour, and minute) in the 6 weeks before, as on the other pages. Each table's finest grain is loaded from the first view; the zoom decides how deep it is drawn.
   - **All tables** (the default) nests the tables in each day. Every day holds one cell per table, in rows per database as wide as the day (long rows wrap), at every zoom and always in the same place, with its name small in the corner (cut where it doesn't fit) and its rows below once there is room. Coloured by rows, a table's cell keeps to the middle of the ramp while it is hardly off the median of the table's cells of its level (within about 5 % or one Poisson standard deviation; the full rank shows from about a quarter off and 3 standard deviations), so a steady or very small table doesn't spread its noise over every colour. Empty cells stay dark. The tooltip gives the rank itself. A table without rows in the calendar takes no space, except on a day it has suspicious rows. Zoomed out, the gaps between days, tables and hours close so that the calendar reads as solid; they open as you zoom in. Zoomed out, a table's cell is one colour, with any odd hour marked in white or blue where that hour will be; its hours (4 across, 6 down) fade in between 34 and 56 px. A day under 64 px is pointed at as a whole: its tooltip lists every table. Each table cell shows its hours first and its finer cells once they are 3 px wide, as deep as its own data goes. Choosing one table in the picker fills every day with that table instead.
   - Rows far outside their table's span (placeholder timestamps: the synthetic data has 140 orders at 1970-01-01, the Unix epoch, and 85 customers at 1900-01-01) don't stretch the calendar. A table's span is its largest cluster of days (60 days without rows split clusters); the rest are strays. Each such date is one hatched grey tile right above (or below) the calendar, behind a dashed line, with its rows per table and, for 1970-01-01, 1900-01-01 and 9999-12-31, what it is known as; where the tiles don't all fit, the dates with the most rows have one. Nothing is usual there, so they have no multiple, no rim and no place among the spikes: **Odd in view** lists them last, most rows first. A date that is far off for one table but inside the calendar hatches that table's cell. The other pages work on the span.
   - Rows whose time is empty are on no day at all (in `registry`, a file of 16 contracts uploaded without a time). They have a **No date** tile, the first one in the same strip, and an entry at the end of **Odd in view**. **Propose anomaly…** on it records the condition "time is null" instead of a day.
   - Cells far from usual leave the colour ramp at the deepest level drawn: white-hot for a spike, bright blue for a gap (an hour over 2.5×, the **Hours** slider, and ≥ 50 rows, or empty where ≥ 10 are usual; inside such an hour, the finer cells that cause it). A day that passes the day rule is white as a whole while it is too small to read inside (in "All tables", for a spike in any of its tables), and gives way to its tables or its picture as it grows. The boxes around such a cell have a glowing rim, stronger the further from usual (up to 1000×), with a glow of at least 6 px per power of ten at any zoom, so a 500× day stands out from one just over the rule, and a day over 100× also has a thin red circle around it; the rims nest: the day, the table in it, the hour in that (each once it is drawn big enough), so the odd table shows as soon as the day splits into its tables. Days get a rim only by the count rule (over 10×, the **Days** slider, and ≥ 100 rows, or empty where ≥ 10 are usual), not for single busy hours. Ordinary cells stay in the background: their ramp is dark and muted from the fewest rows to the most, so only spikes and gaps are bright. A white box shows what is selected, once, as on the other pages: an hour or finer cell, else the table picked in the day, else the day; a span has a box around each of its cells, everything else stepping back.
   - **Far from usual** sets how many times usual makes a spike, from 1.5× to 100×: **Days** (10× by default) and **Hours** (2.5×). White cells, rims and the list follow while you drag; click the value to go back to the default. The choice is remembered in the browser. It changes neither the minimum row counts nor what is marked regardless of a multiple: empty cells.
   - **Odd in view** in the panel lists what the page finds odd in the days in view, strongest first: runs of days by the day rule, hours by the hour rule where their day is not odd as a whole, then the suspicious dates. Click one to fly to its cell (an hour selects that hour). Something on one group of rows (one carrier's scans) hides in the table's total: **Split by** shows it.
   - Ctrl+scroll or pinch zooms, scroll or drag pans (Shift+scroll sideways), as on the other two pages. Double-click to dive one level (month, day, table, hour). Click a day, a table inside it, or an hour or finer cell of a table, to read it (the hour or cell is the selected window, in the URL as `from` and `to`): rows against usual, count-rule events, columns whose non-null count moved apart from the rows, and every table's day. **Propose anomaly…** records the picked table's day (one button per table in the list).
   - The day is in the URL: `#/counts?day=2026-11-18&pick=orders` (a table picked inside the day), or `#/counts?table=orders&day=2026-11-18` (one table filling every day).
2. **Weekday Patterns** (`#/weekdays`). Every table as weeks across and weekdays down, each day split into its 24 hours (one cell per day when the data spans more than about two years), in the reporting time zone. The same hour of the same weekday lines up in a row, and each slot is judged against the median of that slot over the previous 6 weeks, or the next ones while history is short (`GET /api/loom`).
   - **vs earlier weeks** (or the day before, or a picked window: **Usual is**) colours each hour by that ratio on the Daily Counts scale; a slot within a quarter of usual, or within counting noise (3 Poisson standard deviations), stays calm, so halving 300 rows shows and 5 rows where 10 are usual does not. Beyond that the colour grows with the certainty, full from 6 standard deviations: 6 rows where 1 is usual stay calm, 3,000 where 1,000 are usual glow. Where the weeks behind the baseline differ by more than counting noise, their own spread counts too, so a table that is still starting up (1, 78, 231, 344 rows on its first Mondays) stays calm, as do its first weeks, which have only later ones to compare with; such slots are not listed as 5× off either. The tooltip keeps the plain ratio. **rows per hour** shows each table's rhythm instead (office hours, night batches, shift changes).
   - Tables with slots at least 5× off come first, the farthest at the top (whole days, or three hours in a row, for tables too small to judge by the hour), and each header says what is odd (click it to fly there). The rest fold into one line, which a click opens; when no table has such a slot, every table is shown. **Odd in view** in the panel lists those slots in the weeks in view, farthest first.
   - Weekdays are named at both edges, with a gap before the weekend; pointing at an hour lights up its whole weekday. The page opens with every week in view and two to three tables, large enough to read. Scroll, or the bar at the right edge, moves through the others; Ctrl+scroll or pinch zooms, drag pans.
   - Zoomed in, each hour turns into a bar with its baseline as a yellow tick.
   - Click an hour for that slot in every week and the day hour by hour, both against the baseline, **Propose this hour…** or **Propose the day…**, and a link to the day on Daily Counts. The selection is in the URL: `#/weekdays?table=orders&day=2026-11-18&hour=3`.
   - A white notch in the top edge of an hour marks a clock change in the reporting time zone (of a day, where a cell is a day): in spring that hour is skipped, in autumn it is counted twice, and neither is a fault. Beside it stands how far the clock was moved, +1 h or −1 h, once a row is 10 px high; point at either to read what it means, and click to hide or show the text at every notch (remembered in the browser).
   - It shows load faults by their hour: the bulk import (40,043 orders at Wed 18 Nov 03:00 where ~47 are usual), the triple-written batch, the re-saved customers at 02:00, the sensor feed's empty Tuesday, and the outage on Sun 22 Nov afternoon with its backlog at 17:00. A real event (Black Friday) runs hot across every hour instead.
3. **Value Shapes** (`#/shapes`). Every column over time, drawn as fits its type and grouped by table, one bar per day (weeks or months for long spans).
   - **Text**: every value reduced to its shape, `A` for a run of capitals, `a` for a run of lower case, `9` for digits. One river of stacked shares per column, nulls as dark gaps on top; above it, rare shapes have a **lane** of their own. A flag's river shows its two values.
   - **Numbers**: the median with the middle 50 % and 90 % of the values as bands, on a log scale where the column spans it. Values more than 3×IQR outside the quartiles stand in the lane above, next to numbers in a rare shape; a long tail that gets there on at least half of the days counts as usual. The scale is what most days need: a median off it is a red tick at the edge.
   - **Timestamps**, and text that holds dates: the hour of day (in the reporting time zone; left out for dates) and the day of the month, lighter where more values fall; the precision as stored (finer than a minute, whole minute, whole hour, midnight, midnight on the 1st), brighter the less is known. In both, what is ordinary for the column stays muted, such as a load at 02:00 every night or dates at midnight; a pile-up of at least a quarter of the values that under 2 % of the periods more than three weeks away have too is amber; and the lag to the table's other timestamps as bands, with a line where it changes sign and red ticks for lags far outside their usual range. `9999-12-31` is an open end, not a lag.
   - **Every column**: the null share, and distinct values. For a column that hardly ever repeats a value within a period, such as an id, that is the share that is distinct, and a period that repeats them (a load written twice) is red. Tables over 3 million rows count distinct values approximately.
   - Digits: a column with a fixed layout (its three most common exact shapes cover 99 % of its values: counts, ages, codes) keeps the exact digit count, so a quantity of `9999` stands out among `9` and `99`; anywhere else each run of digits is one `9`, so an amount of 1519.95 is as usual as 31.50.
   - Usual shapes are at least 5 % of the column's values over all the data, or seen on at least half of its days (a steady minority format, such as customer ids below 1000), in dark slate; rare shapes in hot colours, one hue per shape. The river shows true shares; the lane shows how many values are rare, on a log scale shared by all columns, so a single value is visible and bursts compare. The biggest burst in view has an example value and its count beside it. **bright rivers** draws the usual shapes in lighter tones, to tell them apart; Columns with a rare shape or a finding are drawn taller. Ids, flags and text with nothing odd, nor a likely placeholder, are folded into one line per table, which names them and any that have nulls; click it to show them. **only columns with something odd** hides those lines, and numbers and timestamps without an odd value, too.
   - Numbers with a long tail of decimals are rounded on screen, here and in every finding's text: `≈36.596 (15 decimals)` for 36.596000000000004. The panel and the findings show the stored value on hover; nothing in the data is rounded.
   - A light **placeholder?** badge under a column's name lists values that probably stand for a missing one, with a light cap on the periods that have them and a table in the panel. It is a hint, not a finding: numbers of all nines (`-999999`, `9999`) or 32-bit limits outside the column's usual range, and, when under 5 % of the column's values, words such as `N/A` or `unknown`, empty text, and default dates such as `1900-01-01`. What may well be real (`999`, `1970-01-01`) has to occur three times.
   - **Odd in view** in the panel lists, per column, the runs of periods in view with something odd (rare shapes, numbers and lags far outside their range, repeated ids, a likely placeholder), the largest share of odd values first. Click a bar for that day's shapes with counts and examples, the column's shape inventory, and **Propose anomaly…** for the column on that day.
   - Ctrl+scroll or pinch zooms time, drag pans, scroll or the bar at the right edge moves through the columns; the name of the table at the top stays in view. The selection is in the URL: `#/shapes?table=customers&column=country&day=2026-11-25`.
4. **Propose…** on any of the three pages opens the propose dialog: a title, what was seen, the affected columns, an optional countermeasure, and whether a rule for it should stand for every load (a placeholder date) or fix one incident (a bulk import). Where it goes depends on the server:
   - With `SILVERHAND_RULES_REPO=owner/repo`, it opens an issue in that GitHub repo with what was seen, a link back to the page and the rule. With a countermeasure it also opens a draft pull request that adds the rule file `rules/<dataset>/<table>/<table>-<issue>.yaml` and closes the issue. Review happens there, and merging deploys the rule. The dialog lists the issues already open for the table, so the same thing isn't filed twice. The token stays on the server: `GH_TOKEN`, `GITHUB_TOKEN`, or else `gh auth token`; it needs issues, contents and pull requests (read and write) on that repo. The rule is checked against the schema before anything is sent. The test repo is [robintoroxel/test_silverhand_issues](https://github.com/robintoroxel/test_silverhand_issues).
   - The issue and the pull request say how many rows the proposal covers in silver at that moment, and how many the countermeasure would change (the repeats for `dedupe`, the nulls for `impute` with `only_null`).
   - In a repo that is also used for other work, give Silver Hand names of its own: `SILVERHAND_RULES_PATH` (the rules folder, `rules` by default, e.g. `silverhand/rules`), `SILVERHAND_LABEL_PREFIX` (before every label, none by default, e.g. `sh:` for `sh:anomaly`) and `SILVERHAND_BRANCH_PREFIX` (`rule/` by default, e.g. `silverhand/rule/`). Pass the rules folder itself to `load_rules` and `python -m silverhand check`.
   - **On the diagrams**, every proposal in the rules repo has a GitHub mark on the cells its time covers, in the colour of where it stands: white **proposed** (issue open), amber **rule in review** (its pull request open), green **rule deployed** (merged). Issues closed as not planned (**not an anomaly**) or closed otherwise have no mark. Daily Counts marks the deepest cell of its table that has room (an hour when it covers less than the day, else the table's cell in the day, else the day; a placeholder date's tile too); Weekday Patterns marks each day in its table's rows (the hour it starts at, or the middle of a whole day); Value Shapes marks its columns where its time starts in view (the table's line when it names none). Several in one place share a mark with their number beside it. Hover for the titles, click to open the issue. The panels list them under **On GitHub** for the selection, with their rule's pull request (`GET /api/proposals`: listed again when you come back to the tab, say from closing an issue or merging a rule on GitHub, after each proposal, and otherwise every minute, when the server may answer from a listing of the last 30 s).
   - A proposal closed without a rule stops being kept out of the reference ("usual is") of contrast and PCA: its rows are ordinary again.
   - Either way it is also recorded in `data/<name>/control.sqlite`. Without a rules repo, that is all.

   A rule file is one countermeasure for one table, in YAML, following [`rule.v1.json`](lib/silverhand/src/silverhand/schema/rule.v1.json):
   ```yaml
   schema: silverhand.rule/v1
   id: orders-1
   title: 'orders: 140 rows dated 1970-01-01 (Unix epoch)'
   issue: 1
   dataset: warehouse
   table: orders
   scope: standing
   predicate:
     time: {column: order_ts, start: '1970-01-01T00:00:00', end: '1970-01-02T00:00:00'}
   countermeasure:
     kind: set_null
     params: {columns: [order_ts]}
   ```
   `python -m silverhand check <rules repo>` checks every file against the schema and its path (the rules repo runs it on every pull request).
5. Run the ETL job:
   ```bash
   uv run python examples/etl_job.py --rules <checkout of the rules repo>   # the merged rule files
   uv run python examples/etl_job.py                                       # the deployed anomalies in control.sqlite
   ```
   It reads `data/raw`, applies the countermeasures, writes `data/silver` and logs the rows touched: per rule, with the rules repo's commit, in `data/<name>/apply_log.jsonl`, or in `control.sqlite`. In a silver job of your own:
   ```python
   import silverhand as sh

   rules = sh.load_rules("path/to/rules-repo", dataset="warehouse")   # refuses to load when any rule file is invalid
   df_clean, report = rules.apply(df, table="orders")
   ```
   The app reloads on its own.


## Layout

| Path | What |
|---|---|
| `lib/silverhand/` | ETL library: predicates, 9 declarative countermeasures, rule files and their schema (`sh.load_rules(...).apply(df, table=...)`, `python -m silverhand check`), control schema (`sh.connect(...).apply(df, table=...)`) |
| `synth/` | `silverhand-synth`: seeded generators for the eight datasets (`generate.py` is warehouse, then `atelier.py`, `freight.py`, `stream.py`, `inventory.py`, `meters.py`, `registry.py`, `tenants.py`, sharing `common.py`), each with planted anomalies and decoys in its `truth.json` |
| `backend/` | FastAPI: datasets (`datasets.py`), catalog, day/hour/minute count cells and the calendar plan, the weekday patterns (`loom.py`), value shapes (`shapes.py`) and what else fits each column type (`values.py`), segments and what a table can be split by (`segments.py`), contrast with distributions, PCA, anomaly CRUD and workflow, dry run, proposals as GitHub issues and rule pull requests (`issues.py`) |
| `frontend/` | Vite + React + TS: Daily Counts, Weekday Patterns and Value Shapes (canvas, `src/pages/`) |
| `examples/etl_job.py` | Demo silver job |
| `tests/` | Ground-truth tests: contrast ranks the planted column first, Q catches the correlation break, `apply` restores clean values and is idempotent; the datasets generate and can be switched (`test_datasets.py`); the snapshot, grid, Excel and tenant datasets load every page and apply their countermeasures (`test_new_datasets.py`) |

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
