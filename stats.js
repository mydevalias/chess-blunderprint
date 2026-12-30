/* Trends and comparisons on the dashboard.
 *
 * - A table that compares all games in view with one group: your last 20% of games, the first
 *   20%, the last 10, as White or Black, against stronger or weaker opponents, or one time control.
 * - Accuracy game by game, with a rolling average. The chosen group's games are highlighted.
 * - Your average winning chances by move number, for all games and for the group.
 * - Mistakes by move number, per 100 of your moves.
 * - Score by opponent strength.
 *
 * Charts are plain SVG, drawn at the container's real width so text stays readable on phones.
 * Uses helpers from app.js and insights.js: buildInsights, winPercent, pgnHeader, renderBars, Review.
 */
'use strict';

const SERIES_GROUP = '#9474f0';   // the selected group (validated on the dark panel surface)
const SERIES_ALL = '#8f8a82';     // context: all games, drawn dashed

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const signed = (v, d) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(d);

function myRating(rec) {
  return Number(pgnHeader(rec.pgn || '', rec.meta.color === 'w' ? 'WhiteElo' : 'BlackElo')) || null;
}

function shortDate(rec) {
  return rec.meta.endTime ? new Date(rec.meta.endTime * 1000).toLocaleDateString([], { month: 'short', day: 'numeric', year: '2-digit' }) : '';
}

// ---------------------------------------------------------------- metrics

function metricsOf(recs) {
  const n = recs.length;
  const ins = buildInsights(recs);
  const ms = ins.all;
  const wins = recs.filter((r) => r.meta.result === 'win').length;
  const draws = recs.filter((r) => r.meta.result === 'draw').length;
  const moves = ins.phaseRates.reduce((s, r) => s + r.moves, 0);
  const phase = (p) => {
    const r = ins.phaseRates.find((x) => x.phase === p);
    return r && r.moves >= 30 ? r.rate : null;
  };
  const accs = recs.map((r) => r.accuracy).filter((a) => a !== null && a !== undefined);
  return {
    n,
    score: n ? ((wins + draws / 2) / n) * 100 : null,
    accuracy: mean(accs),
    perGame: n ? ms.length / n : null,
    blundersPerGame: n ? ms.filter((m) => m.severity === 'Blunder').length / n : null,
    per100: moves ? (ms.length / moves) * 100 : null,
    cost: ms.length ? mean(ms.map((m) => m.drop)) : null,
    conversion: ins.winning.length >= 2 ? (ins.converted.length / ins.winning.length) * 100 : null,
    opening: phase('Opening'),
    middlegame: phase('Middlegame'),
    endgame: phase('Endgame'),
    myRating: mean(recs.map(myRating).filter(Boolean)),
    oppRating: mean(recs.map((r) => Number(r.meta.opponentRating)).filter(Boolean)),
  };
}

// same: the smallest difference worth calling out. better: which direction is good (null: context only).
const METRICS = [
  { k: 'score', label: 'Score', title: 'Wins plus half the draws', fmt: (v) => v.toFixed(0) + '%', d: (v) => signed(v, 0) + ' pts', better: 'higher', same: 5 },
  { k: 'accuracy', label: 'Accuracy', fmt: (v) => v.toFixed(1) + '%', d: (v) => signed(v, 1) + ' pts', better: 'higher', same: 1.5 },
  { k: 'perGame', label: 'Mistakes per game', fmt: (v) => v.toFixed(1), d: (v) => signed(v, 1), better: 'lower', same: 0.3 },
  { k: 'blundersPerGame', label: 'Blunders per game', fmt: (v) => v.toFixed(2), d: (v) => signed(v, 2), better: 'lower', same: 0.1 },
  { k: 'per100', label: 'Mistakes per 100 moves', fmt: (v) => v.toFixed(1), d: (v) => signed(v, 1), better: 'lower', same: 0.5 },
  { k: 'cost', label: 'Average cost of a mistake', title: 'Winning chances lost per mistake', fmt: (v) => v.toFixed(0) + '%', d: (v) => signed(v, 0) + ' pts', better: 'lower', same: 2 },
  { k: 'conversion', label: 'Won after being ahead', title: 'Of the games where you were clearly winning, how many you won', fmt: (v) => v.toFixed(0) + '%', d: (v) => signed(v, 0) + ' pts', better: 'higher', same: 10 },
  { k: 'opening', label: 'Opening mistakes / 100 moves', fmt: (v) => v.toFixed(1), d: (v) => signed(v, 1), better: 'lower', same: 0.7 },
  { k: 'middlegame', label: 'Middlegame mistakes / 100 moves', fmt: (v) => v.toFixed(1), d: (v) => signed(v, 1), better: 'lower', same: 0.7 },
  { k: 'endgame', label: 'Endgame mistakes / 100 moves', fmt: (v) => v.toFixed(1), d: (v) => signed(v, 1), better: 'lower', same: 0.7 },
  { k: 'myRating', label: 'Your rating', fmt: (v) => v.toFixed(0), d: (v) => signed(v, 0), better: null, same: 15 },
  { k: 'oppRating', label: 'Opponents’ rating', fmt: (v) => v.toFixed(0), d: (v) => signed(v, 0), better: null, same: 15 },
];

