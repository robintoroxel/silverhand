# Shape river

Every value of a column reduced to its shape (`A` for a run of capitals, `a` for a run of lower case, `9` per digit), drawn as a stacked bar per batch. 67 columns of a synthetic warehouse (10 tables, 120 daily batches) flow from left to right, grouped by table.

- Usual shapes (at least 5% of a typical batch) in a slate ramp, lighter for less common ones
- Rare shapes in hot hues, one hue per shape, so a new format stands out
- Disguised nulls (`n/a`, `-`, `9999`, empty strings …) in amber, true nulls as black gaps
- "Only surprises" greys out the usual shapes
- Hover a bar for that batch's shapes with example values; click a column for its shape inventory (count, first and last batch, example)

Planted problems that show up here include German date and number formats for a week, cents instead of euros, dropped leading zeros in EANs, grams instead of kilograms, trailing spaces in e-mail addresses and placeholder amounts.

Open `shape-river.html` in a browser. It is standalone; fonts come from Google Fonts.

## Source

`src/shape-river.html` is a template. `build.py` fills in the shared parts from `../visualizations/src`: `common.css`, `ui.js` (zoomable canvas view, tooltip) and `quality.js` (raw-value generator, shape profiling and the checks used by the check map and column fingerprints).

```bash
cd experiments/shape-river
python build.py
```
