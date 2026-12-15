/* Small SVG chart helpers: a line chart with reference lines and a grouped bar chart.
 * Both include a hover tooltip. No external libraries. */
(function (root) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  function el(name, attrs, parent) {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function niceTicks(min, max, count) {
    const span = max - min || 1;
    const step0 = span / count, mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const err = step0 / mag;
    const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * mag;
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(10));
    return ticks;
  }
  function makeTip(container) {
    let tip = container.querySelector('.tip');
    if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; container.appendChild(tip); }
    return tip;
  }
  function fillTip(tip, title, rows) {
    tip.textContent = '';
    const t = document.createElement('div'); t.className = 't'; t.textContent = title; tip.appendChild(t);
    for (const r of rows) {
      const row = document.createElement('div'); row.className = 'r';
      const left = document.createElement('span');
      const ln = document.createElement('i'); ln.className = 'ln'; ln.style.background = r.color; left.appendChild(ln);
      left.appendChild(document.createTextNode(r.name));
      const b = document.createElement('b'); b.textContent = r.value;
      row.appendChild(left); row.appendChild(b); tip.appendChild(row);
    }
  }
  function placeTip(tip, container, px, py) {
    const cw = container.clientWidth;
    tip.style.opacity = 1;
    const tw = tip.offsetWidth;
    let x = px + 14; if (x + tw > cw) x = px - tw - 14;
    tip.style.left = Math.max(0, x) + 'px';
    tip.style.top = Math.max(0, py - 10) + 'px';
  }

  // series: [{name, color, points:[{x,y}]}]; refs: [{name, color, y}]
  function lineChart(container, opts) {
    container.textContent = '';
    const W = 560, H = 260, m = { l: 46, r: 92, t: 12, b: 34 };
    const pts = opts.series.flatMap(s => s.points);
    if (!pts.length) return;
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y).concat((opts.refs || []).map(r => r.y));
    const xMin = opts.xMin !== undefined ? opts.xMin : 0, xMax = opts.xMax || Math.max(...xs);
    const yt = niceTicks(Math.max(0, Math.min(...ys) * 0.85), Math.max(...ys) * 1.05, 4);
    const yMin = yt[0], yMax = yt[yt.length - 1];
    const sx = v => m.l + (v - xMin) / (xMax - xMin || 1) * (W - m.l - m.r);
    const sy = v => H - m.b - (v - yMin) / (yMax - yMin || 1) * (H - m.t - m.b);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.aria || 'Line chart' }, container);
    const g = el('g', { class: 'grid' }, svg), ax = el('g', { class: 'axis' }, svg);
    for (const v of yt) {
      el('line', { x1: m.l, x2: W - m.r, y1: sy(v), y2: sy(v) }, g);
      el('text', { x: m.l - 8, y: sy(v) + 4, 'text-anchor': 'end' }, ax).textContent = v;
    }
    for (const v of niceTicks(xMin, xMax, 5)) {
      if (v > xMax) continue;
      el('text', { x: sx(v), y: H - m.b + 18, 'text-anchor': 'middle' }, ax).textContent = v >= 1000 ? (v / 1000) + 'k' : v;
    }
    el('text', { x: W - m.r, y: H - 2, 'text-anchor': 'end' }, ax).textContent = opts.xLabel || '';
    el('text', { x: 4, y: m.t - 2 + 0, 'text-anchor': 'start', dy: -2 }, ax).textContent = '';
    // reference lines with direct labels
    const refG = el('g', { class: 'ref' }, svg);
    const placed = [];
    for (const r of (opts.refs || [])) {
      el('line', { x1: m.l, x2: W - m.r, y1: sy(r.y), y2: sy(r.y), stroke: r.color, 'stroke-width': 2, 'stroke-dasharray': '5 5' }, refG);
      let ly = sy(r.y) + 4; for (const p of placed) if (Math.abs(p - ly) < 14) ly = p + (ly >= p ? 14 : -14);
      placed.push(ly);
      el('text', { x: W - m.r + 6, y: ly }, refG).textContent = r.name;
    }
    for (const s of opts.series) {
      if (!s.points.length) continue;
      const d = s.points.map((p, i) => (i ? 'L' : 'M') + sx(p.x).toFixed(1) + ' ' + sy(p.y).toFixed(1)).join(' ');
      el('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
      const last = s.points[s.points.length - 1];
      el('circle', { cx: sx(last.x), cy: sy(last.y), r: 4, fill: s.color, stroke: '#172a43', 'stroke-width': 2 }, svg);
      if (s.best) el('circle', { cx: sx(s.best.x), cy: sy(s.best.y), r: 5, fill: 'none', stroke: s.color, 'stroke-width': 2 }, svg);
    }
    el('text', { x: m.l, y: m.t + 2, fill: '#a9b6c9', 'font-size': 12 }, svg).textContent = '';
    // hover layer
    const hair = el('line', { y1: m.t, y2: H - m.b, stroke: '#a9b6c9', 'stroke-width': 1, opacity: 0 }, svg);
    const hit = el('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: 'transparent' }, svg);
    const tip = makeTip(container);
    const main = opts.series[0];
    const move = ev => {
      const box = svg.getBoundingClientRect();
      const vx = (ev.clientX - box.left) / box.width * W;
      let best = main.points[0];
      for (const p of main.points) if (Math.abs(sx(p.x) - vx) < Math.abs(sx(best.x) - vx)) best = p;
      hair.setAttribute('x1', sx(best.x)); hair.setAttribute('x2', sx(best.x)); hair.setAttribute('opacity', .5);
      const rows = opts.series.map(s => { const p = s.points.find(q => q.x === best.x); return p && { name: s.name, color: s.color, value: opts.fmt(p.y) }; }).filter(Boolean)
        .concat((opts.refs || []).map(r => ({ name: r.name, color: r.color, value: opts.fmt(r.y) })));
      fillTip(tip, (opts.xName || 'x') + ' ' + best.x, rows);
      placeTip(tip, container, sx(best.x) / W * box.width, ev.clientY - container.getBoundingClientRect().top);
    };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerleave', () => { tip.style.opacity = 0; hair.setAttribute('opacity', 0); });
  }

  // categories: [label]; series: [{name, color, values:[{mean,std}|null]}]
  function barChart(container, opts) {
    container.textContent = '';
    const W = 920, H = 350, m = { l: 52, r: 12, t: 24, b: 38 };
    // opts.scaleBy: series that set the axis; taller bars of the others are cut and labelled
    const all = (opts.scaleBy || opts.series).flatMap(s => s.values.filter(Boolean).map(v => v.mean + (v.std || 0)));
    const yt = niceTicks(0, Math.max(...all) * 1.05, 5);
    const yMax = yt[yt.length - 1];
    const sy = v => H - m.b - v / yMax * (H - m.t - m.b);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.aria || 'Bar chart' }, container);
    const g = el('g', { class: 'grid' }, svg), ax = el('g', { class: 'axis' }, svg);
    for (const v of yt) {
      el('line', { x1: m.l, x2: W - m.r, y1: sy(v), y2: sy(v) }, g);
      el('text', { x: m.l - 8, y: sy(v) + 4, 'text-anchor': 'end' }, ax).textContent = opts.tick ? opts.tick(v) : v;
    }
    const nC = opts.categories.length, nS = opts.series.length;
    const groupW = (W - m.l - m.r) / nC, inner = groupW * 0.72, gap = 2;
    const barW = Math.min(36, (inner - gap * (nS - 1)) / nS);
    const tip = makeTip(container);
    opts.categories.forEach((cat, ci) => {
      const gx = m.l + ci * groupW + (groupW - (barW * nS + gap * (nS - 1))) / 2;
      el('text', { x: m.l + ci * groupW + groupW / 2, y: H - m.b + 22, 'text-anchor': 'middle' }, ax).textContent = cat;
      opts.series.forEach((s, si) => {
        const v = s.values[ci]; if (!v) return;
        const cut = v.mean > yMax;
        const x = gx + si * (barW + gap), y = sy(Math.min(v.mean, yMax)), h = Math.max(1, sy(0) - y);
        const r = Math.min(4, barW / 2, h);
        const d = `M${x} ${sy(0)} V${y + r} Q${x} ${y} ${x + r} ${y} H${x + barW - r} Q${x + barW} ${y} ${x + barW} ${y + r} V${sy(0)} Z`;
        const bar = el('path', { d, fill: s.color, tabindex: 0 }, svg);
        if (cut) el('text', { x: x + barW / 2, y: m.t - 5, 'text-anchor': 'middle', fill: '#f4f7fb', 'font-size': 12, 'font-weight': 700 }, svg).textContent = '↑ ' + opts.fmt(v.mean);
        if (v.std && !cut) {
          const cx = x + barW / 2;
          el('line', { x1: cx, x2: cx, y1: sy(v.mean + v.std), y2: sy(Math.max(0, v.mean - v.std)), stroke: '#f4f7fb', 'stroke-width': 1.5, opacity: .7 }, svg);
          el('line', { x1: cx - 4, x2: cx + 4, y1: sy(v.mean + v.std), y2: sy(v.mean + v.std), stroke: '#f4f7fb', 'stroke-width': 1.5, opacity: .7 }, svg);
        }
        const hit = el('rect', { x: x - 1, y: m.t, width: barW + 2, height: H - m.t - m.b, fill: 'transparent' }, svg);
        const show = ev => {
          bar.setAttribute('opacity', .8);
          fillTip(tip, cat, [{ name: s.name, color: s.color, value: opts.fmt(v.mean) + (v.std ? ' ± ' + opts.fmt(v.std) : '') }]);
          const box = svg.getBoundingClientRect();
          placeTip(tip, container, (x + barW) / W * box.width, ev && ev.clientY ? ev.clientY - container.getBoundingClientRect().top : y / H * box.height);
        };
        const hide = () => { bar.setAttribute('opacity', 1); tip.style.opacity = 0; };
        hit.addEventListener('pointermove', show); hit.addEventListener('pointerleave', hide);
        bar.addEventListener('focus', () => show(null)); bar.addEventListener('blur', hide);
      });
    });
    el('line', { x1: m.l, x2: W - m.r, y1: sy(0), y2: sy(0), stroke: '#3a5279', 'stroke-width': 1 }, svg);
  }

  root.Charts = { lineChart, barChart };
})(window);