// How a group's value compares: 'better', 'worse', 'same' or 'info' (context rows).
function verdict(metric, diff) {
  if (Math.abs(diff) < metric.same) return 'same';
  if (!metric.better) return 'info';
  return (diff > 0) === (metric.better === 'higher') ? 'better' : 'worse';
}

// Plain-language pieces for the headline.
const PHRASES = {
  accuracy: (d) => `your accuracy is ${d > 0 ? 'up' : 'down'} ${Math.abs(d).toFixed(1)} points`,
  score: (d) => `you score ${Math.abs(d).toFixed(0)} points ${d > 0 ? 'more' : 'less'}`,
  perGame: (d) => `you make ${Math.abs(d).toFixed(1)} ${d < 0 ? 'fewer' : 'more'} mistakes per game`,
  blundersPerGame: (d) => `you blunder ${d < 0 ? 'less' : 'more'} often (${signed(d, 2)} per game)`,
  conversion: (d) => `you ${d > 0 ? 'convert more' : 'let slip more'} of your winning positions (${signed(d, 0)} pts)`,
  cost: (d) => `your mistakes cost ${Math.abs(d).toFixed(0)} points ${d < 0 ? 'less' : 'more'} each`,
};

// ---------------------------------------------------------------- groups

function groupsOf(recs) {
  const n = recs.length;
  const out = [];
  const add = (id, label, phrase, list, counted = true) => {
    if (list.length >= 2 && list.length < n) out.push({ id, short: label, label: counted ? `${label} (${list.length} games)` : label, phrase, recs: list });
  };
  const k = Math.max(2, Math.ceil(n * 0.2));
  if (n >= 5) add('last20', 'Last 20%', 'In your last 20% of games', recs.slice(-k));
  if (n >= 20) add('last10', 'Last 10 games', 'In your last 10 games', recs.slice(-10), false);
  if (n >= 5) add('first20', 'First 20%', 'In your earliest 20% of games', recs.slice(0, k));
  add('white', 'As White', 'As White', recs.filter((r) => r.meta.color === 'w'));
  add('black', 'As Black', 'As Black', recs.filter((r) => r.meta.color === 'b'));
  const diff = (r) => {
    const me = myRating(r);
    const opp = Number(r.meta.opponentRating);
    return me && opp ? opp - me : null;
  };
  add('stronger', 'Against stronger', 'Against stronger opponents', recs.filter((r) => diff(r) !== null && diff(r) >= 50));
  add('weaker', 'Against weaker', 'Against weaker opponents', recs.filter((r) => diff(r) !== null && diff(r) <= -50));
  const classes = [...new Set(recs.map((r) => r.meta.timeClass))].filter((c) => c && c !== 'unknown');
  if (classes.length > 1) {
    for (const c of classes) {
      const name = c[0].toUpperCase() + c.slice(1);
      add('tc-' + c, name, 'In ' + c, recs.filter((r) => r.meta.timeClass === c));
    }
  }
  return out;
}

// ---------------------------------------------------------------- tooltip

