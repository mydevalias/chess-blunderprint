/* Game review: step through a stored game move by move.
 *
 * - every move gets a class (brilliant, great, best, ... blunder, miss)
 * - eval bar, eval graph, accuracy per side and per phase, a rough game rating
 * - player bars with rating, clock at that moment, captured pieces and material
 * - the engine's better move and its follow-up line, clickable
 * - you can play moves on the board to explore; Stockfish evaluates them live
 * - "Retry" on a mistake: find a better move yourself, checked by the engine
 *
 * Uses helpers from app.js (renderBoard, winPercent, moveAccuracy, positionsOf, engine, ...)
 * and insights.js (enrichRecord, materialDiff, materialAfterLine, parseClocks, PATTERNS).
 */
'use strict';

const CLASSES = {
  brilliant:  { label: 'Brilliant',  icon: '!!', cls: 'c-brilliant', verdict: 'brilliant' },
  great:      { label: 'Great',      icon: '!',  cls: 'c-great',     verdict: 'a great move' },
  best:       { label: 'Best',       icon: '★',  cls: 'c-best',      verdict: 'the best move' },
  excellent:  { label: 'Excellent',  icon: '+',  cls: 'c-excellent', verdict: 'an excellent move' },
  good:       { label: 'Good',       icon: '✓',  cls: 'c-good',      verdict: 'a good move' },
  book:       { label: 'Book',       icon: '≡',  cls: 'c-book',      verdict: 'a book move' },
  inaccuracy: { label: 'Inaccuracy', icon: '?!', cls: 'c-inaccuracy', verdict: 'an inaccuracy' },
  mistake:    { label: 'Mistake',    icon: '?',  cls: 'c-mistake',   verdict: 'a mistake' },
  miss:       { label: 'Miss',       icon: '✕',  cls: 'c-miss',      verdict: 'a missed chance' },
  blunder:    { label: 'Blunder',    icon: '??', cls: 'c-blunder',   verdict: 'a blunder' },
};
const CLASS_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];
const BAD_CLASSES = ['inaccuracy', 'mistake', 'miss', 'blunder'];
const PIECE_WORDS = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const START_COUNTS = { p: 8, n: 2, b: 2, r: 2, q: 1 };

// Very rough: what rating usually plays a game at this accuracy. Labelled as a guess in the UI.
const RATING_CURVE = [[40, 400], [50, 600], [60, 900], [70, 1250], [80, 1650], [85, 1900], [90, 2200], [95, 2600], [98, 2900]];
function ratingFromAccuracy(acc) {
  if (acc === null) return null;
  if (acc <= RATING_CURVE[0][0]) return RATING_CURVE[0][1];
  for (let i = 1; i < RATING_CURVE.length; i++) {
    const [a1, r1] = RATING_CURVE[i - 1];
    const [a2, r2] = RATING_CURVE[i];
    if (acc <= a2) return Math.round((r1 + ((acc - a1) / (a2 - a1)) * (r2 - r1)) / 50) * 50;
  }
  return RATING_CURVE[RATING_CURVE.length - 1][1];
}

// Class for a move from how much win chance it cost, with no other context.
function plainClass(drop) {
  if (drop > 25) return 'blunder';
  if (drop >= 15) return 'mistake';
  if (drop >= 10) return 'inaccuracy';
  if (drop >= 5) return 'good';
  if (drop >= 2) return 'excellent';
  return 'best';
}

function formatClock(sec) {
  if (sec === null || sec === undefined) return '';
  if (sec >= 3600) return Math.floor(sec / 3600) + ':' + String(Math.floor((sec % 3600) / 60)).padStart(2, '0') + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
  if (sec < 20) return Math.floor(sec / 60) + ':' + (sec % 60).toFixed(1).padStart(4, '0');
  return Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
}

// Short description of what a move does: "takes the knight", "gives check", ...
function describeMove(mv) {
  const parts = [];
  if (mv.flags && (mv.flags.includes('k') || mv.flags.includes('q'))) parts.push('castles');
  else if (mv.captured) parts.push('takes the ' + PIECE_WORDS[mv.captured]);
  if (mv.promotion) parts.push('promotes to a ' + PIECE_WORDS[mv.promotion]);
  if (mv.san.includes('#')) parts.push('is checkmate');
  else if (mv.san.includes('+')) parts.push('gives check');
  return parts.join(' and ');
}

