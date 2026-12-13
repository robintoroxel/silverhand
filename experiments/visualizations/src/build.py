"""Inline the shared CSS/JS into each page template and write standalone HTML to ../pages/.

Usage: python build.py            # all templates in src/pages/
       python build.py spiral.html
"""
import os
import sys

d = os.path.dirname(os.path.abspath(__file__))
read = lambda name: open(os.path.join(d, name), encoding="utf-8").read()
css, ui = read("common.css"), read("ui.js")
parts = {
    "/*COMMON_CSS*/": css,
    "/*CORE_JS*/": read("core.js") + "\n" + ui,
    "/*UI_JS*/": ui,
    "/*ROWS_JS*/": read("rows.js"),
    "/*BARS_JS*/": read("bars3d.js"),
    "/*SCULPT_JS*/": read("sculpt.js"),
    "/*QUAL_JS*/": read("quality.js"),
}
HEAD = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n'
out = os.path.join(d, "..", "pages")
os.makedirs(out, exist_ok=True)
names = sys.argv[1:] or sorted(os.listdir(os.path.join(d, "pages")))
for name in names:
    s = open(os.path.join(d, "pages", name), encoding="utf-8").read()
    for k, v in parts.items():
        s = s.replace(k, v)
    if not s.lstrip().lower().startswith("<!doctype"):
        s = HEAD + s
    open(os.path.join(out, name), "w", encoding="utf-8").write(s)
    print("built", name, len(s))