const ChartTip = {
  el: null,
  show(html, x, y) {
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'chart-tip';
      document.body.appendChild(this.el);
    }
    this.el.innerHTML = html;
    this.el.style.display = 'block';
    const r = this.el.getBoundingClientRect();
    const left = Math.min(window.innerWidth - r.width - 8, x + 14);
    const top = y + 14 + r.height > window.innerHeight ? y - r.height - 10 : y + 14;
    this.el.style.left = Math.max(8, left) + 'px';
    this.el.style.top = top + 'px';
  },
  hide() { if (this.el) this.el.style.display = 'none'; },
};

// Hover anything with data-tip inside `el`; `onHover(target)` lets a chart move its crosshair.
function wireTips(el, onHover) {
  el.onmousemove = (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) { ChartTip.hide(); if (onHover) onHover(null); return; }
    ChartTip.show(t.dataset.tip, e.clientX, e.clientY);
    if (onHover) onHover(t);
  };
  el.onmouseleave = () => { ChartTip.hide(); if (onHover) onHover(null); };
}

const esc = (s) => escapeHtml(String(s));
const attr = (s) => esc(s).replace(/"/g, '&quot;');

// ---------------------------------------------------------------- charts

// Shared frame: y grid, y labels and x labels. Returns the scales.
function frame(W, H, m, y0, y1, yTicks, yFmt) {
  const x = (v, n) => m.l + (n <= 1 ? 0.5 : v / (n - 1)) * (W - m.l - m.r);
  const y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  let svg = '';
  for (const t of yTicks) {
    svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" class="ch-grid"/>`;
    svg += `<text x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end" class="ch-axis">${yFmt(t)}</text>`;
  }
  return { x, y, svg };
}

function chartAccuracy(el, recs, groupKeys) {
  const pts = recs.map((r, i) => ({ i, r, v: r.accuracy })).filter((p) => p.v !== null && p.v !== undefined);
  if (pts.length < 3) { el.innerHTML = '<p class="hint">Needs at least 3 games.</p>'; return; }
  const W = Math.max(280, el.clientWidth), H = 220, m = { l: 34, r: 10, t: 10, b: 24 };
  const lo = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.v)) / 10) * 10);
  const ticks = [];
  for (let t = lo; t <= 100; t += lo <= 40 ? 20 : 10) ticks.push(t);
  const n = recs.length;
  const f = frame(W, H, m, lo, 100, ticks, (t) => t + '%');
  let svg = f.svg;
  // Rolling average of all games (trailing window), as the context line.
  const w = n >= 40 ? 10 : 5;
  const avg = pts.map((p, k) => ({ i: p.i, v: mean(pts.slice(Math.max(0, k - w + 1), k + 1).map((q) => q.v)) }));
  svg += `<path d="${avg.map((p, k) => (k ? 'L' : 'M') + f.x(p.i, n).toFixed(1) + ' ' + f.y(p.v).toFixed(1)).join(' ')}" class="ch-line" stroke="${SERIES_ALL}"/>`;
  // Dots: the group in purple, the rest muted. Purple drawn last so it sits on top.
  const dot = (p, on) => {
    const r = p.r;
    const tip = `<b>${esc(r.meta.result === 'win' ? 'Win' : r.meta.result === 'draw' ? 'Draw' : 'Loss')}</b> vs ${esc(r.meta.opponent)}${r.meta.opponentRating ? ' (' + esc(r.meta.opponentRating) + ')' : ''}<br>` +
      `${esc(shortDate(r))} · ${esc(r.meta.timeClass)} · as ${r.meta.color === 'w' ? 'White' : 'Black'}<br>Accuracy <b>${p.v.toFixed(1)}%</b> · ${r.mistakes.length} mistakes<br><span class="tip-hint">Click to review</span>`;
    return `<circle cx="${f.x(p.i, n).toFixed(1)}" cy="${f.y(p.v).toFixed(1)}" r="4" fill="${on ? SERIES_GROUP : '#5c5852'}" class="ch-dot"/>` +
      `<circle cx="${f.x(p.i, n).toFixed(1)}" cy="${f.y(p.v).toFixed(1)}" r="10" class="ch-hit" data-key="${attr(r.key)}" data-tip="${attr(tip)}"/>`;
  };
  svg += pts.filter((p) => !groupKeys.has(p.r.key)).map((p) => dot(p, false)).join('');
  svg += pts.filter((p) => groupKeys.has(p.r.key)).map((p) => dot(p, true)).join('');
  // x labels: first and last date.
  svg += `<text x="${m.l}" y="${H - 6}" class="ch-axis">${esc(shortDate(recs[0]))}</text>`;
  svg += `<text x="${W - m.r}" y="${H - 6}" text-anchor="end" class="ch-axis">${esc(shortDate(recs[n - 1]))}</text>`;
  svg += `<text x="${(m.l + W - m.r) / 2}" y="${H - 6}" text-anchor="middle" class="ch-axis">oldest → newest</text>`;
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Accuracy for each game, oldest to newest, with a ${w}-game average">${svg}</svg>`;
  wireTips(el);
  el.onclick = (e) => {
    const t = e.target.closest('[data-key]');
    if (!t) return;
    const rec = recs.find((r) => r.key === t.dataset.key);
    if (rec) { ChartTip.hide(); Review.open(rec); }
  };
  return w;
}