const Review = {
  rec: null,
  moves: [],
  fens: [],
  plies: [],        // per move: { san, from, to, mover, cls, drop, bestSan, bestUci, ... }
  idx: 0,           // position shown: 0 = start, n = after n moves
  flipped: false,
  showEngine: true,
  variation: null,  // { kind: 'engine'|'user', basePly, fens, moves, at, note }
  retry: null,      // { k, tries, fb, waitFen }
  selected: null,
  live: new Map(),  // fen -> white-POV score from a live engine search
  pending: new Set(),

  open(rec, idx) {
    if (!rec.positions) {
      alert('This game was stored by an older version. Clear the cache or analyze it again to review it.');
      return;
    }
    this.rec = rec;
    const { moves, fens } = positionsOf(rec.pgn);
    this.moves = moves;
    this.fens = fens;
    this.plies = [];
    moves.forEach((mv, k) => this.plies.push(this.classify(mv, k)));
    this.smart = new Map(enrichRecord(rec).mistakes.map((m) => [m.ply, m]));
    this.clocks = parseClocks(rec.pgn);
    this.idx = Math.max(0, Math.min(fens.length - 1, idx || 0));
    this.flipped = false;
    this.variation = null;
    this.retry = null;
    this.selected = null;
    this.live = new Map();
    this.renderStatic();
    this.render();
    GameChat.attach(rec);
    $('review').classList.remove('hidden');
    document.body.classList.add('no-scroll');
  },

  close() {
    $('review').classList.add('hidden');
    document.body.classList.remove('no-scroll');
    this.rec = null;
  },

  // Score for the side `side`, from a stored white-POV position.
  povCp(pos, side) { return side === 'w' ? pos.cp : -pos.cp; },
  povMate(pos, side) { return pos.mate === null || pos.mate === undefined ? null : side === 'w' ? pos.mate : -pos.mate; },
  names() {
    const m = this.rec.meta;
    return { w: m.color === 'w' ? m.player : m.opponent, b: m.color === 'w' ? m.opponent : m.player };
  },

  classify(mv, k) {
    const mover = this.fens[k].split(' ')[1];
    const before = this.rec.positions[k];
    const after = this.rec.positions[k + 1];
    const base = { san: mv.san, from: mv.from, to: mv.to, mover, moveNo: Math.floor(k / 2) + 1, mv };
    if (k < SKIP_PLIES || !before || !after) return { ...base, cls: 'book', drop: 0 };

    const winBefore = winPercent(this.povCp(before, mover));
    const winAfter = winPercent(this.povCp(after, mover));
    const playedBest = before.best && before.best.slice(0, 4) === mv.from + mv.to;
    const drop = playedBest ? 0 : Math.max(0, winBefore - winAfter);
    const hadMate = (this.povMate(before, mover) || 0) > 0;
    const keptMate = (this.povMate(after, mover) || 0) > 0;
    const prev = this.plies[k - 1];
    const oppErred = prev && BAD_CLASSES.includes(prev.cls) && prev.drop >= 15;

    let cls = plainClass(drop);
    let note = '';
    if (hadMate && !keptMate && drop >= 10) { cls = 'miss'; note = 'mate'; }
    else if (oppErred && drop >= 10 && !(drop > 25 && winAfter < 40)) { cls = 'miss'; note = 'punish'; }
    else if (cls === 'best') {
      // A sacrifice the engine agrees with: material is down after the expected replies,
      // yet the position is still good.
      const sacrificed = this.sacrificeSize(k, mover, after.pv);
      if (sacrificed >= 2 && winAfter >= 50 && winBefore <= 90 && !mv.promotion) { cls = 'brilliant'; note = sacrificed; }
      else if (oppErred && winAfter >= 55 && winBefore <= 95) { cls = 'great'; note = 'punish'; }
    }

    return {
      ...base, cls, drop, winBefore, winAfter, note,
      bestUci: before.best,
      bestSan: before.best ? uciToSan(this.fens[k], before.best) : '',
      bestPv: before.pv || [],
    };
  },

  // Material given up by move k, if it stays given up: measured right after the opponent's
  // best reply and again two plies later. 0 when it is just a trade or nothing is lost.
  sacrificeSize(k, mover, pv) {
    const start = materialDiff(this.fens[k], mover);
    const line = playLine(this.fens[k + 1], pv, 3);
    if (line.fens.length < 2) return 0;
    const reply = line.moves[0];
    if (!reply || !reply.captured) return 0;          // the opponent's best reply must take something
    let lost = start - materialDiff(line.fens[1], mover);
    if (line.fens[3]) lost = Math.min(lost, start - materialDiff(line.fens[3], mover));
    return lost >= 2 ? lost : 0;
  },

  sideStats(side) {
    const list = this.plies.filter((p) => p.mover === side);
    const counts = {};
    CLASS_ORDER.forEach((c) => { counts[c] = 0; });
    list.forEach((p) => { counts[p.cls]++; });
    const accOf = (arr) => (arr.length ? arr.reduce((s, p) => s + moveAccuracy(p.drop), 0) / arr.length : null);
    const scored = list.filter((p) => p.cls !== 'book');
    const phases = {};
    PHASES.forEach((ph) => { phases[ph] = accOf(scored.filter((p) => phaseOf(p.moveNo) === ph)); });
    return { counts, acc: accOf(scored), phases };
  },

  // Header, summary and graph: these only change when a new game is opened.
  renderStatic() {
    const m = this.rec.meta;
    const n = this.names();
    const resultText = m.result === 'draw' ? '½–½' : (m.result === 'win') === (m.color === 'w') ? '1–0' : '0–1';
    $('rvTitle').innerHTML = `${escapeHtml(n.w)} <span class="vs">vs</span> ${escapeHtml(n.b)} <span class="rv-result">${resultText}</span>`;
    $('rvSub').innerHTML = [
      m.eco ? escapeHtml(m.eco + ' ' + m.opening) : escapeHtml(m.opening),
      escapeHtml(m.timeClass),
      m.endTime ? new Date(m.endTime * 1000).toLocaleDateString() : '',
      'depth ' + this.rec.depth,
      /^https?:/.test(m.url) ? `<a href="${escapeHtml(m.url)}" target="_blank" rel="noopener">Open on Chess.com ↗</a>` : '',
    ].filter(Boolean).join(' · ');

    const w = this.sideStats('w');
    const b = this.sideStats('b');
    const fmt = (a) => (a === null ? '–' : a.toFixed(1));
    const est = (a) => { const r = ratingFromAccuracy(a); return r === null ? '–' : '~' + r; };
    const phaseIcon = (a) => {
      if (a === null) return '<span class="ph-none">–</span>';
      const c = a >= 90 ? 'best' : a >= 80 ? 'good' : a >= 65 ? 'inaccuracy' : 'mistake';
      return `<span class="cicon ${CLASSES[c].cls}" title="${a.toFixed(0)}% accuracy">${CLASSES[c].icon}</span> <small>${a.toFixed(0)}</small>`;
    };
    $('rvStats').innerHTML = `
      <div class="acc-row">
        <div class="acc-box white"><span>${escapeHtml(n.w)}</span><b>${fmt(w.acc)}</b></div>
        <div class="acc-label">Accuracy</div>
        <div class="acc-box black"><span>${escapeHtml(n.b)}</span><b>${fmt(b.acc)}</b></div>
      </div>
      <div class="sum-row" title="A rough guess of the rating that usually plays at this accuracy. One game says very little.">
        <b>${est(w.acc)}</b><span class="acc-label">Game rating (rough guess)</span><b>${est(b.acc)}</b>
      </div>
      <div id="rvStrength" class="rv-strength"></div>
      <table class="class-table">${CLASS_ORDER.map((c) => `
        <tr><td class="n">${w.counts[c]}</td><td><span class="cicon ${CLASSES[c].cls}">${CLASSES[c].icon}</span> ${CLASSES[c].label}</td><td class="n">${b.counts[c]}</td></tr>`).join('')}
      </table>
      <table class="class-table phase-table">${PHASES.map((ph) => `
        <tr><td class="n">${phaseIcon(w.phases[ph])}</td><td>${ph}</td><td class="n">${phaseIcon(b.phases[ph])}</td></tr>`).join('')}
      </table>`;

    Strength.renderReview(this.rec);
    this.renderGraph();
    this.renderMoveList();
  },

  renderGraph() {
    const pos = this.rec.positions;
    const n = this.fens.length;
    const W = 600, H = 90;
    const x = (i) => (n <= 1 ? 0 : (i / (n - 1)) * W);
    const pts = [];
    let last = 50;
    for (let i = 0; i < n; i++) {
      if (pos[i]) last = winPercent(pos[i].cp);
      else if (i < SKIP_PLIES) last = 50;
      pts.push([x(i), H - (last / 100) * H]);
    }
    const area = `M0,${H} ` + pts.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join(' ') + ` L${W},${H} Z`;
    const dots = this.plies.map((p, k) => {
      if (!BAD_CLASSES.includes(p.cls) && p.cls !== 'brilliant' && p.cls !== 'great') return '';
      const [px, py] = pts[k + 1];
      return `<circle cx="${px}" cy="${py}" r="3.5" class="dot ${CLASSES[p.cls].cls}"><title>${p.moveNo}${p.mover === 'w' ? '.' : '…'} ${escapeHtml(p.san)} (${CLASSES[p.cls].label})</title></circle>`;
    }).join('');
    $('rvGraph').innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <rect width="${W}" height="${H}" class="g-bg"/>
        <path d="${area}" class="g-white"/>
        <line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" class="g-mid"/>
        <line id="rvCursor" x1="0" y1="0" x2="0" y2="${H}" class="g-cursor"/>
        ${dots}
      </svg>`;
    this.graphX = x;
  },

  renderMoveList() {
    let html = '';
    const startsBlack = this.fens[0].split(' ')[1] === 'b';
    const cell = (j) => {
      const p = this.plies[j];
      if (!p) return '<span class="mv empty"></span>';
      const c = CLASSES[p.cls];
      return `<button class="mv" data-ply="${j + 1}"><span class="cicon ${c.cls}" title="${c.label}">${c.icon}</span>${escapeHtml(p.san)}</button>`;
    };
    if (startsBlack) {
      html += `<div class="mv-row"><span class="mv-no">${this.plies[0] ? this.plies[0].moveNo : 1}.</span><span class="mv empty">…</span>${cell(0)}</div>`;
      for (let k = 1; k < this.plies.length; k += 2) html += `<div class="mv-row"><span class="mv-no">${this.plies[k].moveNo + 1}.</span>${cell(k)}${cell(k + 1)}</div>`;
    } else {
      for (let k = 0; k < this.plies.length; k += 2) html += `<div class="mv-row"><span class="mv-no">${Math.floor(k / 2) + 1}.</span>${cell(k)}${cell(k + 1)}</div>`;
    }
    $('rvMoves').innerHTML = html;
  },

  // ----------------------------------------------------------------- what is on the board

  orientation() {
    return this.flipped ? (this.rec.meta.color === 'w' ? 'b' : 'w') : this.rec.meta.color;
  },

  currentFen() {
    if (this.variation) return this.variation.fens[this.variation.at];
    return this.fens[this.idx];
  },

  // Plies played to reach the shown position (for clocks).
  currentPly() {
    return this.variation ? this.variation.basePly + this.variation.at : this.idx;
  },

  // White-POV score of a position: stored for game positions, live for anything else.
  evalOf(fen) {
    const i = this.fens.indexOf(fen);
    if (i >= 0 && this.rec.positions[i]) return this.rec.positions[i];
    return this.live.get(fen) || null;
  },

  async evaluateLive(fen) {
    if (this.evalOf(fen) || this.pending.has(fen) || this.live.has(fen)) return;
    this.pending.add(fen);
    try {
      await engine.init();
      const r = await scorePosition(fen, Math.min(readDepth(), 14), 'w');
      this.live.set(fen, { cp: r.cp, mate: r.mate, best: r.bestMove, pv: r.pv });
    } catch (e) {
      this.live.set(fen, null);
    } finally {
      this.pending.delete(fen);
    }
    if (!this.rec) return;
    if (this.retry && this.retry.waitFen === fen) this.finishRetry(fen);
    else if (this.currentFen() === fen) this.render();
  },

  render() {
    const k = this.idx - 1;            // move that led to this position
    const ply = k >= 0 ? this.plies[k] : null;
    const orient = this.orientation();
    const fen = this.retry ? this.fens[this.retry.k] : this.currentFen();
    const evalPos = this.evalOf(fen);
    if (!evalPos && (this.variation || this.idx >= SKIP_PLIES)) this.evaluateLive(fen);

    let arrows = [], highlights = [];
    if (this.retry) {
      // No hints on the board while retrying.
    } else if (this.variation) {
      const v = this.variation;
      if (v.at > 0) {
        const mv = v.moves[v.at - 1];
        highlights = [{ sq: mv.from, color: 'green' }, { sq: mv.to, color: 'green' }];
      }
      if (this.showEngine && evalPos && evalPos.best) arrows.push({ uci: evalPos.best, color: 'blue' });
    } else {
      if (ply) {
        const hl = BAD_CLASSES.includes(ply.cls) ? 'red' : ply.cls === 'brilliant' || ply.cls === 'great' ? 'blue-hl' : 'green';
        highlights = [{ sq: ply.from, color: hl }, { sq: ply.to, color: hl }];
        if (ply.bestUci && !['best', 'book', 'brilliant', 'great'].includes(ply.cls)) arrows.push({ uci: ply.bestUci, color: 'green' });
      }
      if (this.showEngine && evalPos && evalPos.best) arrows.push({ uci: evalPos.best, color: 'blue' });
    }
    if (this.selected) {
      highlights.push({ sq: this.selected, color: 'sel' });
      new Chess(fen).moves({ square: this.selected, verbose: true }).forEach((mv) => highlights.push({ sq: mv.to, color: 'dot' }));
    }
    renderBoard(fen, arrows, highlights, orient, $('rvBoard'));
    this.renderPlayers(fen, orient);

    // eval bar (white's share at the bottom when White is at the bottom)
    if (evalPos) {
      const whiteWin = winPercent(evalPos.cp);
      $('rvBarFill').style.height = whiteWin + '%';
      const txt = evalPos.mate !== null && evalPos.mate !== undefined ? 'M' + Math.abs(evalPos.mate) : Math.abs(evalPos.cp) >= MATE_CP ? '#' : (Math.abs(evalPos.cp) / 100).toFixed(1);
      $('rvBarText').textContent = txt;
      $('rvBarText').className = 'bar-text ' + (evalPos.cp >= 0 ? 'for-white' : 'for-black');
    } else if (!this.variation && this.idx < SKIP_PLIES) {
      $('rvBarFill').style.height = '50%';
      $('rvBarText').textContent = '';
    }
    $('rvBar').classList.toggle('flipped', orient === 'b');

    const cur = document.getElementById('rvCursor');
    if (cur) { const cx = this.graphX(this.idx); cur.setAttribute('x1', cx); cur.setAttribute('x2', cx); }

    document.querySelectorAll('#rvMoves .mv').forEach((b) => b.classList.toggle('current', !this.variation && Number(b.dataset.ply) === this.idx));
    const curBtn = document.querySelector('#rvMoves .mv.current');
    if (curBtn) curBtn.scrollIntoView({ block: 'nearest' });

    if (this.retry) this.renderRetry();
    else if (this.variation) this.renderVariation(evalPos);
    else this.renderExplain(ply);
    $('rvEngineBtn').classList.toggle('active', this.showEngine);
  },

  // Name, rating, clock, captured pieces and material lead for both players.
  renderPlayers(fen, orient) {
    const n = this.names();
    const pgn = this.rec.pgn;
    const rating = { w: pgnHeader(pgn, 'WhiteElo'), b: pgnHeader(pgn, 'BlackElo') };
    const left = { w: { ...START_COUNTS }, b: { ...START_COUNTS } };
    Object.values(boardFromFen(fen)).forEach((p) => { if (p.type !== 'k') left[p.color][p.type]--; });
    const captured = (byColor) => {
      const victim = byColor === 'w' ? 'b' : 'w';
      return ['q', 'r', 'b', 'n', 'p'].map((t) => GLYPHS[t].repeat(Math.max(0, left[victim][t]))).join('');
    };
    const lead = materialDiff(fen, 'w');
    const stm = fen.split(' ')[1];
    const ply = this.retry ? this.retry.k : this.currentPly();
    const tc = parseTimeControl(this.rec.meta.timeControl);
    const startSide = this.fens[0].split(' ')[1];
    const clockOf = (side) => {
      if (this.variation || !this.clocks.length || !tc) return null;  // no clocks for daily games
      for (let j = Math.min(ply, this.clocks.length) - 1; j >= 0; j--) {
        const mover = (j % 2 === 0) === (startSide === 'w') ? 'w' : 'b';
        if (mover === side) return this.clocks[j];
      }
      return tc ? tc.base : null;
    };
    const bar = (side) => {
      const clock = clockOf(side);
      const adv = side === 'w' ? lead : -lead;
      return `<span class="pb-dot pb-${side}"></span>
        <span class="pb-name">${escapeHtml(n[side])}</span>
        ${rating[side] ? `<span class="pb-rating">${escapeHtml(rating[side])}</span>` : ''}
        <span class="pb-capt">${captured(side)}</span>
        ${adv > 0 ? `<span class="pb-adv">+${adv}</span>` : ''}
        ${clock !== null ? `<span class="pb-clock ${stm === side ? 'running' : ''}">${formatClock(clock)}</span>` : ''}`;
    };
    const top = orient === 'w' ? 'b' : 'w';
    $('rvTopPlayer').innerHTML = bar(top);
    $('rvBottomPlayer').innerHTML = bar(top === 'w' ? 'b' : 'w');
  },

  // ----------------------------------------------------------------- side panel text

  renderExplain(ply) {
    const el = $('rvExplain');
    if (!ply) {
      el.innerHTML = `<div class="ex-head">Starting position</div>
        <p class="hint">Step through with ← → or the buttons, or click the graph to jump. You can also move the pieces yourself to try ideas; Stockfish checks them live.</p>`;
      return;
    }
    const c = CLASSES[ply.cls];
    const name = ply.moveNo + (ply.mover === 'w' ? '. ' : '… ') + ply.san;
    const after = this.rec.positions[this.idx];
    const evalTxt = after ? formatScore({ cp: after.cp, mate: after.mate }) : '';
    const you = ply.mover === this.rec.meta.color;
    const who = you ? 'You' : this.names()[ply.mover];
    const forWhom = you ? 'you' : 'them';
    const what = describeMove(ply.mv);
    let html = `<div class="ex-head"><span class="cicon big ${c.cls}">${c.icon}</span> <span><b>${escapeHtml(name)}</b> is ${c.verdict}</span><span class="ex-eval">${escapeHtml(evalTxt)}</span></div>`;

    if (ply.cls === 'book') {
      html += `<p class="hint">A normal opening move. The first ${Math.ceil(SKIP_PLIES / 2)} moves are not checked.</p>`;
    } else if (ply.cls === 'brilliant') {
      html += `<p>A real sacrifice: it gives up ${materialWord(ply.note)}, and Stockfish agrees it works. The position is ${standing(ply.winAfter)} for ${forWhom}.</p>`;
    } else if (ply.cls === 'great') {
      html += `<p>The previous move was a mistake, and ${escapeHtml(ply.san)} punishes it${what ? ' (it ' + escapeHtml(what) + ')' : ''}. Now ${standing(ply.winAfter)} for ${forWhom}.</p>`;
    } else if (ply.cls === 'best' || ply.cls === 'excellent') {
      const how = ply.cls === 'best' ? 'Stockfish\'s top choice.' : 'Almost as good as Stockfish\'s top choice' + (ply.bestSan ? ', ' + escapeHtml(ply.bestSan) : '') + '.';
      html += `<p class="hint">${what ? escapeHtml(ply.san) + ' ' + escapeHtml(what) + '. ' : ''}${how} The position is ${standing(ply.winAfter)} for ${forWhom}.</p>`;
    } else if (ply.bestSan) {
      let lost;
      if (ply.cls === 'miss' && ply.note === 'punish') lost = `The previous move was a mistake, but this lets it go. ${escapeHtml(who)} went from <b>${standing(ply.winBefore)}</b> to <b>${standing(ply.winAfter)}</b>.`;
      else if (ply.cls === 'miss') lost = 'There was a forced mate, and this move lets it slip.';
      else lost = ply.drop >= 10 ? `${escapeHtml(who)} went from <b>${standing(ply.winBefore)}</b> to <b>${standing(ply.winAfter)}</b>.` : 'A small slip.';
      html += `<p>${lost} Better was <b class="good-move">${escapeHtml(ply.bestSan)}</b> (the purple arrow).</p>`;
      const mk = this.smart && this.smart.get(this.idx - 1);
      if (mk) {
        const pat = PATTERNS[mk.pattern];
        html += `<div class="ex-why"><b>What went wrong: ${escapeHtml(pat.label)}</b>${mk.patternDetail ? ' (' + escapeHtml(mk.patternDetail) + ')' : ''}. ${escapeHtml(pat.why)}
          <div class="ex-fix"><b>Next time:</b> ${escapeHtml(pat.fix)}</div>
          ${mk.situations.length ? '<div>' + mk.situations.map((s) => '<span class="sit">' + escapeHtml(SITUATIONS[s].label) + '</span>').join('') + '</div>' : ''}</div>`;
      }
      const canSpar = mk && !practiceReason(mk);
      if (ply.bestUci) html += `<div class="ex-actions"><button class="btn small primary" id="rvRetry">Retry this move</button>` +
        (canSpar ? '<button class="btn small" id="rvSpar" title="Play this position out as a game against Maia, a human-like opponent">Play it out vs Maia</button>' : '') + '</div>';
      if (BAD_CLASSES.includes(ply.cls)) html += '<div id="rvAi" class="ex-ai"></div>';
    }
    const good = ['best', 'excellent', 'brilliant', 'great'].includes(ply.cls);
    if (!good && ply.bestPv && ply.bestPv.length && ply.cls !== 'book') {
      html += `<div class="ex-sub">Stockfish's line instead (click a move to see it):</div>
        <div class="ex-line">${this.pvHtml(this.fens[this.idx - 1], ply.bestPv, this.idx - 1)}</div>`;
    } else if (good && after && after.pv && after.pv.length) {
      html += `<div class="ex-sub">How it continues (click a move to see it):</div>
        <div class="ex-line">${this.pvHtml(this.fens[this.idx], after.pv, this.idx)}</div>`;
    }
    if (Maia.enabled && ply.cls !== 'book') html += '<div id="rvHuman" class="ex-human hint">Checking what players at this level play here…</div>';
    el.innerHTML = html;
    this.bindLine(el);
    if (Maia.enabled && ply.cls !== 'book') this.fillHuman(ply, this.idx);
    const r = $('rvRetry');
    if (r) r.onclick = () => this.startRetry(this.idx - 1);
    const sp = $('rvSpar');
    if (sp) {
      const mk = this.smart.get(this.idx - 1);
      sp.onclick = () => { this.close(); Practice.sparFrom(mk); };
    }
    if ($('rvAi')) Coach.mountExplain($('rvAi'), this.rec, this.idx - 1);
  },

  // Maia: how often players at the mover's rating play the game move and the best move.
  async fillHuman(ply, idx) {
    const k = idx - 1;
    const r = Maia.ratingsOf(this.rec);
    const elo = r[ply.mover];
    const oppo = r[ply.mover === 'w' ? 'b' : 'w'];
    let pred;
    try { pred = await Maia.predict(this.fens[k], elo, oppo); } catch (e) {
      const el = $('rvHuman');
      if (el) el.textContent = 'Maia-3 could not load, so there is no human comparison.';
      return;
    }
    const el = $('rvHuman');
    if (!el || this.idx !== idx || this.variation || this.retry) return;
    const pPlayed = Maia.prob(pred, ply.from + ply.to);
    const pBest = ply.bestUci ? Maia.prob(pred, ply.bestUci) : null;
    const top = pred.top.map(([u, p]) => escapeHtml(uciToSan(this.fens[k], u)) + ' ' + pct(p)).join(' · ');
    const who = ply.mover === this.rec.meta.color ? 'you' : 'them';
    let line = `<b>Players around ${elo}</b> play ${escapeHtml(ply.san)} here ${pct(pPlayed)} of the time.`;
    if (pBest !== null && ply.bestSan && ply.bestSan !== ply.san) {
      const diff = difficultyOf(pBest);
      line += ` ${escapeHtml(ply.bestSan)}: ${pct(pBest)} (${diff.label.toLowerCase()} for ${who}).`;
    }
    el.innerHTML = line + `<br>Most common: ${top}`;
  },

  renderVariation(evalPos) {
    const v = this.variation;
    const el = $('rvExplain');
    const head = v.kind === 'engine' ? 'Engine line' : 'Your analysis';
    let moveInfo = '';
    if (v.at > 0) {
      const mv = v.moves[v.at - 1];
      const before = this.evalOf(v.fens[v.at - 1]);
      if (before && evalPos) {
        const mover = v.fens[v.at - 1].split(' ')[1];
        const drop = Math.max(0, winPercent(this.povCp(before, mover)) - winPercent(this.povCp(evalPos, mover)));
        const isBest = before.best && before.best.slice(0, 4) === mv.from + mv.to;
        const c = CLASSES[isBest ? 'best' : plainClass(drop)];
        const bestSan = !isBest && before.best ? uciToSan(v.fens[v.at - 1], before.best) : '';
        moveInfo = `<p><span class="cicon ${c.cls}">${c.icon}</span> <b>${escapeHtml(mv.san)}</b> is ${c.verdict}${bestSan ? '. Best was <b class="good-move">' + escapeHtml(bestSan) + '</b>' : ''}.</p>`;
      } else {
        if (!before) this.evaluateLive(v.fens[v.at - 1]);
        moveInfo = '<p class="hint">Stockfish is checking this position…</p>';
      }
    }
    const evalTxt = evalPos ? formatScore({ cp: evalPos.cp, mate: evalPos.mate }) : '…';
    const best = evalPos && evalPos.best ? uciToSan(v.fens[v.at], evalPos.best) : '';
    el.innerHTML = `<div class="ex-head"><span>${head}</span><span class="ex-eval">${escapeHtml(evalTxt)}</span></div>
      ${v.note ? `<div class="px-fb ${v.noteKind || 'good'}">${v.note}</div>` : ''}
      <div class="ex-line">${this.varLineHtml()}</div>
      ${moveInfo}
      ${best ? `<p class="hint">Best here: <b>${escapeHtml(best)}</b> (blue arrow). Move a piece to keep exploring.</p>` : ''}
      <div class="ex-actions"><button class="btn small" id="rvExitVar">← Back to the game</button></div>`;
    $('rvExitVar').onclick = () => this.exitVariation();
    el.querySelectorAll('.pv-mv[data-at]').forEach((b) => b.addEventListener('click', () => { v.at = Number(b.dataset.at); this.selected = null; this.render(); }));
  },

  varLineHtml() {
    const v = this.variation;
    return v.moves.map((mv, i) => {
      const ply = v.basePly + i;
      const num = Math.floor(ply / 2) + 1;
      const prefix = ply % 2 === 0 ? num + '. ' : i === 0 ? num + '… ' : '';
      return `${prefix}<button class="pv-mv ${v.at === i + 1 ? 'current' : ''}" data-at="${i + 1}">${escapeHtml(mv.san)}</button>`;
    }).join(' ');
  },

  pvHtml(fen, pv, basePly) {
    const c = new Chess(fen);
    const out = [];
    pv.slice(0, 10).forEach((uci, i) => {
      const r = c.move(uciToMove(uci));
      if (!r) return;
      const ply = basePly + i;
      const num = Math.floor(ply / 2) + 1;
      const prefix = ply % 2 === 0 ? num + '. ' : i === 0 ? num + '… ' : '';
      out.push(`${prefix}<button class="pv-mv" data-i="${i + 1}" data-fen="${escapeHtml(fen)}" data-pv="${escapeHtml(pv.join(' '))}" data-base="${basePly}">${escapeHtml(r.san)}</button>`);
    });
    return out.join(' ');
  },

  bindLine(el) {
    el.querySelectorAll('.pv-mv[data-pv]').forEach((b) => b.addEventListener('click', () => {
      this.enterVariation('engine', b.dataset.fen, b.dataset.pv.split(' ').slice(0, 10), Number(b.dataset.base), Number(b.dataset.i));
    }));
  },

  enterVariation(kind, baseFen, uci, basePly, at, note, noteKind) {
    const line = playLine(baseFen, uci, uci.length);
    this.variation = { kind, basePly, fens: line.fens, moves: line.moves, at: Math.min(at, line.fens.length - 1), note, noteKind };
    this.selected = null;
    this.render();
  },

  exitVariation() {
    this.variation = null;
    this.selected = null;
    this.render();
  },

  // ----------------------------------------------------------------- playing on the board

  onSquare(sq) {
    const fen = this.retry ? this.fens[this.retry.k] : this.currentFen();
    const chess = new Chess(fen);
    if (chess.game_over()) return;
    if (this.selected) {
      const mv = chess.moves({ square: this.selected, verbose: true }).find((x) => x.to === sq);
      if (mv) {
        this.selected = null;
        this.playMove(mv.from + mv.to + (mv.promotion ? 'q' : ''));
        return;
      }
    }
    const p = chess.get(sq);
    this.selected = p && p.color === fen.split(' ')[1] ? sq : null;
    this.render();
  },

  playMove(uci) {
    if (this.retry) return this.tryRetry(uci);
    if (!this.variation) {
      // Playing the game's own next move just steps forward.
      const next = this.moves[this.idx];
      if (next && next.from + next.to === uci.slice(0, 4)) return this.go('next');
      this.variation = { kind: 'user', basePly: this.idx, fens: [this.fens[this.idx]], moves: [], at: 0 };
    }
    const v = this.variation;
    const chess = new Chess(v.fens[v.at]);
    const r = chess.move(uciToMove(uci));
    if (!r) return this.render();
    if (v.moves[v.at] && v.moves[v.at].san === r.san) { v.at++; return this.render(); }
    v.fens = v.fens.slice(0, v.at + 1).concat(chess.fen());
    v.moves = v.moves.slice(0, v.at).concat(r);
    v.at++;
    v.kind = 'user';
    v.note = '';
    this.render();
  },

  // ----------------------------------------------------------------- retry a mistake

  startRetry(k) {
    this.variation = null;
    this.selected = null;
    this.idx = k;
    this.retry = { k, tries: 0, fb: '' };
    engine.init().catch(() => {});
    this.render();
  },

  renderRetry() {
    const r = this.retry;
    const ply = this.plies[r.k];
    const side = ply.mover === 'w' ? 'White' : 'Black';
    $('rvExplain').innerHTML = `<div class="ex-head"><span><b>Retry move ${ply.moveNo}</b></span></div>
      <p>${side} to move. In the game, <b class="bad-move">${escapeHtml(ply.san)}</b> was played. Find something better: move a piece on the board.</p>
      ${r.fb}
      <div class="ex-actions">
        <button class="btn small" id="rvRetryHint">Hint</button>
        <button class="btn small" id="rvRetryShow">Show the best move</button>
        <button class="btn small" id="rvRetryExit">Cancel</button>
      </div>`;
    $('rvRetryHint').onclick = () => {
      const piece = boardFromFen(this.fens[r.k])[ply.bestUci.slice(0, 2)];
      r.fb = `<div class="px-fb neutral">Hint: move your ${PIECE_WORDS[piece ? piece.type : 'p']} (selected on the board).</div>`;
      this.selected = ply.bestUci.slice(0, 2);
      this.render();
    };
    $('rvRetryShow').onclick = () => this.endRetry(ply.bestUci, `Best was <b>${escapeHtml(ply.bestSan)}</b>. Here is how it continues.`, 'neutral');
    $('rvRetryExit').onclick = () => this.cancelRetry();
  },

  cancelRetry() {
    const k = this.retry.k;
    this.retry = null;
    this.selected = null;
    this.idx = k + 1;
    this.render();
  },

  tryRetry(uci) {
    const r = this.retry;
    const ply = this.plies[r.k];
    const chess = new Chess(this.fens[r.k]);
    const mv = chess.move(uciToMove(uci));
    if (!mv) return;
    r.tries++;
    if (mv.from + mv.to === ply.from + ply.to) {
      r.fb = '<div class="px-fb bad">That is the move from the game. Try something else.</div>';
      return this.render();
    }
    if (ply.bestUci && ply.bestUci.slice(0, 4) === uci.slice(0, 4)) {
      return this.endRetry(ply.bestUci, `✓ <b>${escapeHtml(mv.san)}</b> is the best move.`, 'good');
    }
    r.fb = `<div class="px-fb neutral">Checking ${escapeHtml(mv.san)}…</div>`;
    r.waitFen = chess.fen();
    r.waitUci = uci;
    r.waitSan = mv.san;
    this.render();
    if (this.evalOf(r.waitFen)) this.finishRetry(r.waitFen);
    else this.evaluateLive(r.waitFen);
  },

  finishRetry(fen) {
    const r = this.retry;
    if (!r || r.waitFen !== fen) return;
    const ply = this.plies[r.k];
    const after = this.evalOf(fen);
    r.waitFen = null;
    if (!after) { r.fb = '<div class="px-fb bad">Stockfish could not check that move.</div>'; return this.render(); }
    const drop = Math.max(0, ply.winBefore - winPercent(this.povCp(after, ply.mover)));
    if (drop <= 5) {
      return this.endRetry(r.waitUci, `✓ <b>${escapeHtml(r.waitSan)}</b> works: about as good as Stockfish's ${escapeHtml(ply.bestSan)}.`, 'good');
    }
    const better = drop < ply.drop - 3 ? ' is better than the game move, but still' : '';
    r.fb = `<div class="px-fb bad">✗ ${escapeHtml(r.waitSan)}${better} loses about ${drop.toFixed(0)}% of the winning chances. Try again.</div>`;
    if (r.tries >= 3) r.fb += '<p class="hint">Stuck? Use Hint or Show the best move.</p>';
    this.render();
  },

  endRetry(uci, note, kind) {
    const k = this.retry.k;
    const after = playLine(this.fens[k], [uci], 1);
    const follow = (this.evalOf(after.fens[1]) || {}).pv || [];
    this.retry = null;
    this.idx = k;
    this.enterVariation('engine', this.fens[k], [uci].concat(follow.slice(0, 7)), k, 1, note, kind);
  },

  // ----------------------------------------------------------------- navigation

  go(idx) {
    this.selected = null;
    if (this.retry) return;
    if (this.variation) {
      const v = this.variation;
      if (idx === 'next') v.at = Math.min(v.fens.length - 1, v.at + 1);
      else if (idx === 'prev') { if (v.at <= 0) this.variation = null; else v.at--; }
      else if (typeof idx === 'number') { this.variation = null; this.idx = idx; }
      else this.variation = null;
      this.render();
      return;
    }
    const last = this.fens.length - 1;
    if (idx === 'next') idx = this.idx + 1;
    else if (idx === 'prev') idx = this.idx - 1;
    else if (idx === 'first') idx = 0;
    else if (idx === 'last') idx = last;
    this.idx = Math.max(0, Math.min(last, idx));
    this.render();
  },

  nextMistake(dir) {
    const bad = (p) => BAD_CLASSES.includes(p.cls) && p.mover === this.rec.meta.color;
    this.variation = null;
    this.retry = null;
    if (dir > 0) {
      for (let k = this.idx; k < this.plies.length; k++) if (bad(this.plies[k])) return this.go(k + 1);
    } else {
      for (let k = this.idx - 2; k >= 0; k--) if (bad(this.plies[k])) return this.go(k + 1);
    }
    this.render();
  },

  async copy(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(() => { btn.textContent = old; }, 1200);
    } catch (e) {
      prompt('Copy this:', text);
    }
  },

  downloadPgn() {
    const m = this.rec.meta;
    const blob = new Blob([this.rec.pgn], { type: 'application/x-chess-pgn' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${m.player}-vs-${m.opponent}.pgn`.replace(/[^\w.-]+/g, '_');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },

  wire() {
    $('rvClose').addEventListener('click', () => this.close());
    $('rvFirst').addEventListener('click', () => this.go('first'));
    $('rvPrev').addEventListener('click', () => this.go('prev'));
    $('rvNext').addEventListener('click', () => this.go('next'));
    $('rvLast').addEventListener('click', () => this.go('last'));
    $('rvFlip').addEventListener('click', () => { this.flipped = !this.flipped; this.render(); });
    $('rvEngineBtn').addEventListener('click', () => { this.showEngine = !this.showEngine; this.render(); });
    $('rvPrevMistake').addEventListener('click', () => this.nextMistake(-1));
    $('rvNextMistake').addEventListener('click', () => this.nextMistake(1));
    $('rvCopyPgn').addEventListener('click', (e) => this.copy(this.rec.pgn, e.currentTarget));
    $('rvCopyFen').addEventListener('click', (e) => this.copy(this.retry ? this.fens[this.retry.k] : this.currentFen(), e.currentTarget));
    $('rvDownload').addEventListener('click', () => this.downloadPgn());
    $('rvMoves').addEventListener('click', (e) => {
      const b = e.target.closest('.mv[data-ply]');
      if (b) { this.variation = null; this.retry = null; this.go(Number(b.dataset.ply)); }
    });
    $('rvGraph').addEventListener('click', (e) => {
      const rect = $('rvGraph').getBoundingClientRect();
      const frac = (e.clientX - rect.left) / rect.width;
      this.variation = null;
      this.retry = null;
      this.go(Math.round(frac * (this.fens.length - 1)));
    });
    $('rvBoard').addEventListener('click', (e) => {
      const svg = $('rvBoard').querySelector('svg');
      if (!svg || !this.rec) return;
      const r = svg.getBoundingClientRect();
      const fx = Math.floor(((e.clientX - r.left) / r.width) * 8);
      const ry = Math.floor(((e.clientY - r.top) / r.height) * 8);
      if (fx < 0 || fx > 7 || ry < 0 || ry > 7) return;
      const flip = this.orientation() === 'b';
      this.onSquare(xySq(flip ? 7 - fx : fx, flip ? ry : 7 - ry));
    });
    document.addEventListener('keydown', (e) => {
      if (!this.rec || $('review').classList.contains('hidden')) return;
      if (e.target.matches('input, textarea, select')) return;
      const keys = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', Home: 'first', End: 'last' };
      if (keys[e.key]) { e.preventDefault(); this.go(keys[e.key]); }
      else if (e.key === 'Escape') {
        if (this.retry) this.cancelRetry();
        else if (this.variation) this.exitVariation();
        else this.close();
      } else if (e.key === 'f') { this.flipped = !this.flipped; this.render(); }
    });
  },
};
