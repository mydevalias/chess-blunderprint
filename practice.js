/* Practice: exercises built from your own mistakes.
 *
 * Nothing is cached. Every session draws a new, weighted-random set of positions, mixes
 * patterns, and picks a random exercise type for each one. Answers are checked live by
 * Stockfish, so any move that holds up is accepted, not only the engine's first choice.
 *
 * Exercise types:
 *   find-best   Find the winning move (and keep going for mates and short tactics).
 *   spot-threat Play as your opponent: what was the crushing reply to your move?
 *   safe-move   A threat is coming. Find any move that keeps the position.
 *   find-good   A quiet position. Find a move as good as the engine's (some tolerance).
 *   choice      Which of two moves is better? (Your game move vs the engine's.)
 *
 * Not practiced: positions already lost before the move, and small positional slips
 * where several moves are about equally fine. Those are habits, not puzzles.
 * Uses app.js helpers: engine, renderBoard, winPercent, uciToMove, uciToSan, ...
 */
'use strict';

const EXERCISE_TYPES = {
  'find-best':   { title: 'Find the best move', tolerance: 4 },
  'spot-threat': { title: 'Spot the threat', tolerance: 5 },
  'safe-move':   { title: 'Find a safe move', tolerance: 7 },
  'find-good':   { title: 'Find a good move', tolerance: 6 },
  'choice':      { title: 'Which move is better?', tolerance: 0 },
  'spar':        { title: 'Play it out vs Maia', tolerance: 0 },   // see spar.js
};

// Which exercises make sense for which pattern.
const TYPES_FOR_PATTERN = {
  'missed-mate': ['find-best'],
  'missed-tactic': ['find-best', 'find-best', 'choice'],
  'missed-promotion': ['find-best', 'choice'],
  'walked-into-mate': ['spot-threat', 'safe-move'],
  'back-rank': ['spot-threat', 'safe-move'],
  'allowed-fork': ['spot-threat', 'safe-move', 'choice'],
  'ignored-threat': ['safe-move', 'spot-threat', 'choice'],
  'moved-into-attack': ['spot-threat', 'safe-move', 'choice'],
  'removed-defender': ['spot-threat', 'safe-move', 'choice'],
  'allowed-pin': ['spot-threat', 'safe-move', 'choice'],
  'greedy-capture': ['spot-threat', 'choice', 'safe-move'],
  'allowed-promotion': ['spot-threat', 'safe-move'],
  'king-shelter': ['choice', 'find-good'],
  'king-walk': ['choice', 'find-good'],
  'positional': ['choice', 'find-good'],
};