// Average winning chances (your side) after each full move, over the games that lasted that long.
function winCurve(recs, maxMove) {
  const out = [];
  for (let mv = 4; mv <= maxMove; mv++) {
    const vals = [];
    for (const r of recs) {
      const p = (r.positions || [])[mv * 2];
      if (!p) continue;
      const sign = r.meta.color === 'w' ? 1 : -1;
      const cp = p.mate !== null && p.mate !== undefined ? (p.mate > 0 ? MATE_CP : -MATE_CP) : p.cp;
      vals.push(winPercent(cp * sign));
    }
    out.push({ mv, n: vals.length, v: mean(vals) });
  }
  return out;
}

function chartWinChance(el, recs, group) {
  const minGames = (list) => Math.max(3, Math.ceil(list.length * 0.25));
  const all = winCurve(recs, 80).filter((p) => p.n >= minGames(recs));
  if (all.length < 5) { el.innerHTML = '<p class="hint">Needs a few more games.</p>'; return; }
  const last = all[all.length - 1].mv;
  const grp = group ? winCurve(group.recs, last).filter((p) => p.n >= minGames(group.recs)) : [];
  const longest = Math.max('All games 100%'.length, group ? (group.short + ' 100%').length : 0);
  const W = Math.max(280, el.clientWidth), H = 230, m = { l: 34, r: Math.round(longest * 6.4 + 10), t: 12, b: 26 };
  const n = last - 4 + 1;
  const f = frame(W, H, m, 0, 100, [0, 25, 50, 75, 100], (t) => t + '%');
  const X = (mv) => f.x(mv - 4, n);
  let svg = f.svg;
  svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${f.y(50)}" y2="${f.y(50)}" class="ch-ref"/>`;
  for (let mv = 10; mv <= last; mv += 10) svg += `<text x="${X(mv)}" y="${H - 8}" text-anchor="middle" class="ch-axis">${mv}</text>`;
  const path = (pts) => pts.map((p, k) => (k ? 'L' : 'M') + X(p.mv).toFixed(1) + ' ' + f.y(p.v).toFixed(1)).join(' ');
  svg += `<path d="${path(all)}" class="ch-line dashed" stroke="${SERIES_ALL}"/>`;
  if (grp.length > 1) svg += `<path d="${path(grp)}" class="ch-line" stroke="${SERIES_GROUP}"/>`;
  // Direct labels at the line ends, nudged apart if they would overlap.
  const ends = [{ p: all[all.length - 1], text: 'All games' }];
  if (grp.length > 1) ends.push({ p: grp[grp.length - 1], text: group.short });
  const ys = ends.map((e) => f.y(e.p.v));
  if (ys.length === 2 && Math.abs(ys[0] - ys[1]) < 14) {
    const mid = (ys[0] + ys[1]) / 2;
    const up = ys[0] <= ys[1] ? 0 : 1;
    ys[up] = mid - 8; ys[1 - up] = mid + 8;
  }
  ends.forEach((e, k) => {
    svg += `<text x="${X(e.p.mv) + 6}" y="${ys[k] + 4}" class="ch-label">${esc(e.text)} ${e.p.v.toFixed(0)}%</text>`;
  });
  // Crosshair and hover columns.
  svg += `<line class="ch-cross" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>`;
  const step = (W - m.l - m.r) / Math.max(1, n - 1);
  for (const p of all) {
    const g = grp.find((q) => q.mv === p.mv);
    const tip = `<b>After move ${p.mv}</b><br>` +
      (g ? `<span class="tip-sw" style="background:${SERIES_GROUP}"></span>${esc(group.short)}: <b>${g.v.toFixed(0)}%</b> <span class="tip-hint">(${g.n} games)</span><br>` : '') +
      `<span class="tip-sw dashed"></span>All games: <b>${p.v.toFixed(0)}%</b> <span class="tip-hint">(${p.n} games)</span>`;
    svg += `<rect x="${(X(p.mv) - step / 2).toFixed(1)}" y="${m.t}" width="${step.toFixed(1)}" height="${H - m.t - m.b}" class="ch-col" data-x="${X(p.mv).toFixed(1)}" data-tip="${attr(tip)}"/>`;
  }
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Average winning chances by move number">${svg}</svg>`;
  const cross = el.querySelector('.ch-cross');
  wireTips(el, (t) => {
    if (!t) { cross.setAttribute('visibility', 'hidden'); return; }
    cross.setAttribute('x1', t.dataset.x); cross.setAttribute('x2', t.dataset.x);
    cross.setAttribute('visibility', 'visible');
  });
}

