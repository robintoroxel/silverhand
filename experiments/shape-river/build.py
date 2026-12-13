"""Build the standalone shape river page from src/shape-river.html.

The page reuses the shared parts in ../visualizations/src (zoomable canvas view,
panel styles and the raw-value generator with its checks in quality.js).

Usage: python build.py
"""
import os

d = os.path.dirname(os.path.abspath(__file__))
shared = os.path.join(d, "..", "visualizations", "src")
read = lambda *p: open(os.path.join(*p), encoding="utf-8").read()
parts = {
    "/*COMMON_CSS*/": read(shared, "common.css"),
    "/*UI_JS*/": read(shared, "ui.js"),
    "/*QUAL_JS*/": read(shared, "quality.js"),
}
HEAD = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n'
s = read(d, "src", "shape-river.html")
for k, v in parts.items():
    s = s.replace(k, v)
out = os.path.join(d, "shape-river.html")
open(out, "w", encoding="utf-8").write(HEAD + s)
print("built shape-river.html", len(s))