function practiceReason(m) {
  if (!m.fenBefore || !m.bestUci) return 'no engine move stored';
  if (m.winBefore <= 20) return 'the position was already lost';
  if (m.pattern === 'positional' && m.drop < 12) return 'several moves were about equally good';
  return null;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// "18. Nf3" or "18… Nc6", from the position before the move.
function moveLabel(fenBefore, san) {
  const parts = fenBefore.split(' ');
  return parts[5] + (parts[1] === 'w' ? '. ' : '… ') + san;
}

// Same position, ignoring the move counters.
function samePosition(a, b) {
  return a.split(' ').slice(0, 4).join(' ') === b.split(' ').slice(0, 4).join(' ');
}

// Weighted sampling without replacement, at most `perPattern` items of one pattern.
// With Maia data: favour positions a player at your level can solve but often misses.
function humanWeight(m) {
  const d = typeof Maia !== 'undefined' && Maia.enabled ? Maia.get(m) : null;
  if (!d || d.b === null) return 1;
  if (d.b < 0.05) return 0.5;   // almost nobody finds it: frustrating
  if (d.b <= 0.6) return 1.6;   // the sweet spot
  return 1.1;
}

function sampleMistakes(pool, n, perPattern) {
  const left = pool.slice();
  const out = [];
  const used = {};
  while (out.length < n && left.length) {
    const weights = left.map((m) => (used[m.pattern] >= perPattern ? 0 : Math.max(5, m.drop) * humanWeight(m)));
    const total = weights.reduce((a, b) => a + b, 0);
    if (total === 0) break;
    let r = Math.random() * total;
    let i = 0;
    while (r > weights[i]) { r -= weights[i]; i++; }
    const [m] = left.splice(i, 1);
    used[m.pattern] = (used[m.pattern] || 0) + 1;
    out.push(m);
  }
  return out;
}

// Click a piece then a square, or drag the piece. `owner` provides boardState() ->
// { fen, orient, side, canMove }, a `selected` square, drawBoard(hideSquare) and onSquare(sq).
function attachBoardInput(board, owner) {
  let drag = null;
  const squareAt = (x, y) => {
    const svg = board.querySelector('svg');
    const st = owner.boardState();
    if (!svg || !st) return null;
    const r = svg.getBoundingClientRect();
    const fx = Math.floor(((x - r.left) / r.width) * 8);
    const ry = Math.floor(((y - r.top) / r.height) * 8);
    if (fx < 0 || fx > 7 || ry < 0 || ry > 7) return null;
    const flip = st.orient === 'b';
    return xySq(flip ? 7 - fx : fx, flip ? ry : 7 - ry);
  };
  const endDrag = () => { if (drag && drag.ghost) drag.ghost.remove(); drag = null; };
  board.addEventListener('pointerdown', (e) => {
    const st = owner.boardState();
    const sq = squareAt(e.clientX, e.clientY);
    if (!sq || !st) return;
    const chess = st.canMove ? new Chess(st.fen) : null;
    const p = chess && chess.get(sq);
    // A piece of yours that isn't a capture target of the selected piece: pick it up.
    const isTarget = chess && owner.selected && chess.moves({ square: owner.selected, verbose: true }).some((m) => m.to === sq);
    if (p && p.color === st.side && !isTarget) {
      e.preventDefault();
      owner.selected = sq;
      owner.drawBoard();
      const size = board.querySelector('svg').getBoundingClientRect().width / 8;
      drag = { from: sq, piece: p, x: e.clientX, y: e.clientY, size, ghost: null };
      board.setPointerCapture(e.pointerId);
      return;
    }
    owner.onSquare(sq);
  });
  board.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      const g = document.createElement('div');
      g.className = 'px-ghost pc-' + drag.piece.color;
      g.textContent = GLYPHS[drag.piece.type] + '\uFE0E';
      g.style.fontSize = drag.size * 0.8 + 'px';
      g.style.width = g.style.height = drag.size + 'px';
      document.body.appendChild(g);
      drag.ghost = g;
      owner.drawBoard(drag.from);
    }
    drag.ghost.style.left = e.clientX - drag.size / 2 + 'px';
    drag.ghost.style.top = e.clientY - drag.size / 2 + 'px';
  });
  board.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const moved = !!drag.ghost;
    const from = drag.from;
    endDrag();
    const sq = squareAt(e.clientX, e.clientY);
    if (moved && sq && sq !== from) owner.onSquare(sq);
    else owner.drawBoard();
  });
  board.addEventListener('pointercancel', () => { endDrag(); owner.drawBoard(); });
}