const MOVE_BUCKETS = [[4, 10], [11, 15], [16, 20], [21, 25], [26, 30], [31, 35], [36, 40], [41, 50], [51, 60], [61, 999]];

function chartMoveNumber(el, recs) {
  const rows = MOVE_BUCKETS.map(([a, b]) => ({ a, b, moves: 0, Blunder: 0, Mistake: 0, Inaccuracy: 0 }));
  const bucketOf = (mv) => rows.find((r) => mv >= r.a && mv <= r.b);
  for (const r of recs) {
    const plies = (r.positions || []).length - 1;
    for (let i = SKIP_PLIES; i < plies; i++) {
      if ((i % 2 === 0) !== (r.meta.color === 'w')) continue;
      const b = bucketOf(Math.floor(i / 2) + 1);
      if (b) b.moves++;
    }
    for (const m of r.mistakes) { const b = bucketOf(m.moveNo); if (b) b[m.severity]++; }
  }
  const shown = rows.filter((r) => r.moves >= 20);
  if (shown.length < 2) { el.innerHTML = '<p class="hint">Needs a few more games.</p>'; return; }
  const rate = (r, s) => (r[s] / r.moves) * 100;
  const total = (r) => rate(r, 'Blunder') + rate(r, 'Mistake') + rate(r, 'Inaccuracy');
  const max = Math.max(...shown.map(total));
  const step = [1, 2, 5, 10, 20].find((s2) => max / s2 <= 4) || 25;
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks = [];
  for (let t = 0; t <= top; t += step) ticks.push(t);
  const W = Math.max(280, el.clientWidth), H = 220, m = { l: 30, r: 8, t: 14, b: 26 };
  const f = frame(W, H, m, 0, top, ticks, (t) => (Number.isInteger(t) ? t : t.toFixed(1)));
  let svg = f.svg;
  const slot = (W - m.l - m.r) / shown.length;
  const bw = Math.min(34, slot * 0.6);
  const worst = shown.reduce((a, b) => (total(b) > total(a) ? b : a));
  shown.forEach((r, k) => {
    const cx = m.l + slot * (k + 0.5);
    let yb = f.y(0);
    const segs = ['Blunder', 'Mistake', 'Inaccuracy'].filter((s) => r[s]);
    segs.forEach((s, j) => {
      const h = f.y(0) - f.y(rate(r, s));
      const gap = j < segs.length - 1 ? 2 : 0;   // surface gap between stacked segments
      const isTop = j === segs.length - 1;
      const y = yb - h;
      const hh = Math.max(0, h - gap);
      svg += isTop && hh > 4
        ? `<path d="M${cx - bw / 2} ${yb - gap} V${y + 3} q0 -3 3 -3 H${cx + bw / 2 - 3} q3 0 3 3 V${yb - gap} Z" class="ch-seg ${s.toLowerCase()}"/>`
        : `<rect x="${cx - bw / 2}" y="${y}" width="${bw}" height="${hh}" class="ch-seg ${s.toLowerCase()}"/>`;
      yb = y;
    });
    const label = r.b >= 999 ? r.a + '+' : r.a + '–' + r.b;
    svg += `<text x="${cx}" y="${H - 8}" text-anchor="middle" class="ch-axis">${slot < 44 ? (r.b >= 999 ? r.a + '+' : r.a) : label}</text>`;
    if (r === worst) svg += `<text x="${cx}" y="${f.y(total(r)) - 5}" text-anchor="middle" class="ch-label">${total(r).toFixed(1)}</text>`;
    const tip = `<b>Moves ${label}</b>: ${total(r).toFixed(1)} per 100 moves<br>` +
      ['Blunder', 'Mistake', 'Inaccuracy'].map((s) => `<span class="tip-sw ${s.toLowerCase()}"></span>${s}s: ${r[s]}`).join('<br>') +
      `<br><span class="tip-hint">${r.moves} of your moves in this range</span>`;
    svg += `<rect x="${cx - slot / 2}" y="${m.t}" width="${slot}" height="${H - m.t - m.b}" class="ch-col" data-tip="${attr(tip)}"/>`;
  });
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Mistakes per 100 moves by move number">${svg}</svg>`;
  wireTips(el);
}

