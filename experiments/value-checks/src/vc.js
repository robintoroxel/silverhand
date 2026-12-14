// ===== value checks: one row per column (or table), grouped by table, one slot per day =====
// A page passes rows; each row draws its own days. The frame does the rest: layout, month grid, sticky
// labels, the scan's findings as bars above their rows, hover, the detail card, and links into the app.
const VC = (() => {
  const APP = new URLSearchParams(location.search).get('app') || 'http://127.0.0.1:8000/';
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const TEST_COL = { level: '#b18cff', spread: '#5aa2f0', extremes: '#ff5d5d', mix: '#ffb347', 'new values': '#7cf29a', nulls: '#ffd23f', duplicates: '#ff6fb5' };
  const fmt = v => v == null || !isFinite(v) ? '–' : Math.abs(v) >= 1e6 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(2) : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : +v.toPrecision(3) + '';
  const pct = v => v == null || !isFinite(v) ? '–' : v === 0 ? '0%' : v < 0.001 ? '<0.1%' : v < 0.1 ? (v * 100).toFixed(1) + '%' : Math.round(v * 100) + '%';
  const dayName = s => { const d = new Date(s + 'T00:00:00Z'); return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const findingLink = f => `${APP}#/manage?finding=${encodeURIComponent(f.id)}`;
  const dayLink = (day, table) => `${APP}#/counts?day=${day}${table ? '&pick=' + encodeURIComponent(table) : ''}`;
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  /** Colour along stops [[t, '#hex'], …], t in 0…1. */
  const ramp = stops => t => {
    t = Math.max(0, Math.min(1, t));
    for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1], [t1, c1] = stops[i], k = (t - t0) / (t1 - t0 || 1), a = hex(c0), b = hex(c1);
      return `rgb(${a.map((x, j) => Math.round(x + (b[j] - x) * k)).join(',')})`;
    }
    return stops[stops.length - 1][1];
  };

  /**
   * opt: {data, rows: [{table, key, label, sub, h, draw(ctx, S), tip(i, fy) → [title, sub, rows], card(i) → html,
   *       finds(f) → bool}], findColor?(f), onReady?}
   */
  function frame(opt) {
    const D = opt.data, ND = D.days.length, cv = $('cv');
    const RG = 2.2, TH = 7, LM = 46; // gap above a row (finding bars), table header, label margin (world)
    let rows = [], H = 0, selected = null; // {row, i}
    const layout = () => {
      rows = [];
      let y = 0, last = '';
      for (const r of opt.rows().filter(r => !r.hidden)) {
        if (r.table !== last) { rows.push({ head: r.table, y }); y += TH; last = r.table; }
        rows.push({ ...r, y: y + RG });
        y += RG + r.h;
      }
      H = y;
    };
    layout();
    const V = makeView(cv, {
      maxS: 400,
      ys: (s, hs) => s <= hs ? s : hs * (s / hs) ** 0.35, // days widen fast, rows grow slowly
      world: () => [-LM, -6, ND + 2, H + 2],
      draw,
      hover: (px, py) => {
        const h = hit(px, py);
        if (!h) return hideTip();
        if (h.f) return showTip(px, py, h.f.label + ' · ×' + fmt(h.f.sev), `${h.f.table}${h.f.column ? '.' + h.f.column : ''} · ${D.days[h.f.d0]}${h.f.d1 > h.f.d0 ? ' → ' + D.days[h.f.d1] : ''}`, [[h.f.text, '']]);
        const t = h.row.tip(h.i, h.fy);
        if (t) showTip(px, py, t[0], t[1], t[2]); else hideTip();
      },
    });
    function hit(px, py) {
      const [x, y] = V.toW(px, py);
      for (const r of rows) {
        if (r.head) continue;
        if (y >= r.y - RG && y < r.y) {
          const i = Math.floor(x);
          const f = D.findings.filter(r.finds).find(f => i >= f.d0 && i <= f.d1);
          if (f) return { row: r, f };
        }
        if (y >= r.y && y < r.y + r.h && x >= 0 && x < ND) return { row: r, i: Math.floor(x), fy: (y - r.y) / r.h };
      }
      return null;
    }
    cv.addEventListener('click', e => {
      const h = hit(e.clientX, e.clientY);
      if (!h) return;
      if (h.f) return showCard(`${h.f.label} · ×${fmt(h.f.sev)}`, `${h.f.table}${h.f.column ? '.' + h.f.column : ''} · ${dayName(D.days[h.f.d0])}${h.f.d1 > h.f.d0 ? ' → ' + dayName(D.days[h.f.d1]) : ''}`, findingHtml([h.f]));
      selected = { row: h.row, i: h.i };
      V.ask();
      const fs = D.findings.filter(h.row.finds).filter(f => h.i >= f.d0 && h.i <= f.d1);
      showCard(`${h.row.table}${h.row.key ? '.' + h.row.key : ''}`, dayName(D.days[h.i]), h.row.card(h.i) + findingHtml(fs) +
        `<p class="links"><a href="${dayLink(D.days[h.i], h.row.table)}" target="_blank" rel="noopener">This day in the app ↗</a></p>`);
    });
    function findingHtml(fs) {
      if (!fs.length) return '';
      return '<h3>Scan findings</h3>' + fs.map(f => `<div class="find"><i style="background:${(opt.findColor || defColor)(f)}"></i><div><b>${esc(f.label)} ×${fmt(f.sev)}</b>${f.dismissed ? ' <em>dismissed</em>' : f.anomaly ? ' <em>recorded</em>' : ''}<br>${esc(f.text)}<br><a href="${findingLink(f)}" target="_blank" rel="noopener">Open in the app ↗</a></div></div>`).join('');
    }
    const defColor = f => f.dismissed ? '#4d525c' : TEST_COL[f.tests[0]] || '#9887ef';
    function showCard(title, sub, html) {
      $('ct').textContent = title; $('cs').textContent = sub; $('ci').innerHTML = html; $('card').hidden = false;
    }
    $('cx').onclick = () => { $('card').hidden = true; selected = null; V.ask(); };

    function draw() {
      const ctx = V.ctx, vw = V.vw, vh = V.vh;
      ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--bg') || '#090a10';
      ctx.fillRect(0, 0, vw, vh);
      const [wx0] = V.toW(0, 0), [wx1] = V.toW(vw, 0);
      const i0 = Math.max(0, Math.floor(wx0)), i1 = Math.min(ND, Math.ceil(wx1));
      const dw = V.s;
      // month lines
      ctx.fillStyle = 'rgba(255,255,255,.07)';
      for (let i = i0; i < i1; i++) if (D.days[i].endsWith('-01')) ctx.fillRect(Math.round(V.toS(i, 0)[0]) - .5, 0, 1, vh);
      for (const r of rows) {
        const [, sy] = V.toS(0, r.y);
        if (r.head) {
          const hh = TH * V.sy();
          if (sy > vh || sy + hh < 0) continue;
          if (hh > 9) {
            const t = D.tables.find(t => t.name === r.head);
            ctx.fillStyle = '#eef0f6'; ctx.font = `700 ${Math.min(16, hh * .55)}px "Red Hat Display",sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
            ctx.fillText(`${t ? t.db + '.' + t.schema + '.' : ''}${r.head}`, Math.max(8, V.toS(-LM, 0)[0]), sy + hh * .6);
          }
          continue;
        }
        const ys = V.sy(), hp = r.h * ys;
        if (sy > vh || sy + hp < -RG * ys) continue;
        const S = { x: i => V.toS(i, 0)[0], w: dw, y: sy, h: hp, i0, i1 };
        ctx.save();
        r.draw(ctx, S);
        ctx.restore();
        // findings above the row
        for (const f of D.findings.filter(r.finds)) {
          if (f.d1 < i0 || f.d0 > i1) continue;
          ctx.fillStyle = (opt.findColor || defColor)(f);
          const x0 = S.x(f.d0), x1 = S.x(f.d1 + 1);
          ctx.fillRect(x0, sy - Math.max(2, RG * ys * .75), Math.max(3, x1 - x0 - 1), Math.max(2, RG * ys * .5));
        }
        if (selected && selected.row.table === r.table && selected.row.key === r.key) {
          ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;
          ctx.strokeRect(S.x(selected.i) - 1, sy - 1, Math.max(2, dw) + 2, hp + 2);
        }
        // sticky label
        if (hp >= 7) {
          const lx = V.toS(-2, 0)[0];
          const x = Math.max(lx, 200);
          if (lx < 200) { ctx.fillStyle = 'rgba(9,10,16,.82)'; ctx.fillRect(0, sy, 204, hp); }
          ctx.fillStyle = '#c9ced8'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
          ctx.font = `500 ${Math.min(14, Math.max(9, hp * .42))}px "Red Hat Text",sans-serif`;
          ctx.fillText(r.label, x, sy + hp * (r.sub && hp > 22 ? .36 : .5));
          if (r.sub && hp > 22) { ctx.fillStyle = '#7d8493'; ctx.font = `${Math.min(12, hp * .28)}px "Red Hat Text",sans-serif`; ctx.fillText(r.sub, x, sy + hp * .7); }
        }
      }
      // date axis
      ctx.fillStyle = 'rgba(9,10,16,.85)'; ctx.fillRect(0, vh - 22, vw, 22);
      ctx.fillStyle = '#9aa1b4'; ctx.font = '12px "Red Hat Text",sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const every = dw > 45 ? 1 : dw > 24 ? 2 : dw > 9 ? 7 : 0;
      for (let i = i0; i < i1; i++) {
        const s = D.days[i];
        const lab = every ? (i % every === 0 ? (dw > 130 ? dayName(s) : s.slice(5)) : '') : s.endsWith('-01') ? MON[+s.slice(5, 7) - 1] + ' ' + s.slice(0, 4) : '';
        if (lab) ctx.fillText(lab, V.toS(i, 0)[0] + 3, vh - 11);
      }
    }
    const api = {
      V, relayout: () => { layout(); V.minS = V.home()[2] * .4; [V.cx, V.cy, V.s] = V.home(); V.ask(); }, ask: () => V.ask(),
    };
    V.resize(); [V.cx, V.cy, V.s] = V.home(); V.ask();
    $('load').hidden = true;
    $('zin').onclick = () => V.zoomAt(V.vw / 2, V.vh / 2, 1.6); $('zout').onclick = () => V.zoomAt(V.vw / 2, V.vh / 2, 1 / 1.6); $('reset').onclick = V.reset;
    $('toggle').onclick = () => { const p = $('panel'); p.classList.toggle('min'); $('toggle').textContent = p.classList.contains('min') ? 'Show' : 'Hide'; };
    return api;
  }
  return { frame, fmt, pct, dayName, esc, ramp, hex, TEST_COL, findingLink, dayLink, MON };
})();
