# Changelog

What each version of Silver Hand changed, newest first. There is no stable version yet: expect breaking changes. The app shows this file when you click the version in its header.

## 0.18.0 · 2026-12-24

A new page, Relations: rules between two columns that nearly every row follows, found from the data (a time that is never after another, a code that has exactly one name). It shows one rule at a time with the rows that break it, when most of them happened, and which other fields set them apart. Flag for review records them.

- 0.18.0: Relations, rules between two columns and the rows that break them (#NN)

## 0.17.0 · 2026-12-22

On Value Shapes, a click on a number column opens its value filter below. The filter shows the day or span selected on the river, and its bands are kept when it is closed; a column with bands shows them on a small histogram above its river. The side panel keeps to the selected column.

- 0.17.0: Value Shapes, the filter follows the selected column and keeps its bands (#61)

## 0.16.0 · 2026-12-22

The Duplicates page says under each column name how unique the column is by itself ("unique", "118 repeats"), before you click anything.

- 0.16.0: Duplicates, how unique each column is by itself (#60)

## 0.15.0 · 2026-12-22

A new page, Duplicates: click the columns that make a row unique, and the table shows the rows that share them, next to each other. What differs among them tells copies from records under a wrong key, and a chart shows on which days they lie. Values that differ have a blue background, and an arrow between two rows gives the time from one to the other. Columns that are unique together click shut in green.

- 0.15.0: Duplicates, a table to choose a key and see what repeats (#59)

## 0.14.0 · 2026-12-22

A new page, Keys: one panel per key column, the time across and the key's value up. Red cells hold numbers used twice or found nowhere in the table they refer to; numbers that start again and ranges far from the others are marked, with or without red rows. What a column refers to is learned from its values, and can be confirmed or rejected.

- 0.14.0: Keys, a picture of how each key column is numbered, and when that changes (#58)

## 0.13.0 · 2026-12-22

Anyone can flag what looks different, without knowing its cause or a fix; someone who knows the data triages it with a label on the GitHub issue.

- 0.13.0: flag for review, and triage on GitHub (#57)

## 0.12.0 · 2026-12-22

The mouse and the keys do the same on every diagram page. Double-click zooms in everywhere, also between the cells of Daily Counts. A click on Weekday Patterns selects without flying the view to the week. + − 0 and the arrows zoom and pan on Weekday Patterns and Value Shapes too. Every side panel lists its page's controls.

- 0.12.0: the same mouse and keys on every page (#56)

## 0.11.0 · 2026-12-22

Every diagram page has the same bar under the header: a table picker, the page's own switches, split by and usual is, and a zoom-out. Weekday Patterns and Value Shapes gain the table picker, a zoom-out button and the 0 key. On those two pages, a click on empty space clears the selection but keeps the table, its segment and split.

- 0.11.0: one view bar on every page, with a table picker and a zoom-out (#55)

## 0.10.0 · 2026-12-22

Value Shapes has a value filter for number columns: bands of conditions dragged over the column's histogram, like an equalizer's, show what would turn NULL, each band is proposed as a set_null rule, or several together in one issue and one pull request.

- 0.10.0: a value filter on Value Shapes, to set wrong numbers to NULL (#54)

## 0.9.0 · 2026-12-21

The Daily Counts calendar lies on a plate over a dot grid that moves with the view, with rulers on the edges of the canvas: the weekdays along the top, the years down the right.

- 0.9.0: Daily Counts lies on a plate, with rulers on the canvas's edges (#53)

## 0.8.0 · 2026-12-21

The version in the header opens this changelog.

- 0.8.0: the version in the header opens a changelog (#52)

## 0.7.2 · 2026-12-21

Loaded tables are kept on disk; a bar shows while tables load. Every PR now gets a version and a release.

- 0.7.2: a version and a release for every PR (#50)
- Keep loaded tables on disk; show a bar while tables load (#51)

## 0.7.1 · 2026-12-21

Daily Counts: one zoom-out button, controls list, settings modal.

- Daily Counts: one zoom-out button, controls list, settings modal (#48)

## 0.7.0 · 2026-12-21

Proposals as GitHub issues, countermeasures as rule files, GitHub marks on the diagrams.

- Proposals as GitHub issues, countermeasures as rule files (#45)
- GitHub marks on the diagrams: proposals and what became of them (#46)
- GitHub marks on the diagrams (#46, onto main) (#47)

## 0.6.0 · 2026-12-21

Split by and usual on every page, pages stand on their own, Anomalies page removed.

- Split by and only: a table's segments on every diagram page (#41)
- Usual is: one reference on every page (#42)
- Pages stand on their own: Odd in view, no scan findings on the pages (#43)
- Remove the Anomalies page and the generic statistical tests (#44)

## 0.5.1 · 2026-12-21

Daily Counts refinements: holes for gaps, white spike days, Auto grain.

- Daily Counts: gaps as holes, cream spikes, Auto grain (#37)
- Daily Counts: table names only where they help (#38)
- Daily Counts: drop × usual and the grain options (#39)
- Daily Counts: spike days fill white, glow grows with the multiple (#40)

## 0.5.0 · 2026-12-18

One selection panel, Value Shapes statistics, colour only what is odd.

- One selection and one selection panel on every diagram page (#28)
- Value Shapes: numbers, timestamps, nulls and distinct values (#31)
- Daily Counts: ordinary cells step back, only spikes and gaps are bright (#32)
- Weekday Patterns: colour only what is surely odd (#33)
- Value Shapes: what is ordinary for a column stays muted in its strips (#34)

## 0.4.2 · 2026-12-17

Anomaly catalogue; table, day and finding are kept across pages.

- Add anomaly catalogue and prior-art notes (#22)
- Keep table, day and finding when switching pages (#25)

## 0.4.1 · 2026-12-16

Captions, solid calendar, folding quiet tables, one zoom gesture.

- Daily Counts: captions instead of watermarks (#12)
- Daily Counts: a solid calendar that blends its tables when zoomed out (#13)
- Value Shapes: fold quiet columns, more room for rare shapes (#14)
- Weekday Patterns (was Week Loom): readable rows and weekday labels (#15)
- CLAUDE.md: one worktree and one app server per session (#16)
- Weekday Patterns: what's odd comes first, quiet tables fold (#17)
- No-date tile, placeholder hints and clock-change notches (#18)
- Weekday Patterns and Value Shapes: fewer, larger tables and a scrollbar (#19)
- Daily Counts: one table layout at every zoom; labelled clock changes (#20)
- One zoom gesture on every canvas page (#21)

## 0.4.0 · 2026-12-16

Four new datasets: snapshots & history, 15-minute meters, Excel uploads, SaaS tenants with CDC.

- Four new datasets: snapshots & history, 15-minute meters, Excel uploads, SaaS tenants with CDC (#11)

## 0.3.3 · 2026-12-15

Spike sliders, Classic look removed, rare-shape lane, suspicious-date tiles.

- Daily Counts: sliders for how far from usual makes a spike (#7)
- Daily Counts: remove the Classic look (#8)
- Value Shapes: a lane for rare shapes above each river (#9)
- Daily Counts: suspicious dates are tiles outside the calendar (#10)

## 0.3.2 · 2026-12-15

Spikes and gaps stand out in the Daily Counts map.

- Silver Hand 0.3.2: spikes and gaps stand out in the Daily Counts map (#6)

## 0.3.1 · 2026-12-15

New pages, alternative datasets, rule-learning tests; fast page loads, no more UI freezes.

- Silver Hand 0.2–0.3: new pages, alternative datasets, rule-learning tests (#4)
- Silver Hand 0.3.1: fast page loads, no more UI freezes (#5)

## 0.2.1 · 2026-12-14

Stray timestamps, fixed views, status pills.

- Silver Hand 0.2.1: stray timestamps, fixed views, status pills (#3)

## 0.2.0 · 2026-12-14

Daily Counts, Week Loom and Value Shapes pages replace 0.1's Explore page.

- Silver Hand 0.2: Daily Counts, Week Loom and Value Shapes (#2)

## 0.1.0 · 2026-12-11

The first version: an anomaly scan, with Explore and Anomalies pages.
