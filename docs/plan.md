# Silver Hand — Plan

Silver Hand finds, manages and fixes anomalies in the **silver layer** of an ETL pipeline.

- **Discovery and management** happen in a web app.
- **Cleaning** happens in the ETL itself: silver jobs call the `silverhand` library. The library reads the deployed countermeasures from a small control schema and applies them.
- **Version 1 runs fully locally on synthetic data.** The anomalies in that data are planted on purpose, so we know what the app should find and can check that the library fixes it.

---

## 1. Architecture

```
┌──────────────────────── Web app ────────────────────────┐
│  EDA page (main view + detail view)   Management page   │
│        │  WebGL2 tracks                  │ cards+status │
└────────┼─────────────────────────────────┼──────────────┘
         │ HTTP (Arrow / JSON)             │
┌────────▼─────────────────────────────────▼──────────────┐
│  API (FastAPI)                                          │
│  - catalog: tables / columns                            │
│  - tiles: LOD quantile tiles + raw points               │
│  - contrast: selected vs. non-selected                  │
│  - pca: T² / Q before | selected | after                │
│  - anomalies + countermeasures CRUD, status workflow    │
└────────┬─────────────────────────────────┬──────────────┘
         │                                 │
┌────────▼─────────┐            ┌──────────▼──────────────┐
│ Silver data      │            │ Control schema          │
│ (Parquet, read   │            │ (DuckDB/SQLite locally; │
│  via DuckDB)     │            │  Delta table later)     │
└────────▲─────────┘            └──────────▲──────────────┘
         │ writes                          │ reads "deployed"
┌────────┴─────────────────────────────────┴──────────────┐
│ ETL job → silverhand.apply(df, table="orders")          │
└─────────────────────────────────────────────────────────┘
```

### Proposed stack

| Part | Choice | Why |
|---|---|---|
| Backend | Python 3.12, FastAPI, managed with uv | Same language as the library and the ETL |
| Query engine | DuckDB over Parquet | Fast local aggregation; quantiles per bin in SQL |
| Statistics | numpy, scipy | PCA via SVD; F/χ² limits for T² and Q |
| Frontend | Vite + TypeScript + React | App shell, tables, forms |
| Rendering | WebGL2, via `regl` or raw shaders | GPU drawing of tracks, bands and points |
| Data transfer | Arrow IPC / raw `Float32Array` | Goes straight into GPU buffers without JSON parsing |
| Control schema | DuckDB file (`control.duckdb`) | Small; maps cleanly to Delta tables later |

---

## 2. EDA page: main view

This view borrows from **Ableton's arrangement view**. Every column of every silver table is a **track**, and all tracks are visible at once.

### Layout
- **Rows:** one track per column, grouped by table like Ableton track groups. Each table group can collapse into a summary track.
- **Shared x axis:** the ordering key of each table, by default a timestamp (event or ingestion time). All tables share one time axis, so anomalies can be compared across tables.
- **Navigation like Google Maps:** zoom with the scroll wheel, pan by dragging, scale tracks vertically. A minimap/overview strip at the top shows where the viewport is.

### Two rendering levels: quantile bands, then raw dots
1. **Zoomed out:** each pixel column (an x bin) shows **5 quantiles**, by default p5 / p25 / p50 / p75 / p95. They are drawn as nested filled bands with a median line, *not* as a heat map. Nulls and out-of-range values show as a thin strip under each track, for example the null rate per bin.
2. **Zoomed in:** once the rows per bin drop below a threshold (for example ≤ 1 row per pixel or ≤ N visible rows), the track **flips to raw dots**, with one point per row.
3. The switch happens per track, and the transition is smooth (a short crossfade).

### Level-of-detail pyramid (the "map tiles")
- Each table/column gets a precomputed pyramid of zoom levels. Level `k` uses bins of width `base · 2^k`.
- One tile is a fixed number of bins (for example 512) and holds 5 quantiles, the count and the null count per bin, all as `Float32`.
- The client asks for `(table, column, level, tile_index)` and caches tiles in an LRU cache. It also prefetches neighbouring tiles.
- Raw tiles hold `(x, y, row_id)` for the rows in range.
- Locally we compute this with DuckDB (`quantile_cont` per bin, grouped). Quantiles cannot be merged exactly, so each level is computed from raw data. That is fine at synthetic scale. If we need it later, KLL or t-digest sketches would allow approximate merging.

