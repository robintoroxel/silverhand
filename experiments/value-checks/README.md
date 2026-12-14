# Value checks

Four pages for the scan's findings that neither Daily Counts (gaps, count spikes) nor Value Shapes (format shapes) shows. Each draws the app's own data, one row per column (or table) grouped by table, one slot per local day. The scan's findings sit as bars above their rows.

| Page | Shows | Scan tests |
|---|---|---|
| `value-tides.html` | Numeric columns. A daily ribbon of the middle 50% and 90% and the median, on the column's own robust scale. Far-out values appear as sparks above or below. In **Devices** mode, one strand per device: its daily median minus the median of all devices. | level shift, spread change, extreme values |
| `value-strata.html` | Categorical and boolean columns. A 100% stacked bar per day. The ten most common values get muted layers, the rest are grey, and nulls form a dark cap. Values first seen after the opening 14 days glow neon from the day they appear. | category mix, new values |
| `null-weave.html` | Every column that is ever null. Each day cell is coloured by log₂((nulls+1)/(expected+1)) against the column's median daily null share. Days split into 24 hour slivers when zoomed in. An option adds device threads under each column. | null share |
| `echoes.html` | Every table. Pink cells mark rows that exactly copy another row from the same day. A cyan stripe marks keys repeated with different content. When zoomed in, cells show how many times each copied row was loaded and the hours the copies arrived. | duplicate rows |

Hover a day for its numbers, and click it for a card with details and that day's findings. The card links into the running app: the finding, or the day in Daily Counts. The app address defaults to `http://127.0.0.1:8000/`. Override it with `?app=…`.

Zoom widens days faster than rows grow (rows follow the zoom to the power 0.35), so a day can split into hours without a row filling the screen.

## Build

The pages embed aggregates of `data/` (silver tables, `meta.json`, and `scan.json` for findings). Rebuild them after regenerating data or rerunning the scan:

```bash
uv run python experiments/value-checks/build.py               # all four, ~20 s
uv run python experiments/value-checks/build.py echoes        # one
```

`src/*.html` are templates. `build.py` fills in `common.css` and `ui.js` from `../visualizations/src`, `src/vc.js` (the shared frame: layout, month grid, labels, findings, hover, card, app links), `src/vc.css`, and the data.
