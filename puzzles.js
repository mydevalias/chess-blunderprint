/* Puzzles from the Lichess puzzle database (CC0), split by rating into puzzles/0500.json …
 * puzzles/2700.json (built by tools/build-puzzles.js). Only the band you need is downloaded.
 *
 * Each puzzle is [id, fen, moves, rating, themes]. The FEN is the position before the
 * opponent's move; the first move is played for you, then you find the rest.
 * Your puzzle rating, streak and the puzzles you have seen are kept in localStorage.
 * Uses helpers from app.js and practice.js: renderBoard, uciToMove, attachBoardInput, moveLabel.
 */
'use strict';

// Must match GROUPS in tools/build-puzzles.js.
const PUZZLE_GROUPS = {
  mate: { label: 'Mates', themes: ['mate', 'mateIn1', 'mateIn2', 'mateIn3', 'mateIn4', 'mateIn5'] },
  fork: { label: 'Forks', themes: ['fork'] },
  pin: { label: 'Pins and skewers', themes: ['pin', 'skewer'] },
  hanging: { label: 'Loose and trapped pieces', themes: ['hangingPiece', 'trappedPiece'] },
  discovered: { label: 'Discovered attacks', themes: ['discoveredAttack', 'doubleCheck'] },
  defender: { label: 'Removing the defender', themes: ['capturingDefender', 'deflection', 'attraction', 'interference'] },
  backrank: { label: 'Back-rank mates', themes: ['backRankMate'] },
  promotion: { label: 'Pawn promotion', themes: ['promotion', 'advancedPawn', 'underPromotion'] },
  defense: { label: 'Defending', themes: ['defensiveMove'] },
  king: { label: 'Attacking the king', themes: ['exposedKing', 'kingsideAttack'] },
  endgame: { label: 'Endgames', themes: ['endgame'] },
  sacrifice: { label: 'Sacrifices', themes: ['sacrifice'] },
};

// Your mistake patterns, and the puzzle themes that train the same thing.
const PATTERN_TO_GROUPS = {
  'walked-into-mate': ['mate', 'backrank'],
  'back-rank': ['backrank'],
  'missed-mate': ['mate'],
  'allowed-fork': ['fork'],
  'ignored-threat': ['hanging', 'defense'],
  'moved-into-attack': ['hanging', 'fork'],
  'removed-defender': ['defender'],
  'allowed-pin': ['pin'],
  'greedy-capture': ['defense', 'hanging'],
  'missed-tactic': ['fork', 'pin', 'discovered', 'hanging'],
  'allowed-promotion': ['promotion'],
  'missed-promotion': ['promotion'],
  'king-shelter': ['king'],
  'king-walk': ['king'],
};

// Readable names for the themes shown after a puzzle.
const THEME_NAMES = {
  mate: 'mate', mateIn1: 'mate in 1', mateIn2: 'mate in 2', mateIn3: 'mate in 3', mateIn4: 'mate in 4', mateIn5: 'mate in 5',
  fork: 'fork', pin: 'pin', skewer: 'skewer', hangingPiece: 'loose piece', trappedPiece: 'trapped piece',
  discoveredAttack: 'discovered attack', doubleCheck: 'double check', capturingDefender: 'remove the defender',
  deflection: 'deflection', attraction: 'attraction', interference: 'interference', backRankMate: 'back-rank mate',
  promotion: 'promotion', advancedPawn: 'advanced pawn', underPromotion: 'underpromotion', defensiveMove: 'defensive move',
  exposedKing: 'exposed king', kingsideAttack: 'kingside attack', queensideAttack: 'queenside attack', endgame: 'endgame',
  sacrifice: 'sacrifice', quietMove: 'quiet move', zugzwang: 'zugzwang', intermezzo: 'in-between move',
  clearance: 'clearance', xRayAttack: 'x-ray', smotheredMate: 'smothered mate', opening: 'opening', middlegame: 'middlegame',
};

const PZ_MIN = 500;
const PZ_MAX = 2700;
const PZ_STORE = 'bp:puzzles';