const OPP_BUCKETS = [
  { label: '200+ lower', test: (d) => d <= -200 },
  { label: '50–200 lower', test: (d) => d > -200 && d <= -50 },
  { label: 'Within 50', test: (d) => d > -50 && d < 50 },
  { label: '50–200 higher', test: (d) => d >= 50 && d < 200 },
  { label: '200+ higher', test: (d) => d >= 200 },
];

function chartOpponents(el, recs) {
  const rows = [];
  for (const b of OPP_BUCKETS) {
    const list = recs.filter((r) => {
      const me = myRating(r);
      const opp = Number(r.meta.opponentRating);
      return me && opp && b.test(opp - me);
    });
    if (!list.length) continue;
    const mt = metricsOf(list);
    rows.push({
      label: b.label,
      value: Math.round(mt.score),
      extra: `${list.length} game${list.length === 1 ? '' : 's'} · accuracy ${mt.accuracy !== null ? mt.accuracy.toFixed(0) + '%' : '–'} · ${mt.perGame.toFixed(1)} mistakes/game`,
    });
  }
  if (!rows.length) { el.innerHTML = '<p class="hint">No ratings in these games.</p>'; return; }
  el.innerHTML = rows.map((r) => `
    <div class="bar-row opp-row" title="${attr(r.label + ': ' + r.extra)}">
      <div class="bar-label">${esc(r.label)}</div>
      <div class="bar-track"><div class="bar-fill solid" style="width:${r.value}%"></div><div class="bar-mid"></div></div>
      <div class="bar-value">${r.value}% <small>${esc(r.extra)}</small></div>
    </div>`).join('');
}

// ---------------------------------------------------------------- the panel

