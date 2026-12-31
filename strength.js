/* How strong you played: a rating estimate from your moves, using Maia-3.
 *
 * Maia-3 predicts the move a human of a given rating plays. For each of your moves we ask how
 * likely it was at a ladder of ratings (STRENGTH_LEVELS). Multiplying those likelihoods over a
 * game gives, for each rating, how well "a player of that rating" explains the moves you made.
 * The estimate is the average rating weighted by that (a posterior mean with a flat prior), and
 * the spread says how sure it is. It does not look at the result or at Stockfish: a game you lost
 * can still be one you played like a 1900.
 *
 * Counted: your moves from move STRENGTH_FROM_MOVE on, except forced ones (one legal move) and
 * moves in positions that were already decided (Stockfish beyond ±STRENGTH_DECIDED before the
 * move): there almost any move wins or loses, so they say little about strength.
 * The opponent's rating is passed to Maia as context, as in the game.
 *
 * Cost: STRENGTH_LEVELS.length forward passes per move, batched, so a few seconds per game.
 * Only runs on the games you choose. Results are stored with each game (rec.strength).
 */
'use strict';

const STRENGTH_LEVELS = [600, 800, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400, 2600];
const STRENGTH_VERSION = 2;
const STRENGTH_FROM_MOVE = 4;   // moves 1–3 are mostly memorized
const STRENGTH_MIN_MOVES = 8;   // fewer of your moves than this in a phase: no phase estimate
const STRENGTH_DECIDED = 500;   // centipawns

// The moves that count, with what Maia needs for each.
function strengthPlies(rec) {
  const { moves, fens } = positionsOf(rec.pgn);
  const color = rec.meta.color;
  const out = [];
  moves.forEach((mv, k) => {
    const fen = fens[k];
    if (fen.split(' ')[1] !== color) return;
    const moveNo = Math.floor(k / 2) + 1;
    if (moveNo < STRENGTH_FROM_MOVE) return;
    if (new Chess(fen).moves().length <= 1) return;
    const pos = rec.positions && rec.positions[k];
    if (pos && Math.abs(pos.cp) >= STRENGTH_DECIDED) return;
    out.push({ k, moveNo, fen, prior: fens.slice(Math.max(0, k - 8), k), uci: mv.from + mv.to + (mv.promotion || '') });
  });
  return out;
}

// Posterior over STRENGTH_LEVELS from summed log-likelihoods: { elo, sd, n }.
function strengthFromLogs(sums, n) {
  if (!n) return null;
  const top = Math.max(...sums);
  const w = sums.map((s) => Math.exp(s - top));
  const total = w.reduce((a, b) => a + b, 0);
  const mean = STRENGTH_LEVELS.reduce((s, L, j) => s + (w[j] / total) * L, 0);
  const sd = Math.sqrt(STRENGTH_LEVELS.reduce((s, L, j) => s + (w[j] / total) * (L - mean) ** 2, 0));
  return { elo: mean, sd, n };
}

// Estimate from stored data, over the moves that pass `keep(ply)` (all moves by default).
function strengthOf(data, keep) {
  if (!data || data.v !== STRENGTH_VERSION) return null;
  const sums = STRENGTH_LEVELS.map(() => 0);
  let n = 0;
  data.plies.forEach((p, i) => {
    if (keep && !keep(p)) return;
    n++;
    data.lp[i].forEach((v, j) => { sums[j] += v; });
  });
  return strengthFromLogs(sums, n);
}

// The same over several games pooled together (for one phase across games, say).
function strengthPooled(records, keep) {
  const sums = STRENGTH_LEVELS.map(() => 0);
  let n = 0;
  for (const rec of records) {
    const d = rec.strength;
    if (!d || d.v !== STRENGTH_VERSION) continue;
    d.plies.forEach((p, i) => {
      if (keep && !keep(p)) return;
      n++;
      d.lp[i].forEach((v, j) => { sums[j] += v; });
    });
  }
  return strengthFromLogs(sums, n);
}

const strengthPhase = (ph) => (p) => phaseOf(p.moveNo) === ph;

// "~1650" (rounded to 50), "2600+" or "under 600" at the ends of the ladder.
function eloText(est) {
  if (!est) return '–';
  const lo = STRENGTH_LEVELS[0], hi = STRENGTH_LEVELS[STRENGTH_LEVELS.length - 1];
  if (est.elo >= hi - 50) return hi + '+';
  if (est.elo <= lo + 50) return 'under ' + (lo + 100);
  return '~' + Math.round(est.elo / 50) * 50;
}