### Column types
| Type | Zoomed out | Zoomed in |
|---|---|---|
| Numeric | 5 quantile bands + median line | dots |
| Timestamp/date | quantiles over epoch values | dots |
| Categorical | stacked shares of the top-k categories plus "other" (quantiles don't make sense here) | colored ticks |
| Boolean | true-rate line | ticks |

### Selection
- **Brush a time range** on one track, a table group or all tracks.
- An optional **value range** (a y brush) on a numeric track narrows the selection to, for example, "values above p95 in this window".
- The selection is stored as a **predicate**: `table`, a time range and an optional value condition. The detail view, the anomaly record and later the countermeasure all reuse this predicate.

---

## 3. EDA page: detail view

The detail view opens when the user makes a selection in the main view. It answers one question: **how does the selected part differ from the rest?**

### 3.1 Contrast pivot table (selected vs. non-selected)
One row per column of the selected table, sorted by effect size:

| Column | Median sel. | Median non-sel. | Δ | Robust z = Δ / MAD(non-sel.) | Null % sel. / non-sel. | Distinct sel. / non-sel. |
|---|---|---|---|---|---|---|

- Categorical columns show the categories whose share changes most, for example `status='CANCELLED': 2% → 31%`.
- **Pivoting:** the table can optionally be split by a categorical dimension (for example `source_system` or `country`). This shows whether the deviation is concentrated in one group.
- Clicking a row highlights that track in the main view.

### 3.2 PCA monitoring: before | selected | after
Right after a selection, the backend fits a PCA and evaluates **Hotelling's T²** and **Q residuals (SPE)** on three windows:

```
   ───────── before ─────────┃──── selected ────┃───── after ─────
   PCA fitted here (reference) │                  │
```

- **Reference window:** by default the stretch directly before the selection, the same length as the selection or at least M rows. The window length is adjustable.
- **Preprocessing:** numeric columns only. They are standardized with the reference mean/std, and nulls are imputed with the reference median (with a flag).
- **Number of components:** the smallest k that explains ≥ 90 % of the variance, adjustable.
- **Control limits:**
  - T² uses the F distribution: `k(n−1)(n+1) / (n(n−k)) · F(α; k, n−k)`.
  - Q uses the Jackson–Mudholkar limit.
  - Default α = 0.01.
- **Output:**
  - T² and Q over time for all three windows, color-coded, with the limits as lines. Drawn on the GPU in the same style as the tracks.
  - A summary table with the share of rows above the T² or Q limit per window.
  - **Contribution plot** (suggested extra): which columns drive Q (or T²) in the selected window. This connects the PCA view back to concrete columns and countermeasures.
- **How to read it:**
  - High T² with normal Q: values are extreme, but the relationships between columns hold.
  - High Q: the relationships themselves break, for example a unit change in one column or a broken join.
  - Back to normal after the selection: the anomaly was transient.
  - Still high after the selection: a level shift or regime change.

### 3.3 Actions
- **Propose an anomaly** from the current selection. This creates a record with status `proposed`, saves the predicate, a snapshot of the contrast/PCA statistics and a thumbnail, and adds an optional proposed countermeasure.

---

## 4. Management page

An overview of all anomalies as cards or rows:

- **Picture:** a thumbnail of the affected tracks around the selection, with the selection highlighted. It is rendered when the anomaly is proposed (a canvas snapshot from the client, stored as PNG).
- Table, columns, time range and the main contrast metrics (for example the largest robust z and the share above the Q limit).
- **Status**, as a badge and a filter:

```
proposed ──► confirmed ──► deployed
    │            │
    └──► rejected ◄┘          (deployed ──► confirmed = roll back)
```

- The countermeasure attached to each anomaly can be edited while its status is `proposed` or `confirmed`.
- A **dry run** before deploying shows how many rows the countermeasure would touch on the current silver data.
- A status history records who changed what and when, plus a comment.
- **Open in EDA** jumps back to the main view, zoomed to the anomaly.

---

## 5. Control schema (the link between app and ETL)

```sql
anomaly (
  anomaly_id      TEXT PRIMARY KEY,
  table_name      TEXT,
  columns         TEXT[],          -- affected columns
  predicate       JSON,            -- time range + optional value condition
  title           TEXT,
  description     TEXT,
  stats_snapshot  JSON,            -- contrast + PCA summary at time of proposal
  thumbnail       BLOB,            -- PNG
  status          TEXT,            -- proposed | confirmed | rejected | deployed
  created_at      TIMESTAMP,
  updated_at      TIMESTAMP
)

countermeasure (
  countermeasure_id TEXT PRIMARY KEY,
  anomaly_id        TEXT REFERENCES anomaly,
  kind              TEXT,          -- see below
  params            JSON,
  version           INT,
  created_at        TIMESTAMP
)

status_history (
  anomaly_id  TEXT,
  from_status TEXT,
  to_status   TEXT,
  changed_by  TEXT,
  comment     TEXT,
  changed_at  TIMESTAMP
)
```

Suggested **declarative** countermeasure types, interpreted by the library rather than stored as code:

| kind | Effect |
|---|---|
| `quarantine` | Move matching rows to a `<table>__quarantine` table |
| `drop` | Remove matching rows |
| `set_null` | Set the given columns to NULL in matching rows |
| `clip` | Clip values to [lo, hi] |
| `impute` | Replace values with the reference median, or a constant |
| `scale` | Multiply by a factor, for example to fix a unit error (÷1000) |
| `map_values` | Remap categorical values |
| `dedupe` | Deduplicate on key columns |
| `flag` | Keep the row and add `_sh_flags` (a soft countermeasure) |

## 6. ETL library `silverhand`

```python
import silverhand as sh

sh_ctx = sh.connect("control.duckdb")          # later: Delta / Unity Catalog
df_clean, report = sh_ctx.apply(df, table="orders")
```

- Loads all countermeasures whose anomaly is `deployed` and whose `table_name` matches. They are applied in a deterministic order: quarantine/drop first, then value fixes, then flags.
- Each predicate becomes a filter expression. Locally this is pandas/polars or DuckDB SQL; a PySpark backend comes later.
- Returns a **report** (rows touched per countermeasure) and optionally writes it back to an `apply_log` table. This closes the loop: the management page can show "deployed, touched 1,204 rows in the last run".
- **Idempotent:** applying twice gives the same result.

---

## 7. Synthetic data

A seeded generator (`silverhand-synth`) writes Parquet tables into `data/silver/` and a ground-truth file `data/truth.json`.

**Tables (proposal):**
- `orders`: order_ts, customer_id, amount, quantity, unit_price, status, country, source_system
- `sensor_readings`: ts, device_id, temperature, pressure, humidity, power (correlated, which suits PCA)
- `customers`: a smaller dimension table, for referential-integrity cases

**Planted anomalies**, one or more per type, each with a known time range:

| Type | Example | Who should catch it |
|---|---|---|
| Spike | Values of `amount` ×50 for 10 minutes | Quantile bands, T² |
| Level shift | `temperature` +5 °C permanently from date X | Bands; PCA "after" stays high |
| Unit change | `pressure` in Pa instead of hPa for one day | Q residuals, contrast table |
| Null burst | `humidity` NULL for one device for 2 h | Null strip, contrast table |
| Stuck value | `power` constant for 6 h | Bands collapse; dots |
| Correlation break | `quantity·unit_price ≠ amount` for one source system | **Mainly Q**, pivot by `source_system` |
| Category drift | Share of `status='CANCELLED'` jumps | Categorical track, contrast table |
| Duplicate burst | Rows duplicated during a load window | Row-count strip, `dedupe` |

The ground truth makes the system testable: (a) does the selection on the planted range rank the right column first, and (b) does `apply` remove the anomaly after deployment?

---

## 8. Repo layout (proposal)

```
silverhand/
├── docs/                    # this plan, later ADRs
├── synth/                   # synthetic data generator
├── backend/                 # FastAPI: catalog, tiles, contrast, pca, anomalies
├── frontend/                # Vite + TS + React + WebGL2
│   └── src/gl/              # track renderer, band + point shaders
├── lib/silverhand/          # ETL library (pip-installable)
├── examples/etl_job.py      # demo silver job that calls the library
├── data/                    # generated, git-ignored
└── pyproject.toml / uv workspace
```

## 9. Build order

1. **Synthetic data + truth file**: the foundation for everything else.
2. **Control schema + library `apply`**, with tests against the truth file. This can be finished without the UI.
3. **Backend tiles**: LOD pyramid, quantile tiles, raw tiles.
4. **Main view**: WebGL2 track renderer (bands → dots), zoom/pan, table groups.
5. **Selection → contrast pivot table.**
6. **PCA endpoint + T²/Q view** (before | selected | after), contribution plot.
7. **Propose anomaly → management page** with thumbnails, status workflow and dry run.
8. **End-to-end demo**: find, propose, confirm and deploy, then run `examples/etl_job.py` and see the anomaly gone in the main view.

## 10. Open questions

- **X axis:** is it always a timestamp, or sometimes a row/load order (batch id)? How should tables without a time column be handled?
- **Quantiles:** p5/p25/p50/p75/p95, or min/p25/p50/p75/max? Min/max makes outliers visible, but a single value dominates the band.
- **Selection scope:** a single table, or a time range across several tables, which would need joins or alignment for the contrast and PCA steps?
- **PCA reference:** should the window right before the selection always be the default, or should a "known good" reference period be storable per table?
- **Countermeasures:** are the declarative types above enough, or are custom (SQL/Python) countermeasures needed?
- **Target platform:** Databricks (Delta / Unity Catalog control schema, PySpark backend), and from which milestone on?
- **Users/roles:** who may confirm and deploy? (A single local user is enough for v1.)
