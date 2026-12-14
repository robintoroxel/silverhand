# Beyond rows

Four pages that break with the value checks' layout (a row per column, a column per day) but keep their spirit: built from the app's own data, drawn on a dark zoomable canvas, every mark linked to a finding or a day in the app.

| Page | Layout | What it shows |
|---|---|---|
| `week-loom.html` | Weeks × weekdays × hours | Each table's weekly rhythm. The same hour of the same weekday lines up in a row, which is the scan's baseline (the median of that slot over the previous six weeks). Colour shows either rows per hour or the ratio to that baseline. Findings are outlined on their hours. Clicking an hour shows that slot in every week. |
| `join-web.html` | Graph | Tables are knots and the keys between them are threads. Orphans (keys with no partner) fray a thread red. Rows older than the row they refer to turn amber. A day strip replays the web day by day. Cards show the orphan key range and what the broken rows share. |
| `rule-lattice.html` | Scatter grid | Rules between columns (order total, price change, payment amount, days late, refund ≤ order, paid after invoiced, returned after ordered), each plotted as expected against actual. Rows that break a rule glow off the line. Each plot has a per-day strip, the scan's findings on the same columns, and what the broken rows share. |
| `day-constellation.html` | Embedding | Every day is a star, placed by ~130 robust scores covering every table and test: row counts, levels, spreads, extremes, mixes, new values, nulls, duplicates and format shapes. Odd days fly out of the cloud. You can remove the weekly rhythm, and you can compare against the scan's findings and the generator's planted problems in `truth.json`. |

Joins and rules are not scan tests yet. In this data they find what the column-by-column scan only sees indirectly:
- the orphan customer ids on 17–18 Nov;
- the legacy_pos price-list bug (91% of the rows that break the order-total rule);
- refunds larger than their order;
- SEPA batch payments booked before their invoice.

## Build

The pages embed aggregates of `data/`. Rebuild after regenerating data or rerunning the scan:

```bash
uv run python experiments/beyond-rows/build.py                     # all four, ~25 s
uv run python experiments/beyond-rows/build.py rule-lattice        # one
```

`build.py` reuses the context and aggregations of `../value-checks/build.py`. The templates in `src/` get `common.css` and `ui.js` from `../visualizations/src`, `vc.js` and `vc.css` from `../value-checks/src`, and `src/maps.js` (card, panel buttons, finding colours, inline bar charts).
