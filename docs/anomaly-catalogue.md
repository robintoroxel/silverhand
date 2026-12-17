# Anomaly catalogue and prior art

A working list of anomaly checks that need no semantic or domain knowledge, and of existing tools and ideas worth borrowing from. It is a backlog to grow step by step, not a spec: each check should end up with a plain, user-tweakable rule, a fast rerun and a detail-view chart that lets someone judge the anomaly from the picture.

## 1. Non-semantic anomaly checks

### Completeness

- Null rate per column, and jumps in it against the rolling baseline
- Columns that are suddenly always empty
- Gaps in a time series: missing days, hours or minutes
- Orphan keys: child rows whose parent is missing

### Volume

- Rows per day against the rolling median
- Sudden drops to zero
- Insert bursts: far more new rows than usual in a short window
- Deletes: rows that disappear between snapshots

### Freshness

- Time since the last update
- Late loads against the usual arrival time

### Uniqueness

- Duplicate primary keys
- Near-duplicates that differ only in whitespace or case

### Temporal logic

- `updated_at` before `created_at`
- Timestamps in the future
- Default dates posing as data: `1900-01-01`, `1970-01-01`, `9999-12-31`
- Midnight-only timestamps where real times are expected

### Distribution drift

- Shifts in mean, quantiles or cardinality against the baseline
- A category value never seen before
- One value suddenly dominating a column

### Placeholder values

- Sentinels: `0`, `-1`, `999999`, `-999999`
- Text stand-ins: `"N/A"`, `"null"` stored as a string, empty strings

### Format consistency

- A column that is 99 % one shape and 1 % another. Derive a shape per value (for example `Aa9-`: letter case, digits, punctuation) and flag rare shapes, without knowing what the column means

### Schema

- New column, dropped column
- Changed type or precision

### Time-series shape

- Level shifts
- Spikes
- Stuck values: the same number for too long
- Broken seasonality

### Cross-column

- Functional dependencies that break, for example one zip code mapping to two cities
- Sums or totals that no longer add up

## 2. Tools to borrow from

| Tool | What to take |
|---|---|
| [Great Expectations](https://github.com/great-expectations/great_expectations) | Its expectation gallery, as a public list of check types to mine |
| [Soda Core / SodaCL](https://github.com/sodadata/soda-core) | A readable check language; a model for a control schema that non-technical people can read |
| [Deequ / PyDeequ](https://github.com/awslabs/deequ) | A *metrics repository* (compute metrics once, keep their history, run anomaly rules on that history) and *constraint suggestion* (profile the data, then propose checks) |
| [Elementary](https://github.com/elementary-data/elementary) | Rolling-window anomaly tests for volume, freshness and dimensions: plain rules, close to our principle |
| [ADTK](https://github.com/arundo/adtk) | Small composable time-series detectors (threshold, quantile, level shift, persist, seasonal) with one or two parameters each; they map almost directly onto nodes |
| [Pandera](https://github.com/unionai-oss/pandera) | Schema-as-code validation for dataframes; a reference for the ETL-side library and control schema |
| [whylogs](https://github.com/whylabs/whylogs), [ydata-profiling](https://github.com/ydataai/ydata-profiling) | Cheap data profiles to compare over time |
| [OpenRefine](https://github.com/OpenRefine/OpenRefine) | Facets (filter by clicking on distributions) and clustering of near-duplicate values ("these 5 spellings look like one, merge?"): fixes a non-technical person can check and approve |

## 3. Concepts to incorporate

- **Five pillars of data observability** (freshness, volume, schema, distribution, lineage): a top-level structure for grouping anomaly types in the UI.
- **Metrics separate from rules:** compute stable metrics in one layer and apply the user-tweakable decision rules on top. Changing a threshold then reruns on the metric history, not the data, which keeps the preview near real time.
- **Data contracts** (for example the [Open Data Contract Standard](https://github.com/bitol-io/open-data-contract-standard)): when someone verifies an anomaly as expected, that decision can harden into a contract rule.
- **Annotation workflow from labelling tools** such as [Label Studio](https://github.com/HumanSignal/label-studio): states like open, verified, fixed and won't-fix, with who decided what and when.
- **Zoomable overview charts:** [datashader](https://github.com/holoviz/datashader) and [deck.gl](https://github.com/visgl/deck.gl) are built for Google-Maps-like zoom from millions of points down to single rows.