const Puzzles = {
  stats: null,        // { rating, games, solved, streak, best, seen: [] }
  bands: new Map(),   // band -> puzzle list (downloaded on demand)
  cur: null,
  selected: null,
  weakGroups: [],
  session: { solved: 0, failed: 0 },
  defaultRating: null,

  load() {
    try { this.stats = JSON.parse(localStorage.getItem(PZ_STORE)); } catch (e) { this.stats = null; }
    if (!this.stats) this.stats = { rating: null, games: 0, solved: 0, streak: 0, best: 0, seen: [] };
  },

  save() {
    this.stats.seen = this.stats.seen.slice(-3000);
    try { localStorage.setItem(PZ_STORE, JSON.stringify(this.stats)); } catch (e) { /* private mode */ }
  },

  rating() { return this.stats.rating || this.defaultRating || 1200; },

  // ----------------------------------------------------------------- settings panel

  // Called by the dashboard with your mistakes and games, for "your weak spots" and a starting rating.
  updatePanel(mistakes, records) {
    const elos = (records || []).map((r) => Number(pgnHeader(r.pgn || '', r.meta.color === 'w' ? 'WhiteElo' : 'BlackElo'))).filter(Boolean);
    if (elos.length) this.defaultRating = Math.round(elos.slice(0, 20).reduce((a, b) => a + b, 0) / Math.min(20, elos.length) / 50) * 50;
    const weight = {};
    for (const m of mistakes || []) {
      for (const g of PATTERN_TO_GROUPS[m.pattern] || []) weight[g] = (weight[g] || 0) + m.drop;
    }
    this.weakGroups = Object.entries(weight).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([g]) => g);
    this.renderPanel();
  },

  renderPanel() {
    const sel = $('pzTheme');
    const cur = sel.value || (this.weakGroups.length ? 'weak' : '');
    sel.innerHTML = '<option value="">Mixed</option>' +
      (this.weakGroups.length ? `<option value="weak">Your weak spots: ${escapeHtml(this.weakGroups.map((g) => PUZZLE_GROUPS[g].label.toLowerCase()).join(', '))}</option>` : '') +
      Object.entries(PUZZLE_GROUPS).map(([k, g]) => `<option value="${k}">${escapeHtml(g.label)}</option>`).join('');
    sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
    if (document.activeElement !== $('pzRating')) $('pzRating').value = this.rating();
    const s = this.stats;
    $('pzInfo').innerHTML = s.games
      ? `${s.games} puzzles played, ${s.solved} solved (${Math.round((s.solved / s.games) * 100)}%). Best streak: ${s.best}.`
      : `Your puzzle rating starts at ${this.rating()}${this.stats.rating ? '' : this.defaultRating ? ' (from your games)' : ''} and moves up and down as you solve. ` +
        (this.weakGroups.length ? '"Your weak spots" picks themes from the mistakes in your analysis.' : 'Analyze your games first to get puzzles for your weak spots.');
  },

  // ----------------------------------------------------------------- picking a puzzle

  async band(b) {
    if (!this.bands.has(b)) {
      const res = await fetch('puzzles/' + String(b).padStart(4, '0') + '.json');
      if (!res.ok) throw new Error('Could not load puzzles (' + res.status + ').');
      this.bands.set(b, await res.json());
    }
    return this.bands.get(b);
  },

  themesWanted() {
    const v = $('pzTheme').value;
    const groups = v === 'weak' ? this.weakGroups : v ? [v] : [];
    return groups.flatMap((g) => PUZZLE_GROUPS[g].themes);
  },

  async pick() {
    const target = this.rating() + Number($('pzLevel').value || 0);
    const home = Math.min(PZ_MAX, Math.max(PZ_MIN, Math.floor(target / 100) * 100));
    const wanted = this.themesWanted();
    const seen = new Set(this.stats.seen);
    const fits = (p) => !wanted.length || p[4].split(' ').some((t) => wanted.includes(t));
    // Look in your band first, then the ones next to it.
    for (const ignoreSeen of [false, true]) {
      for (const off of [0, 100, -100, 200, -200, 300, -300, 500, -500]) {
        const b = home + off;
        if (b < PZ_MIN || b > PZ_MAX) continue;
        const list = (await this.band(b)).filter((p) => fits(p) && (ignoreSeen || !seen.has(p[0])));
        if (!list.length) continue;
        list.sort((x, y) => Math.abs(x[3] - target) - Math.abs(y[3] - target));
        return list[Math.floor(Math.random() * Math.min(12, list.length))];
      }
    }
    return null;
  },

  // ----------------------------------------------------------------- one puzzle

  async start() {
    this.session = { solved: 0, failed: 0 };
    $('puzzle').classList.remove('hidden');
    document.body.classList.add('no-scroll');
    this.next();
  },

  close() {
    $('puzzle').classList.add('hidden');
    document.body.classList.remove('no-scroll');
    this.cur = null;
    this.renderPanel();
  },

  async next() {
    this.cur = null;
    this.selected = null;
    $('pzPrompt').innerHTML = '<p class="hint">Loading a puzzle…</p>';
    let p;
    try { p = await this.pick(); } catch (e) {
      $('pzPrompt').innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
      return;
    }
    if (!p) { $('pzPrompt').innerHTML = '<p class="hint">No puzzle found for these settings.</p>'; return; }
    const [id, fen, moves, rating, themes] = p;
    const chess = new Chess(fen);
    const first = chess.move(uciToMove(moves.split(' ')[0]));
    const side = chess.turn();
    this.cur = {
      id, rating, themes: themes.split(' '),
      moves: moves.split(' '),
      step: 1,                  // index of the next move in `moves`
      fen: chess.fen(),
      side, orient: side,
      history: [{ fen, uci: null, label: null, kind: 'game' }],
      view: 0,
      failed: false, hinted: false, done: false,
      marks: [], arrows: [], arrowsAt: null,
      feedback: '',
      ratingBefore: this.rating(),
    };
    this.renderTop();
    this.drawBoard();
    this.renderPrompt();
    // The opponent's move, played after a short pause so you can see it happen.
    await sleep(450);
    if (!this.cur || this.cur.id !== id) return;
    this.cur.history.push({ fen: chess.fen(), uci: first.from + first.to, label: moveLabel(fen, first.san), kind: 'reply' });
    this.cur.view = 1;
    this.cur.startIdx = 1;
    this.drawBoard();
    this.renderPrompt();
  },

  live() { return this.cur && this.cur.view === this.cur.history.length - 1; },

  boardState() {
    const c = this.cur;
    return c && { fen: c.fen, orient: c.orient, side: c.side, canMove: !c.done && c.history.length > 1 && this.live() };
  },

  onSquare(sq) {
    const c = this.cur;
    if (!c || c.done || c.history.length < 2) return;
    if (!this.live()) { this.step('last'); return; }
    const chess = new Chess(c.fen);
    if (this.selected) {
      const mv = chess.moves({ square: this.selected, verbose: true }).find((x) => x.to === sq);
      if (mv) {
        const want = c.moves[c.step];
        let promo = '';
        if (mv.promotion) promo = want && want.slice(0, 4) === mv.from + mv.to && want[4] ? want[4] : 'q';
        this.selected = null;
        this.play(mv.from + mv.to + promo);
        return;
      }
    }
    const p = chess.get(sq);
    this.selected = p && p.color === c.side ? sq : null;
    this.drawBoard();
  },

  async play(uci) {
    const c = this.cur;
    const chess = new Chess(c.fen);
    const before = c.fen;
    const r = chess.move(uciToMove(uci));
    if (!r) return;
    const want = c.moves[c.step];
    // Any mate counts, as on Lichess; otherwise it has to be the solution move.
    const right = uci === want || (uci.slice(0, 4) === want.slice(0, 4) && !want[4]) || chess.in_checkmate();
    if (!right) {
      c.marks = [{ sq: r.from, color: 'red' }, { sq: r.to, color: 'red' }];
      if (!c.failed) { c.failed = true; this.finishRating(0); }
      c.feedback = `<div class="px-fb bad">✗ ${escapeHtml(r.san)} is not it. Try again, or show the solution.</div>`;
      this.drawBoard();
      this.renderPrompt();
      setTimeout(() => { if (this.cur === c && c.marks.length && c.marks[0].color === 'red') { c.marks = []; this.drawBoard(); } }, 900);
      return;
    }
    c.marks = [];
    c.history.push({ fen: chess.fen(), uci: r.from + r.to, label: moveLabel(before, r.san), kind: 'you' });
    c.view = c.history.length - 1;
    c.fen = chess.fen();
    c.step++;
    if (c.step >= c.moves.length || chess.in_checkmate()) return this.solved();
    c.feedback = `<div class="px-fb good">✓ ${escapeHtml(r.san)}. Keep going.</div>`;
    this.drawBoard();
    this.renderPrompt();
    await sleep(350);
    if (this.cur !== c) return;
    const b2 = c.fen;
    const reply = chess.move(uciToMove(c.moves[c.step]));
    c.history.push({ fen: chess.fen(), uci: reply.from + reply.to, label: moveLabel(b2, reply.san), kind: 'reply' });
    c.view = c.history.length - 1;
    c.fen = chess.fen();
    c.step++;
    this.drawBoard();
  },

  solved() {
    const c = this.cur;
    c.done = true;
    if (!c.failed) this.finishRating(c.hinted ? null : 1);
    const delta = this.rating() - c.ratingBefore;
    c.feedback = c.failed
      ? '<div class="px-fb neutral">Solved, after a wrong move. It counts as a miss.</div>'
      : c.hinted
        ? '<div class="px-fb good">✓ Solved with a hint. Your rating stays the same.</div>'
        : `<div class="px-fb good">✓ Solved! ${delta >= 0 ? '+' : ''}${delta}</div>`;
    this.drawBoard();
    this.renderPrompt();
  },

  // score: 1 solved, 0 failed, null solved with a hint (no rating change).
  finishRating(score) {
    const s = this.stats;
    const c = this.cur;
    if (s.rating === null) s.rating = this.rating();
    s.games++;
    s.seen.push(c.id);
    if (score === 1) {
      s.solved++;
      s.streak++;
      s.best = Math.max(s.best, s.streak);
      this.session.solved++;
    } else if (score === 0) {
      s.streak = 0;
      this.session.failed++;
    } else {
      s.solved++;
      this.session.solved++;
    }
    if (score !== null) {
      const k = s.games <= 20 ? 40 : 20;
      const expected = 1 / (1 + Math.pow(10, (c.rating - s.rating) / 400));
      s.rating = Math.round(Math.min(3000, Math.max(400, s.rating + k * (score - expected))));
    }
    this.save();
    this.renderTop();
  },

  hint() {
    const c = this.cur;
    if (!c || c.done || !this.live() || c.history.length < 2) return;
    c.hinted = true;
    c.marks = [{ sq: c.moves[c.step].slice(0, 2), color: 'blue-hl' }];
    this.drawBoard();
    this.renderPrompt();
  },

  reveal() {
    const c = this.cur;
    if (!c || c.done || c.history.length < 2) return;
    if (!c.failed) { c.failed = true; this.finishRating(0); }
    c.done = true;
    c.view = c.history.length - 1;
    c.marks = [];
    c.arrows = [{ uci: c.moves[c.step], color: 'green' }];
    c.arrowsAt = c.view;
    const chess = new Chess(c.fen);
    for (const uci of c.moves.slice(c.step)) {
      const before = chess.fen();
      const r = chess.move(uciToMove(uci));
      if (!r) break;
      c.history.push({ fen: chess.fen(), uci: r.from + r.to, label: moveLabel(before, r.san), kind: 'solution' });
    }
    c.feedback = '<div class="px-fb neutral">The solution is the purple arrow. Press ▶ to play through it.</div>';
    this.drawBoard();
    this.renderPrompt();
  },

  step(where) {
    const c = this.cur;
    if (!c) return;
    const last = c.history.length - 1;
    const to = { first: 0, prev: c.view - 1, next: c.view + 1, last }[where];
    if (to === undefined || to < 0 || to > last || to === c.view) return;
    c.view = to;
    this.selected = null;
    this.drawBoard();
  },

  // ----------------------------------------------------------------- drawing

  renderTop() {
    const s = this.stats;
    $('pzRatingPill').textContent = 'Rating ' + this.rating();
    $('pzStreak').textContent = 'Streak ' + s.streak;
    const level = $('pzLevel').selectedOptions[0].textContent;
    const theme = $('pzTheme').selectedOptions[0] ? $('pzTheme').selectedOptions[0].textContent : 'Mixed';
    $('pzSub').textContent = `${level} · ${theme} · this session: ${this.session.solved} solved, ${this.session.failed} missed`;
  },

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
    renderBoard(fen, arrowsHere ? c.arrows : [], hl, c.orient, $('pzBoard'));
    const who = c.side === 'w' ? 'White' : 'Black';
    $('pzTurn').textContent = c.history.length < 2 ? 'Your opponent is about to move…'
      : !live && !c.done ? 'An earlier position. Press ▶ or click the board to come back.'
      : c.done ? '' : `You play ${who}. Find the best move.`;
    let html = '';
    c.history.forEach((x, k) => {
      if (x.label) html += `<button class="px-mv k-${x.kind}${k === c.view ? ' cur' : ''}" data-k="${k}">${escapeHtml(x.label)}</button>`;
    });
    $('pzMoves').innerHTML = html;
    $('pzFirst').disabled = $('pzBack').disabled = c.view === 0;
    $('pzFwd').disabled = $('pzLast').disabled = c.view === last;
  },

  renderPrompt() {
    const c = this.cur;
    if (!c) return;
    const who = c.side === 'w' ? 'White' : 'Black';
    const mateIn = c.themes.find((t) => /^mateIn\d$/.test(t));
    let html = `<div class="px-type">Puzzle</div><p class="px-task">${who} to move. ${mateIn ? '<b>Mate in ' + mateIn.slice(6) + '.</b>' : '<b>Find the best move.</b>'}</p>`;
    html += c.feedback || '';
    if (!c.done) {
      html += `<div class="px-actions">
        <button class="btn small" id="pzHint"${c.hinted ? ' disabled' : ''}>Hint</button>
        <button class="btn small" id="pzShow">Show solution</button>
        <button class="btn small" id="pzSkip">Skip</button></div>`;
      if (c.hinted) html += '<p class="px-hint">Hint: move the highlighted piece.</p>';
    } else {
      const names = [...new Set(c.themes.map((t) => THEME_NAMES[t]).filter(Boolean))];
      html += `<p class="px-learn">Puzzle rating <b>${c.rating}</b>${names.length ? ' · ' + escapeHtml(names.join(', ')) : ''}</p>
        <div class="px-actions"><button class="btn primary" id="pzNext">Next puzzle →</button></div>
        <p class="hint px-keys">◀ ▶ replay the moves · <a href="https://lichess.org/training/${encodeURIComponent(c.id)}" target="_blank" rel="noopener">puzzle ${escapeHtml(c.id)} on lichess.org</a></p>`;
    }
    $('pzPrompt').innerHTML = html;
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    on('pzHint', () => this.hint());
    on('pzShow', () => this.reveal());
    on('pzSkip', () => this.next());
    on('pzNext', () => this.next());
  },

  // ----------------------------------------------------------------- wiring

  wire() {
    this.load();
    this.renderPanel();
    $('pzStart').addEventListener('click', () => this.start());
    $('pzClose').addEventListener('click', () => this.close());
    $('pzRating').addEventListener('change', (e) => {
      const v = Math.round(Number(e.target.value));
      if (v >= 400 && v <= 3000) { this.stats.rating = v; this.save(); }
      this.renderPanel();
    });
    attachBoardInput($('pzBoard'), this);
    $('pzFirst').addEventListener('click', () => this.step('first'));
    $('pzBack').addEventListener('click', () => this.step('prev'));
    $('pzFwd').addEventListener('click', () => this.step('next'));
    $('pzLast').addEventListener('click', () => this.step('last'));
    $('pzMoves').addEventListener('click', (e) => {
      const b = e.target.closest('.px-mv');
      if (!b || !this.cur) return;
      this.cur.view = Number(b.dataset.k);
      this.selected = null;
      this.drawBoard();
    });
    document.addEventListener('keydown', (e) => {
      if ($('puzzle').classList.contains('hidden')) return;
      if (e.target.matches('input, textarea, select')) return;
      const steps = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', Home: 'first', End: 'last' };
      const c = this.cur;
      if (e.key === 'Escape') this.close();
      else if (steps[e.key]) { e.preventDefault(); this.step(steps[e.key]); }
      else if (e.key === 'h') this.hint();
      else if (e.key === 's') this.reveal();
      else if ((e.key === 'Enter' || e.key === 'n') && c && c.done) { e.preventDefault(); this.next(); }
    });
  },
};