const Strength = {
  running: false,
  stopRequested: false,

  has(rec) { return !!(rec && rec.strength && rec.strength.v === STRENGTH_VERSION); },

  // Measures one game and stores the result with it. onLevel(done, total) reports progress.
  async measure(rec, onLevel) {
    const model = await Maia.load();
    const r = Maia.ratingsOf(rec);
    const oppo = r[rec.meta.color === 'w' ? 'b' : 'w'];
    const plies = strengthPlies(rec);
    const lp = plies.map(() => []);
    for (let j = 0; j < STRENGTH_LEVELS.length; j++) {
      if (this.stopRequested) return false;
      const inputs = plies.map((p) => {
        const input = { fen: p.fen, selfElo: STRENGTH_LEVELS[j], oppoElo: oppo };
        if (p.prior.length) input.priorFens = p.prior;
        return input;
      });
      const res = inputs.length ? await Maia.exclusive(() => model.predictBatch(inputs, { topK: 0, onError: 'collect' })) : [];
      res.forEach((out, i) => {
        const p = out instanceof Error ? null : Maia.prob({ moves: out.moves }, plies[i].uci);
        lp[i][j] = Math.round(Math.log(Math.max(p || 0, 1e-4)) * 1000) / 1000;
      });
      onLevel && onLevel(j + 1, STRENGTH_LEVELS.length);
      await sleep(0);
    }
    rec.strength = {
      v: STRENGTH_VERSION,
      oppo,
      plies: plies.map((p) => ({ k: p.k, moveNo: p.moveNo })),
      lp,
      at: Date.now(),
    };
    await Store.put(rec);
    return true;
  },
};

const STRENGTH_GAME_MIN = 10;   // fewer counted moves than this: no estimate for the game

// Your own rating in the game, from the PGN.
function ratingIn(rec) {
  return Number(pgnHeader(rec.pgn || '', rec.meta.color === 'w' ? 'WhiteElo' : 'BlackElo')) || null;
}

// Game estimate, or null when too few moves counted.
function gameStrength(rec) {
  const e = Strength.has(rec) ? strengthOf(rec.strength) : null;
  return e && e.n >= STRENGTH_GAME_MIN ? e : null;
}

// "Opening ~1800 · Middlegame ~1650 · Endgame –", from a function that gives a phase estimate.
function phaseLine(estFor) {
  return PHASES.map((ph) => {
    const e = estFor(ph);
    const ok = e && e.n >= STRENGTH_MIN_MOVES;
    return `<span class="st-ph"><span>${ph}</span> <b>${ok ? esc(eloText(e)) : '–'}</b>${ok ? '' : ' <small class="faint">too few moves</small>'}</span>`;
  }).join('');
}

