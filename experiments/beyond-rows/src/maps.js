// ===== beyond rows: the small shared parts (card, panel buttons, finding colours, inline sparklines) =====
const M = (() => {
  const { fmt, pct, esc, dayName, findingLink, dayLink } = VC;
  const TEST_COL = { ...VC.TEST_COL, rows: '#4fd1c5', shape: '#ff8c42' };
  const findColor = f => f.dismissed ? '#4d525c' : TEST_COL[f.tests ? f.tests[0] : f.test] || '#9887ef';
  let onClose = null;
  function card(title, sub, html, close) {
    $('ct').textContent = title; $('cs').textContent = sub; $('ci').innerHTML = html; $('card').hidden = false; onClose = close || null;
  }
  $('cx').onclick = () => { $('card').hidden = true; if (onClose) onClose(); };
  function chrome(V) {
    $('load').hidden = true;
    $('zin').onclick = () => V.zoomAt(V.vw / 2, V.vh / 2, 1.6); $('zout').onclick = () => V.zoomAt(V.vw / 2, V.vh / 2, 1 / 1.6); $('reset').onclick = V.reset;
    $('toggle').onclick = () => { const p = $('panel'); p.classList.toggle('min'); $('toggle').textContent = p.classList.contains('min') ? 'Show' : 'Hide'; };
  }
  function findingsHtml(fs, D) {
    if (!fs.length) return '';
    return '<h3>Scan findings</h3>' + fs.map(f => `<div class="find"><i style="background:${findColor(f)}"></i><div><b>${esc(f.label)} ×${fmt(f.sev)}</b> · ${esc(f.table)}${f.column ? '.' + esc(f.column) : ''}${f.dismissed ? ' <em>dismissed</em>' : f.anomaly ? ' <em>recorded</em>' : ''}<br>${esc(f.text)}<br><em>${D.days[f.d0]}${f.d1 > f.d0 ? ' → ' + D.days[f.d1] : ''}</em> · <a href="${findingLink(f)}" target="_blank" rel="noopener">Open in the app ↗</a></div></div>`).join('');
  }
  /** Inline SVG bars: vals (null = no data), hi = index to highlight, line = optional reference values. */
  function bars(vals, { hi = -1, line = null, color = '#4fd1c5', hiColor = '#fff', h = 54, labels = null } = {}) {
    const n = vals.length, W = 400, mx = Math.max(1e-9, ...vals.filter(v => v != null), ...(line || []).filter(v => v != null)), bw = W / n;
    let s = `<svg viewBox="0 0 ${W} ${h + (labels ? 14 : 0)}" style="width:100%;display:block;margin:4px 0 2px" preserveAspectRatio="none">`;
    vals.forEach((v, i) => { if (v == null) return; const bh = Math.max(v > 0 ? 1 : 0, v / mx * (h - 2)); s += `<rect x="${i * bw + .5}" y="${h - bh}" width="${Math.max(.6, bw - 1)}" height="${bh}" fill="${i === hi ? hiColor : color}"/>`; });
    if (line) { let d = ''; line.forEach((v, i) => { if (v != null) d += `${d && line[i - 1] != null ? 'L' : 'M'}${(i + .5) * bw},${h - v / mx * (h - 2)}`; }); s += `<path d="${d}" fill="none" stroke="#ffd166" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`; }
    if (labels) labels.forEach(([i, t]) => { s += `<text x="${i * bw}" y="${h + 11}" fill="#8a90a0" font-size="10">${esc(t)}</text>`; });
    return s + '</svg>';
  }
  const appDay = (day, table) => `<p class="links"><a href="${dayLink(day, table)}" target="_blank" rel="noopener">This day in the app ↗</a></p>`;
  const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return { card, chrome, findColor, findingsHtml, bars, appDay, TEST_COL, WD, fmt, pct, esc, dayName };
})();