const Stats = {
  groupId: 'last20',
  recs: [],

  render(records) {
    const recs = records.slice().sort((a, b) => (a.meta.endTime || 0) - (b.meta.endTime || 0));
    this.recs = recs;
    const panel = $('trends');
    const show = recs.length >= 3;
    panel.classList.toggle('hidden', !show);
    $('trendCharts').classList.toggle('hidden', !show);
    if (!show) return;
    const groups = groupsOf(recs);
    const sel = $('cmpGroup');
    // groupId is what you picked; if that group doesn't exist for these games, show the first one
    // without forgetting your choice.
    const group = groups.find((g) => g.id === this.groupId) || groups[0] || null;
    sel.innerHTML = groups.map((g) => `<option value="${g.id}">${esc(g.label)}</option>`).join('');
    sel.value = group ? group.id : '';
    sel.disabled = !groups.length;
    this.renderTable(recs, group);
    const keys = new Set(group ? group.recs.map((r) => r.key) : []);
    const w = chartAccuracy($('chAcc'), recs, keys);
    $('accLegend').innerHTML = `<span><i class="lg-dot" style="background:${SERIES_GROUP}"></i>${esc(group ? group.short : 'Games')}</span>` +
      (group ? '<span><i class="lg-dot" style="background:#5c5852"></i>Other games</span>' : '') +
      `<span><i class="lg-line" style="background:${SERIES_ALL}"></i>${w || 5}-game average</span>`;
    chartWinChance($('chWin'), recs, group);
    $('winLegend').innerHTML = (group ? `<span><i class="lg-line" style="background:${SERIES_GROUP}"></i>${esc(group.short)}</span>` : '') +
      '<span><i class="lg-line dashed"></i>All games</span>';
    chartMoveNumber($('chMoveNo'), recs);
    chartOpponents($('chOpp'), recs);
  },

  renderTable(recs, group) {
    const all = metricsOf(recs);
    if (!group) {
      $('cmpHeadline').textContent = '';
      $('cmpTable').innerHTML = '';
      $('cmpNote').textContent = 'Analyze more games to compare groups of them.';
      return;
    }
    const g = metricsOf(group.recs);
    const rows = METRICS.filter((mt) => all[mt.k] !== null || g[mt.k] !== null);
    let html = `<thead><tr><th></th><th class="n">All games<small>${recs.length}</small></th><th class="n">${esc(group.short)}<small>${group.recs.length}</small></th><th class="n">Difference</th></tr></thead><tbody>`;
    const changes = [];
    for (const mt of rows) {
      const a = all[mt.k], b = g[mt.k];
      let diffCell = '<td class="n faint">–</td>';
      if (a !== null && b !== null) {
        const d = b - a;
        const v = verdict(mt, d);
        if (v === 'better' || v === 'worse') changes.push({ mt, d, size: Math.abs(d) / mt.same });
        const tag = { better: '<span class="chg-tag">✓<span class="w"> better</span></span>', worse: '<span class="chg-tag">✗<span class="w"> worse</span></span>' }[v] || '';
        diffCell = `<td class="n chg ${v}">${v === 'same' ? '<span class="faint" title="About the same">≈</span>' : esc(mt.d(d))}${tag ? ' ' + tag : ''}</td>`;
      }
      html += `<tr${mt.better ? '' : ' class="ctx"'}><td${mt.title ? ` title="${attr(mt.title)}"` : ''}>${esc(mt.label)}</td>` +
        `<td class="n">${a !== null ? esc(mt.fmt(a)) : '–'}</td><td class="n strong">${b !== null ? esc(mt.fmt(b)) : '–'}</td>${diffCell}</tr>`;
    }
    $('cmpTable').innerHTML = html + '</tbody>';

    // Headline: the two biggest meaningful changes, in words.
    const top = changes.filter((c) => PHRASES[c.mt.k]).sort((x, y) => y.size - x.size).slice(0, 2);
    const better = changes.filter((c) => verdict(c.mt, c.d) === 'better').length;
    const worse = changes.length - better;
    $('cmpHeadline').innerHTML = top.length
      ? `${esc(group.phrase)}, ${top.map((c) => esc(PHRASES[c.mt.k](c.d))).join(' and ')} compared with all your games.` +
        ` <span class="faint">${better} ${better === 1 ? 'measure is' : 'measures are'} better, ${worse} worse.</span>`
      : `${esc(group.phrase)}, your play looks about the same as in all your games.`;
    $('cmpNote').textContent = group.recs.length < 8
      ? `Only ${group.recs.length} games in this group, so small differences can be luck. Treat them as a hint.`
      : '“About the same” means the difference is too small to read much into.';
  },

  wire() {
    $('cmpGroup').addEventListener('change', (e) => { this.groupId = e.target.value; this.render(this.recs); });
    let t = null;
    window.addEventListener('resize', () => {
      clearTimeout(t);
      t = setTimeout(() => { if (this.recs.length && !$('trends').classList.contains('hidden')) this.render(this.recs); }, 150);
    });
  },
};