Object.assign(Strength, {
  records: [],

  // ---------------------------------------------------------------- game review

  renderReview(rec) {
    const el = $('rvStrength');
    if (!el || !rec) return;
    if (!Strength.has(rec)) {
      el.innerHTML = `<button class="btn small" id="rvStrengthBtn" title="Maia compares your moves with how players of each rating move. Takes a few seconds; downloads Maia (about 23 MB) the first time.">How strong did I play? (Maia)</button>`;
      $('rvStrengthBtn').onclick = () => this.measureOne(rec);
      return;
    }
    const e = strengthOf(rec.strength);
    if (!e || e.n < STRENGTH_GAME_MIN) {
      el.innerHTML = `<p class="hint">Played like (Maia): too few moves to tell (${e ? e.n : 0} counted; decided positions and forced moves are left out).</p>`;
      return;
    }
    const mine = ratingIn(rec);
    el.innerHTML = `<div class="st-head"><span class="acc-label">You played like (Maia)</span> <b class="st-big">${esc(eloText(e))}</b>
        <span class="faint">±${Math.round(e.sd / 50) * 50 || 50} · ${e.n} moves${mine ? ' · rated ' + mine : ''}</span></div>
      <div class="st-phases">${phaseLine((ph) => strengthOf(rec.strength, strengthPhase(ph)))}</div>`;
  },

  async measureOne(rec) {
    const el = $('rvStrength');
    if (this.running) { el.innerHTML = '<p class="hint">Already estimating other games; this one will show when you reopen it.</p>'; return; }
    this.running = true;
    this.stopRequested = false;
    el.innerHTML = '<p class="hint">Loading Maia…</p>';
    try {
      await this.measure(rec, (d, t) => { if ($('rvStrength')) $('rvStrength').innerHTML = `<p class="hint">Comparing your moves with players of each rating… ${Math.round((d / t) * 100)}%</p>`; });
    } catch (e) {
      el.innerHTML = `<p class="error">Maia could not run: ${escapeHtml(e.message || String(e))}</p>`;
      this.running = false;
      return;
    }
    this.running = false;
    if (Review.rec === rec) this.renderReview(rec);
    const inView = this.records.find((r) => r.key === rec.key);
    if (inView) { inView.strength = rec.strength; this.render(this.records); }
  },

  // ---------------------------------------------------------------- dashboard

  render(records) {
    this.records = records.slice().sort((a, b) => (a.meta.endTime || 0) - (b.meta.endTime || 0));
    const panel = $('strengthPanel');
    panel.classList.toggle('hidden', !records.length);
    if (!records.length) return;
    const recs = this.records;
    const done = recs.filter((r) => this.has(r));
    const todo = recs.length - done.length;
    const sel = $('stCount');
    const counts = [10, 25, 50].filter((n) => n < todo);
    const cur = sel.value;
    sel.innerHTML = counts.map((n) => `<option value="${n}">${n} more games</option>`).join('') +
      (todo ? `<option value="all">${counts.length ? 'all ' : ''}${todo} ${todo === 1 ? 'game' : 'games'} left</option>` : '');
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
    sel.classList.toggle('hidden', !todo || this.running);
    $('stRun').classList.toggle('hidden', !todo || this.running);
    $('stRun').textContent = done.length ? 'Estimate' : 'Estimate my strength';
    $('stStop').classList.toggle('hidden', !this.running);
    if (!this.running) $('stStatus').textContent = todo
      ? `${done.length} of ${recs.length} games estimated. About ${formatDuration(todo * 6)} for the rest${Maia.model ? '' : '; Maia (about 23 MB) downloads the first time'}.`
      : `All ${recs.length} games estimated.`;

    const body = $('stBody');
    if (!done.length) {
      body.innerHTML = `<p class="hint">Maia-3 predicts the moves players of each rating make. Comparing them with yours gives the rating your play looked like, whatever the result, and how that differs between the opening, middlegame and endgame. It runs in your browser, a few seconds a game.</p>`;
      return;
    }
    const all = strengthPooled(done);
    const ratings = done.map(ratingIn).filter(Boolean);
    const avgRating = ratings.length ? Math.round(ratings.reduce((s, x) => s + x, 0) / ratings.length) : null;
    const phases = PHASES.map((ph) => ({ ph, e: strengthPooled(done, strengthPhase(ph)) })).filter((x) => x.e && x.e.n >= STRENGTH_MIN_MOVES * 2);
    let phaseNote = '';
    if (phases.length >= 2) {
      const lo = phases.reduce((a, b) => (b.e.elo < a.e.elo ? b : a));
      const hi = phases.reduce((a, b) => (b.e.elo > a.e.elo ? b : a));
      if (hi.e.elo - lo.e.elo >= 150) phaseNote = ` Your ${hi.ph.toLowerCase()} looks strongest and your ${lo.ph.toLowerCase()} weakest, about ${Math.round((hi.e.elo - lo.e.elo) / 50) * 50} points apart.`;
      else phaseNote = ' Your play looks about as strong in every phase.';
    }
    body.innerHTML = `
      <p class="st-headline">Over ${done.length} ${done.length === 1 ? 'game' : 'games'} your moves looked like those of a <b>${esc(eloText(all))}</b> player` +
        (avgRating ? ` <span class="faint">(on Maia's scale; your Chess.com rating in these games was about ${avgRating})</span>` : '') + `.${phaseNote}</p>
      <div class="st-phases big">${phaseLine((ph) => strengthPooled(done, strengthPhase(ph)))}</div>
      <h4 class="ch-title">Game by game</h4>
      <div class="ch-legend"><span><i class="lg-dot" style="background:${SERIES_GROUP}"></i>Played like (Maia)</span><span><i class="lg-line" style="background:${SERIES_ALL}"></i>Your rating</span></div>
      <div id="chStrength" class="svg-chart"></div>
      <p class="hint">One game says little: a single estimate is often 200–300 points either way. Trust the trend and the gaps between phases more than any one number. Decided positions (beyond ±5) and forced moves are not counted. Maia learned from Lichess games, and Lichess ratings usually run a few hundred points above Chess.com's for the same strength, more so in daily games. So compare your games and phases with each other rather than with your Chess.com rating.</p>`;
    this.chart($('chStrength'), done);
  },

  chart(el, recs) {
    const pts = recs.map((r) => ({ r, e: gameStrength(r), rating: ratingIn(r) })).filter((p) => p.e);
    if (pts.length < 2) { el.innerHTML = '<p class="hint">The chart shows once 2 or more games have an estimate.</p>'; return; }
    const W = Math.max(280, el.clientWidth), H = 220, m = { l: 40, r: 10, t: 10, b: 24 };
    const vals = pts.flatMap((p) => [p.e.elo, p.rating].filter(Boolean));
    const y0 = Math.max(STRENGTH_LEVELS[0], Math.floor((Math.min(...vals) - 100) / 200) * 200);
    const y1 = Math.min(STRENGTH_LEVELS[STRENGTH_LEVELS.length - 1], Math.ceil((Math.max(...vals) + 100) / 200) * 200);
    const ticks = [];
    for (let t = y0; t <= y1; t += y1 - y0 > 1200 ? 400 : 200) ticks.push(t);
    const n = pts.length;
    const f = frame(W, H, m, y0, y1, ticks, (t) => String(t));
    let svg = f.svg;
    const rated = pts.map((p, i) => ({ i, v: p.rating })).filter((p) => p.v);
    if (rated.length >= 2) svg += `<path d="${rated.map((p, k) => (k ? 'L' : 'M') + f.x(p.i, n).toFixed(1) + ' ' + f.y(p.v).toFixed(1)).join(' ')}" class="ch-line" stroke="${SERIES_ALL}"/>`;
    pts.forEach((p, i) => {
      const r = p.r;
      const cx = f.x(i, n).toFixed(1), cy = f.y(Math.max(y0, Math.min(y1, p.e.elo))).toFixed(1);
      const tip = `<b>${esc(r.meta.result === 'win' ? 'Win' : r.meta.result === 'draw' ? 'Draw' : 'Loss')}</b> vs ${esc(r.meta.opponent)}${r.meta.opponentRating ? ' (' + esc(r.meta.opponentRating) + ')' : ''}<br>` +
        `${esc(shortDate(r))} · ${esc(r.meta.timeClass)}<br>Played like <b>${esc(eloText(p.e))}</b> ±${Math.round(p.e.sd / 50) * 50} (${p.e.n} moves)` +
        (p.rating ? `<br>Your rating ${p.rating}` : '') + '<br><span class="tip-hint">Click to review</span>';
      svg += `<circle cx="${cx}" cy="${cy}" r="4" fill="${SERIES_GROUP}" class="ch-dot"/>` +
        `<circle cx="${cx}" cy="${cy}" r="10" class="ch-hit" data-key="${attr(r.key)}" data-tip="${attr(tip)}"/>`;
    });
    svg += `<text x="${m.l}" y="${H - 6}" class="ch-axis">${esc(shortDate(pts[0].r))}</text>`;
    svg += `<text x="${W - m.r}" y="${H - 6}" text-anchor="end" class="ch-axis">${esc(shortDate(pts[n - 1].r))}</text>`;
    svg += `<text x="${(m.l + W - m.r) / 2}" y="${H - 6}" text-anchor="middle" class="ch-axis">oldest → newest</text>`;
    el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Estimated playing strength for each game, with your rating">${svg}</svg>`;
    wireTips(el);
    el.onclick = (e) => {
      const t = e.target.closest('[data-key]');
      const rec = t && recs.find((r) => r.key === t.dataset.key);
      if (rec) { ChartTip.hide(); Review.open(rec); }
    };
  },

  // Estimates the chosen number of games not done yet, newest first.
  async runMany() {
    if (this.running) return;
    if (state.run) { showError('Wait for the analysis to finish (or stop it) first.'); return; }
    const v = $('stCount').value;
    const todo = this.records.filter((r) => !this.has(r)).reverse();
    const list = v === 'all' ? todo : todo.slice(0, Number(v) || 10);
    if (!list.length) return;
    this.running = true;
    this.stopRequested = false;
    this.render(this.records);
    const t0 = Date.now();
    let done = 0;
    try {
      for (const rec of list) {
        if (this.stopRequested) break;
        const left = done ? Math.round(((Date.now() - t0) / done) * (list.length - done) / 1000) : null;
        await this.measure(rec, (d, t) => {
          $('stStatus').textContent = (Maia.model ? '' : 'Loading Maia… ') + `Game ${done + 1} of ${list.length}: ${Math.round((d / t) * 100)}%` + (left !== null ? ` · about ${formatDuration(left)} left` : '');
        });
        if (this.has(rec)) done++;
        if (done % 3 === 0 || done === list.length) this.render(this.records);
      }
    } catch (e) {
      $('stStatus').textContent = 'Maia could not run: ' + (e.message || e);
      this.running = false;
      this.render(this.records);
      $('stStatus').textContent = 'Maia could not run: ' + (e.message || e);
      return;
    }
    this.running = false;
    this.render(this.records);
  },

  wire() {
    $('stRun').addEventListener('click', () => this.runMany());
    $('stStop').addEventListener('click', () => { this.stopRequested = true; $('stStatus').textContent = 'Stopping after this step…'; });
    let t = null;
    window.addEventListener('resize', () => {
      clearTimeout(t);
      t = setTimeout(() => { if (this.records.length && !$('strengthPanel').classList.contains('hidden') && !this.running) this.render(this.records); }, 150);
    });
  },
});