const Practice = {
  items: [],
  i: 0,
  cur: null,          // current exercise state
  results: [],
  selected: null,     // selected square
  busy: false,

  // filter: '' (all), a pattern key, or 'situation:<key>'
  // mode: 'exercises' (default) or 'spar' (play each position out against Maia, spar.js)
  start(filter, mode) {
    if (state.run) { showError('Wait for the analysis to finish (or stop it) before practicing.'); return; }
    const all = state.allMistakes || [];
    const matches = all.filter((m) => {
      if (!filter) return true;
      if (filter.startsWith('situation:')) return m.situations.includes(filter.slice(10));
      return m.pattern === filter;
    });
    const usable = matches.filter((m) => !practiceReason(m));
    const skipped = matches.length - usable.length;
    const size = Number($('pxCount').value) || 10;
    const sample = sampleMistakes(usable, size, filter ? 99 : 3);
    this.filter = filter;
    this.mode = mode === 'spar' ? 'spar' : 'exercises';
    // Vary the exercise types: for each position, pick among the types that suit it,
    // preferring the ones used least so far in this session.
    const used = {};
    this.items = shuffle(sample).map((m) => {
      if (this.mode === 'spar') return { m, type: 'spar' };
      const allowed = [...new Set(TYPES_FOR_PATTERN[m.pattern] || ['choice'])];
      const least = Math.min(...allowed.map((t) => used[t] || 0));
      const type = pick(allowed.filter((t) => (used[t] || 0) === least));
      used[type] = (used[type] || 0) + 1;
      return { m, type };
    });
    this.results = [];
    this.i = 0;
    $('practice').classList.remove('hidden');
    document.body.classList.add('no-scroll');
    const label = !filter ? 'all your mistakes' : filter.startsWith('situation:') ? SITUATIONS[filter.slice(10)].label.toLowerCase() : PATTERNS[filter].label.toLowerCase();
    $('pxTitle').textContent = (this.mode === 'spar' ? 'Play it out vs Maia: ' : 'Practice: ') + label;
    $('pxSub').textContent = this.items.length
      ? `${this.items.length} positions from your games, chosen fresh this time` + (this.mode === 'spar' ? ', each played out as a game' : '') + (skipped ? ` · ${skipped} skipped (already lost, or several moves equally good)` : '')
      : 'Nothing to practice here yet.';
    if (!this.items.length) { this.renderEmpty(skipped); return; }
    this.loadEngineThen(() => this.show());
  },

  async loadEngineThen(fn) {
    this.setPrompt('<p class="hint">Loading Stockfish…</p>');
    try {
      await engine.init();
      fn();
    } catch (e) {
      this.setPrompt('<p class="error">Stockfish could not start, so answers cannot be checked.</p>');
    }
  },

  close() {
    $('practice').classList.add('hidden');
    document.body.classList.remove('no-scroll');
    this.cur = null;
  },

  depth() { return Math.min(readDepth(), 14); },

  // ----------------------------------------------------------------- one exercise

  // Each exercise keeps its own state, so going back to an earlier one shows it as you left it.
  async show() {
    const item = this.items[this.i];
    this.renderNav();
    if (!item) return this.renderSummary();
    this.selected = null;
    if (!item.state) item.state = await this.freshState(item);
    if (this.items[this.i] !== item) return;   // moved on while the game was loading
    this.cur = item.state;
    this.renderScore();
    this.drawBoard();
    this.renderPrompt();
    if (!this.cur.done && this.cur.type !== 'choice' && !this.cur.bestNow) {
      const c = this.cur;
      await this.refreshBest();
      if (c.type === 'spar' && this.cur === c) this.renderPrompt();   // show the starting eval
    }
  },

  async freshState(item) {
    const { m, type } = item;
    const color = m.color;
    const opp = color === 'w' ? 'b' : 'w';
    const startFen = type === 'spot-threat' ? m.fenAfter : m.fenBefore;
    // The last few moves of the game, so you can see how the position came about.
    const history = [];
    try {
      const rec = await Store.get(m.gameUrl + '#' + m.color);
      if (rec && rec.pgn) {
        const { moves, fens } = positionsOf(rec.pgn);
        const end = type === 'spot-threat' ? m.ply + 1 : m.ply;
        if (fens[end] && samePosition(fens[end], startFen)) {
          for (let k = Math.max(0, end - 4); k <= end; k++) {
            const mv = moves[k - 1];
            history.push({ fen: fens[k], uci: k > 0 ? mv.from + mv.to : null, label: k > 0 ? moveLabel(fens[k - 1], mv.san) : null, kind: 'game' });
          }
        }
      }
    } catch (e) { /* no game context, that's fine */ }
    if (!history.length) history.push({ fen: startFen, uci: null, label: null, kind: 'game' });
    const startIdx = history.length - 1;
    history[startIdx].start = true;
    const st = {
      item, type, attempts: 0, hints: 0, done: false,
      fen: startFen,
      side: type === 'spot-threat' ? opp : color,       // who the user plays
      orient: type === 'spot-threat' ? opp : color,
      movesLeft: m.pattern === 'missed-mate' ? 6 : m.pattern === 'missed-tactic' ? 2 : 1,
      line: [],
      arrows: [],
      arrowsAt: null,   // history index the arrows belong to (null: the latest position)
      marks: [],
      bestNow: null,
      history,
      startIdx,
      view: startIdx,
    };
    if (type === 'spar') await this.sparInit(st);
    return st;
  },

  live() { return this.cur && this.cur.view === this.cur.history.length - 1; },

  addMove(fenBefore, r, fenAfter, kind) {
    const c = this.cur;
    c.history.push({ fen: fenAfter, uci: r.from + r.to, label: moveLabel(fenBefore, r.san), kind });
    c.view = c.history.length - 1;
  },

  // Adds the engine's line after the current position, to step through with ▶.
  addSolution(fen, moves) {
    const c = this.cur;
    const chess = new Chess(fen);
    for (const mv of moves.slice(0, 8)) {
      const before = chess.fen();
      const r = chess.move(typeof mv === 'string' && /^[a-h][1-8][a-h][1-8]/.test(mv) ? uciToMove(mv) : mv, { sloppy: true });
      if (!r) break;
      c.history.push({ fen: chess.fen(), uci: r.from + r.to, label: moveLabel(before, r.san), kind: 'solution' });
    }
  },

  step(where) {
    const c = this.cur;
    if (!c || this.busy) return;
    const last = c.history.length - 1;
    const to = { first: 0, prev: c.view - 1, next: c.view + 1, last }[where];
    if (to === undefined || to < 0 || to > last || to === c.view) return;
    c.view = to;
    this.selected = null;
    this.drawBoard();
  },

  go(delta) {
    if (this.busy) return;
    const to = this.i + delta;
    if (to < 0 || to > this.items.length) return;
    this.i = to;
    this.show();
  },

  renderNav() {
    const n = this.items.length;
    $('pxProgress').textContent = this.i < n ? `${this.i + 1} / ${n}` : 'Results';
    $('pxPrevEx').disabled = this.i === 0;
    $('pxNextEx').disabled = this.i >= n;
    $('pxNextEx').textContent = this.i === n - 1 ? 'Results ›' : 'Next ›';
  },

  // Live engine eval of the current position, from the user's side.
  async refreshBest() {
    const c = this.cur;
    this.busy = true;
    c.bestNow = await engine.evaluatePosition(c.fen, this.depth(), c.side);
    this.busy = false;
  },

  renderPrompt(feedback) {
    const c = this.cur;
    if (c.type === 'spar') { this.renderSpar(); return; }
    if (feedback === undefined) feedback = c.lastFb || '';
    else c.lastFb = feedback;   // kept, so the exercise looks the same when you come back to it
    const m = c.item.m;
    const t = EXERCISE_TYPES[c.type];
    const who = c.side === 'w' ? 'White' : 'Black';
    const moveName = m.moveNo + (m.color === 'w' ? '. ' : '… ') + m.san;
    const game = `From your game vs ${escapeHtml(this.opponentOf(m))}${m.opening ? ' · ' + escapeHtml(m.opening) : ''}`;
    const tasks = {
      'find-best': m.pattern === 'missed-mate'
        ? `${who} to move. <b>There is a forced mate.</b> Find it.`
        : `${who} to move. <b>There is a strong move here.</b> Find it.`,
      'spot-threat': `You just played <b>${escapeHtml(m.san)}</b>. Now play as your opponent (${who}): <b>what is the strongest reply?</b>`,
      'safe-move': `${who} to move. <b>Something is wrong in this position.</b> Find a move that keeps it under control.`,
      'find-good': `${who} to move. No tactics needed: <b>find a move that improves your position.</b>`,
      'choice': `${who} to move. <b>Which of these two moves is better?</b>`,
    };
    let html = `<div class="px-type">${t.title}</div><div class="px-game">${game}</div><p class="px-task">${tasks[c.type]}</p>`;
    if (c.type === 'choice' && !c.done) {
      if (!c.options) c.options = shuffle([m.san, m.bestSan].filter((v, i, a) => v && a.indexOf(v) === i));
      html += `<div class="px-choices">${c.options.map((o) => `<button class="btn px-choice" data-san="${escapeHtml(o)}">${escapeHtml(o)}</button>`).join('')}</div>`;
    }
    if (feedback) html += feedback;
    if (!c.done) {
      html += `<div class="px-actions">
        ${c.type !== 'choice' ? `<button class="btn small" id="pxHint">${c.hints === 0 ? 'Hint' : c.hints === 1 ? 'Stronger hint' : 'Hint used'}</button>` : ''}
        <button class="btn small" id="pxShow">Show solution</button>
        <button class="btn small" id="pxSkip">Skip</button>
      </div>`;
      if (c.hints >= 1) html += `<p class="px-hint">${this.hintText(1)}</p>`;
    } else {
      html += `<div class="px-learn">${this.lessonHtml()}</div>
        <div id="pxAi" class="px-ai"></div>
        <div class="px-actions"><button class="btn primary" id="pxNext">${this.i + 1 < this.items.length ? 'Next position →' : 'See results'}</button>
        <button class="btn small" id="pxRetry">Try again</button>
        <button class="btn small" id="pxSpar" title="Play this position out as a game against a human-like opponent">Play it out vs Maia</button>
        <button class="btn small" id="pxReview">Open in game review</button></div>`;
      if (c.history.length - 1 > c.startIdx) html += '<p class="hint px-keys">Use ◀ ▶ under the board (or the arrow keys) to replay the moves.</p>';
    }
    this.setPrompt(html);
    if (c.done) this.mountAi();
  },

  // "Why?" explanation under the lesson; needs the stored game for the engine lines.
  async mountAi() {
    const c = this.cur;
    const m = c.item.m;
    const rec = await Store.get(m.gameUrl + '#' + m.color);
    if (rec && rec.positions && this.cur === c) Coach.mountExplain($('pxAi'), rec, m.ply);
  },

  opponentOf(m) {
    const rec = (state.runRecords || []).find((r) => r.meta.url === m.gameUrl);
    return rec ? rec.meta.opponent : 'your opponent';
  },

  hintText(level) {
    const c = this.cur;
    const m = c.item.m;
    if (level === 1) {
      if (c.type === 'spot-threat') return 'Hint: ' + (m.patternDetail ? 'think about ' + m.patternDetail.replace(/^(.)/, (x) => x.toLowerCase()) + '.' : 'look at checks and captures first.');
      if (c.type === 'safe-move') {
        const sq = m.replyUci ? m.replyUci.slice(2, 4) : null;
        return 'Hint: before you move, check what your opponent could do next' + (sq ? `. In the game the damage happened on <b>${sq}</b>` : '') + '. Look at every capture and check they would have.';
      }
      if (c.type === 'find-best') return m.pattern === 'missed-mate' ? 'Hint: start with checks. Every one of them.' : 'Hint: look for checks, captures and threats. Something is loose.';
      return 'Hint: which of your pieces is doing the least? Improve it.';
    }
    return '';
  },

  lessonHtml() {
    const m = this.cur.item.m;
    const pat = PATTERNS[m.pattern];
    return `<b>In the game you played ${escapeHtml(m.san)}</b> (−${m.drop.toFixed(0)}%: ${escapeHtml(swingText(m.winBefore, m.winAfter))}). Best was <b class="good-move">${escapeHtml(m.bestSan)}</b>.
      <div class="px-pattern"><b>${escapeHtml(pat.label)}</b>${m.patternDetail ? ' (' + escapeHtml(m.patternDetail) + ')' : ''}. ${escapeHtml(pat.fix)}</div>`;
  },

  setPrompt(html) {
    $('pxPrompt').innerHTML = html;
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    on('pxHint', () => this.hint());
    on('pxShow', () => this.reveal());
    on('pxSkip', () => { this.record('skipped'); this.next(); });
    on('pxNext', () => this.next());
    on('pxRetry', () => this.retry());
    on('pxSpar', () => this.sparHere());
    on('pxReview', async () => {
      const m = this.cur.item.m;
      const rec = await Store.get(m.gameUrl + '#' + m.color);
      if (rec) { this.close(); Review.open(rec, m.ply + 1); }
    });
    document.querySelectorAll('.px-choice').forEach((b) => { b.onclick = () => this.choose(b.dataset.san); });
  },

  hint() {
    const c = this.cur;
    if (c.type === 'spar') { this.sparHint(); return; }
    if (c.done || c.hints >= 2) return;
    c.hints++;
    if (c.hints === 2) {
      const best = c.bestNow && c.bestNow.bestMove;
      if (best) c.marks = [{ sq: best.slice(0, 2), color: 'blue-hl' }];
      this.drawBoard();
    }
    this.renderPrompt();
  },

  reveal() {
    const c = this.cur;
    if (c.type === 'spar') return;
    const m = c.item.m;
    c.view = c.history.length - 1;
    let best, line;
    if (c.type === 'choice') {
      best = m.bestUci;
      line = m.bestLine && m.bestLine.length ? m.bestLine : [best];
    } else {
      best = c.bestNow && c.bestNow.bestMove;
      line = c.bestNow && c.bestNow.pv && c.bestNow.pv.length ? c.bestNow.pv : [best];
    }
    c.arrows = best ? [{ uci: best, color: 'green' }] : [];
    if (c.type !== 'spot-threat' && c.line.length === 0) c.arrows.push({ uci: m.from + m.to, color: 'red' });
    c.arrowsAt = c.history.length - 1;
    c.done = true;
    c.marks = [];
    this.record('shown');
    if (best) this.addSolution(c.fen, line.filter(Boolean));
    this.drawBoard();
    const san = best ? uciToSan(c.fen, best) : null;
    this.renderPrompt(san
      ? `<div class="px-fb neutral">The best move was <b class="good-move">${escapeHtml(san)}</b> (purple arrow). Press ▶ to play through the line.</div>`
      : '<div class="px-fb neutral">No solution available for this one.</div>');
  },

  choose(san) {
    const c = this.cur;
    const m = c.item.m;
    const right = san === m.bestSan;
    c.done = true;
    c.arrows = [{ uci: m.bestUci, color: 'green' }, { uci: m.from + m.to, color: 'red' }];
    c.arrowsAt = c.history.length - 1;
    this.record(right ? 'solved' : 'missed');
    this.addSolution(c.fen, m.bestLine && m.bestLine.length ? m.bestLine : [m.bestUci]);
    this.drawBoard();
    this.renderPrompt(right
      ? `<div class="px-fb good">✓ Right: <b>${escapeHtml(m.bestSan)}</b> is better.</div>`
      : `<div class="px-fb bad">✗ Not quite. <b>${escapeHtml(san)}</b> is what you played in the game. <b>${escapeHtml(m.bestSan)}</b> was better.</div>`);
  },

  // ----------------------------------------------------------------- moving on the board

  onSquare(sq) {
    const c = this.cur;
    if (!c || c.done || c.type === 'choice' || this.busy) return;
    if (!this.live()) { this.step('last'); return; }   // looking at an earlier move: come back first
    const chess = new Chess(c.fen);
    if (this.selected) {
      const moves = chess.moves({ square: this.selected, verbose: true });
      const mv = moves.find((x) => x.to === sq);
      if (mv) {
        const best = c.bestNow && c.bestNow.bestMove;
        let promo = mv.promotion ? 'q' : undefined;
        if (mv.promotion && best && best.slice(0, 4) === mv.from + mv.to && best[4]) promo = best[4];
        this.selected = null;
        this.tryMove(mv.from + mv.to + (promo || ''));
        return;
      }
    }
    const p = chess.get(sq);
    this.selected = p && p.color === c.side ? sq : null;
    this.drawBoard();
  },

  async tryMove(uci) {
    if (this.cur.type === 'spar') { await this.sparMove(uci); return; }
    const c = this.cur;
    const m = c.item.m;
    const tol = EXERCISE_TYPES[c.type].tolerance;
    const chess = new Chess(c.fen);
    const played = chess.move(uciToMove(uci));
    if (!played) return;
    c.attempts++;
    this.busy = true;
    this.setPrompt(this.pendingHtml('Checking ' + played.san + '…'));
    if (!c.bestNow) await this.refreshBest();
    const after = chess.in_checkmate()
      ? { cp: MATE_CP, mate: null }
      : await engine.evaluatePosition(chess.fen(), this.depth(), c.side);
    this.busy = false;
    const drop = winPercent(c.bestNow.cp) - winPercent(after.cp);
    const isBest = c.bestNow.bestMove && c.bestNow.bestMove.slice(0, 4) === uci.slice(0, 4);
    const isGameMove = c.type !== 'spot-threat' && c.line.length === 0 && uci.slice(0, 4) === m.from + m.to;
    const ok = !isGameMove && (isBest || drop <= tol);

    if (!ok) {
      c.arrows = [];
      const why = isGameMove
        ? 'That is the move you played in the game.'
        : `That loses about ${Math.max(1, drop).toFixed(0)}% of the winning chances.`;
      this.drawBoard();
      if (c.attempts >= 3) { this.reveal(); return; }
      c.lastFb = `<div class="px-fb bad">✗ ${escapeHtml(played.san)}: ${why} Try again (${3 - c.attempts} ${3 - c.attempts === 1 ? 'try' : 'tries'} left).</div>`;
      this.renderPrompt();
      return;
    }

    // Correct. Continue the line for mates and short tactics.
    c.lastFb = '';
    c.line.push(played.san);
    this.addMove(c.fen, played, chess.fen(), 'you');
    c.fen = chess.fen();
    c.movesLeft--;
    c.arrows = [{ uci, color: 'green' }];
    const finished = chess.in_checkmate() || c.movesLeft <= 0 || c.type !== 'find-best' || chess.game_over();
    if (!finished) {
      // Opponent answers with the engine's best reply, then it's your turn again.
      this.drawBoard();
      this.setPrompt(this.pendingHtml(`✓ ${played.san}. Opponent is thinking…`));
      this.busy = true;
      const reply = await engine.evaluatePosition(c.fen, this.depth());
      const r = chess.move(uciToMove(reply.bestMove));
      this.busy = false;
      if (r) {
        this.addMove(c.fen, r, chess.fen(), 'reply');
        c.fen = chess.fen();
        c.line.push(r.san);
        c.arrows = [{ uci: reply.bestMove, color: 'amber' }];
        await this.refreshBest();
        const stillWinning = winPercent(c.bestNow.cp) >= 80;
        if (stillWinning && !chess.game_over()) {
          this.drawBoard();
          this.renderPrompt(`<div class="px-fb good">✓ ${escapeHtml(played.san)}! Opponent replied <b>${escapeHtml(r.san)}</b>. Keep going.</div>`);
          return;
        }
      }
    }
    c.done = true;
    this.record(c.attempts === 1 && c.hints === 0 ? 'solved' : 'partial');
    this.drawBoard();
    const msg = chess.in_checkmate() ? 'Checkmate!' : isBest ? 'That is the engine\'s top move.' : 'Not the engine\'s first choice, but it works just as well.';
    this.renderPrompt(`<div class="px-fb good">✓ ${escapeHtml(c.line.join(' '))}: ${msg}</div>`);
  },

  pendingHtml(text) {
    return `<div class="px-type">${EXERCISE_TYPES[this.cur.type].title}</div><p class="px-task">${escapeHtml(text)}</p>`;
  },

  // hide: a square whose piece is being dragged, so it doesn't show twice.
  drawBoard(hide) {
    const c = this.cur;
    if (!c) return;
    const last = c.history.length - 1;
    const live = c.view === last;
    const h = c.history[c.view];
    const hl = [];
    if (h.uci) hl.push({ sq: h.uci.slice(0, 2), color: 'last' }, { sq: h.uci.slice(2, 4), color: 'last' });
    if (live && !c.done) hl.push(...c.marks);
    if (live && this.selected) {
      hl.push({ sq: this.selected, color: 'sel' });
      new Chess(c.fen).moves({ square: this.selected, verbose: true }).forEach((mv) => hl.push({ sq: mv.to, color: 'dot' }));
    }
    let fen = h.fen;
    if (hide) { const t = new Chess(fen); t.remove(hide); fen = t.fen(); }
    const arrowsHere = c.view === (c.arrowsAt === null ? last : c.arrowsAt);
    renderBoard(fen, arrowsHere ? c.arrows : [], hl, c.orient, $('pxBoard'));
    const toMove = h.fen.split(' ')[1] === 'w' ? 'White' : 'Black';
    $('pxTurn').textContent = !live && !c.done
      ? 'An earlier position. Press ▶ or click the board to go back to the exercise.'
      : c.view < c.startIdx ? `From the game, before the exercise. ${toMove} to move.`
      : toMove + ' to move' + (c.type === 'spot-threat' && c.view === c.startIdx ? ' (you are playing your opponent)' : '');
    this.renderMoves();
  },

  // The move strip under the board: a few game moves, then what happened in the exercise.
  renderMoves() {
    const c = this.cur;
    $('pxNav').classList.remove('hidden');
    let html = '';
    c.history.forEach((h, k) => {
      const cls = `px-mv k-${h.kind}${k === c.view ? ' cur' : ''}`;
      if (h.label) html += `<button class="${cls}" data-k="${k}">${escapeHtml(h.label)}</button>`;
      else if (k === c.startIdx) html += `<button class="${cls}" data-k="${k}">Start</button>`;
      if (k === c.startIdx && k < c.history.length - 1) html += '<span class="px-sep">exercise ›</span>';
    });
    $('pxMoves').innerHTML = html;
    const last = c.history.length - 1;
    $('pxFirst').disabled = $('pxBack').disabled = c.view === 0;
    $('pxFwd').disabled = $('pxLast').disabled = c.view === last;
  },

  retry() {
    const item = this.items[this.i];
    item.state = null;   // the first result stays in the score; this is just for practice
    this.show();
  },

  // ----------------------------------------------------------------- results

  record(outcome) {
    if (!this.results[this.i]) this.results[this.i] = { item: this.items[this.i], outcome };
    this.renderScore();
  },

  renderScore() {
    const solved = this.results.filter((r) => r && r.outcome === 'solved').length;
    const partial = this.results.filter((r) => r && r.outcome === 'partial').length;
    $('pxScore').textContent = `✓ ${solved}  ·  ≈ ${partial}`;
  },

  next() {
    this.i++;
    this.show();
  },

  renderSummary() {
    this.cur = null;
    $('pxNav').classList.add('hidden');
    const res = this.results.filter(Boolean);
    const score = res.reduce((s, r) => s + (r.outcome === 'solved' ? 1 : r.outcome === 'partial' ? 0.5 : 0), 0);
    const byPattern = new Map();
    for (const r of res) {
      const k = r.item.m.pattern;
      if (!byPattern.has(k)) byPattern.set(k, { n: 0, score: 0 });
      const e = byPattern.get(k);
      e.n++;
      e.score += r.outcome === 'solved' ? 1 : r.outcome === 'partial' ? 0.5 : 0;
    }
    const weakest = [...byPattern.entries()].filter(([, e]) => e.n >= 2).sort((a, b) => a[1].score / a[1].n - b[1].score / b[1].n)[0];
    $('pxBoard').innerHTML = `<div class="px-done"><div class="px-big">${Math.round((score / Math.max(1, res.length)) * 100)}%</div><div>${score} of ${res.length} points</div></div>`;
    $('pxTurn').textContent = '';
    this.setPrompt(`
      <div class="px-type">Session complete</div>
      <p class="px-task">${this.mode === 'spar'
        ? '✓ won (or held a draw from a worse position) = 1 point, ≈ a draw or stopped while still OK = ½.'
        : '✓ solved first try = 1 point, ≈ with a hint or a retry = ½.'}</p>
      <table class="class-table">${[...byPattern.entries()].map(([k, e]) => `<tr><td>${escapeHtml(PATTERNS[k].label)}</td><td class="n">${e.score}/${e.n}</td></tr>`).join('')}</table>
      ${weakest && weakest[1].score / weakest[1].n < 0.75 ? `<p class="px-hint">Your weakest here: <b>${escapeHtml(PATTERNS[weakest[0]].label)}</b>. ${escapeHtml(PATTERNS[weakest[0]].fix)}</p>` : ''}
      <div class="px-actions"><button class="btn primary" id="pxAgain">Practice again (new positions)</button><button class="btn small" id="pxDone">Close</button></div>`);
    $('pxAgain').onclick = () => this.start(this.filter, this.mode);
    $('pxDone').onclick = () => this.close();
  },

  renderEmpty(skipped) {
    this.cur = null;
    $('pxNav').classList.add('hidden');
    $('pxBoard').innerHTML = '';
    $('pxTurn').textContent = '';
    this.setPrompt(`<p class="px-task">${skipped ? `All ${skipped} of these mistakes came from positions that were already lost, or where several moves were about equally good. That makes them habits rather than puzzles: read the advice on the habit card.` : 'Analyze some games first, then come back here.'}</p>
      <div class="px-actions"><button class="btn small" id="pxDone">Close</button></div>`);
    $('pxDone').onclick = () => this.close();
  },

  // ----------------------------------------------------------------- wiring

  wire() {
    $('pxClose').addEventListener('click', () => this.close());
    $('practiceBtn').addEventListener('click', () => this.start($('pxFilter').value, $('pxMode').value));
    attachBoardInput($('pxBoard'), this);
    $('pxPrevEx').addEventListener('click', () => this.go(-1));
    $('pxNextEx').addEventListener('click', () => this.go(1));
    $('pxFirst').addEventListener('click', () => this.step('first'));
    $('pxBack').addEventListener('click', () => this.step('prev'));
    $('pxFwd').addEventListener('click', () => this.step('next'));
    $('pxLast').addEventListener('click', () => this.step('last'));
    $('pxMoves').addEventListener('click', (e) => {
      const b = e.target.closest('.px-mv');
      if (!b || !this.cur || this.busy) return;
      this.cur.view = Number(b.dataset.k);
      this.selected = null;
      this.drawBoard();
    });
    document.addEventListener('keydown', (e) => {
      if ($('practice').classList.contains('hidden')) return;
      if (e.target.matches('input, textarea, select')) return;
      const steps = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', Home: 'first', End: 'last' };
      const c = this.cur;
      if (e.key === 'Escape') this.close();
      else if (steps[e.key]) { e.preventDefault(); this.step(steps[e.key]); }
      else if (e.key === 'n') this.go(1);
      else if (e.key === 'p') this.go(-1);
      else if (e.key === 'h' && c && !c.done) this.hint();
      else if (e.key === 's' && c && !c.done && !this.busy) this.reveal();
      else if (e.key === 'Enter' && c && c.done) { e.preventDefault(); this.next(); }
    });
  },

  // What the shared board input needs to know (see attachBoardInput).
  boardState() {
    const c = this.cur;
    return c && { fen: c.fen, orient: c.orient, side: c.side, canMove: !c.done && c.type !== 'choice' && !this.busy && this.live() };
  },

  // Called by the dashboard so the practice panel shows what can be practiced.
  updatePanel(mistakes) {
    const usable = mistakes.filter((m) => !practiceReason(m));
    const skipped = mistakes.length - usable.length;
    $('pxInfo').textContent = mistakes.length
      ? `${usable.length} of your ${mistakes.length} mistakes can be practiced on the board. ` +
        (skipped ? `${skipped} can't: the position was already lost, or several moves were about equally good. Those are habits, covered in the cards above. ` : '') +
        'Every session picks new positions and new exercise types.'
      : 'Analyze some games first.';
    const sel = $('pxFilter');
    const cur = sel.value;
    const patterns = PATTERN_ORDER.filter((p) => usable.some((m) => m.pattern === p));
    sel.innerHTML = '<option value="">Mixed: all patterns</option>' +
      patterns.map((p) => `<option value="${p}">${escapeHtml(PATTERNS[p].label)} (${usable.filter((m) => m.pattern === p).length})</option>`).join('');
    sel.value = patterns.includes(cur) ? cur : '';
    $('practiceBtn').disabled = usable.length === 0;
  },
};
