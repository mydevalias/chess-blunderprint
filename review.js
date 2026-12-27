/* Game review: step through a stored game move by move, with an eval bar, an eval graph,
 * every move classified and the engine's better move drawn on the board.
 * Uses helpers from app.js (renderBoard, winPercent, moveAccuracy, positionsOf, ...).
 */
'use strict';

const CLASSES = {
  book:       { label: 'Book',       icon: '≡',  cls: 'c-book' },
  best:       { label: 'Best',       icon: '★',  cls: 'c-best' },
  excellent:  { label: 'Excellent',  icon: '!',  cls: 'c-excellent' },
  good:       { label: 'Good',       icon: '✓',  cls: 'c-good' },
  inaccuracy: { label: 'Inaccuracy', icon: '?!', cls: 'c-inaccuracy' },
  mistake:    { label: 'Mistake',    icon: '?',  cls: 'c-mistake' },
  miss:       { label: 'Miss',       icon: '✕',  cls: 'c-miss' },
  blunder:    { label: 'Blunder',    icon: '??', cls: 'c-blunder' },
};
const CLASS_ORDER = ['best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];

const Review = {
  rec: null,
  moves: [],
  fens: [],
  plies: [],        // per move: { san, from, to, mover, cls, drop, bestSan, bestUci, ... }
  idx: 0,           // position shown: 0 = start, n = after n moves
  flipped: false,
  showEngine: true,
  variation: null,  // { base, fens, sans, moves, at }

  open(rec, idx) {
    if (!rec.positions) {
      alert('This game was stored by an older version. Clear the cache or analyze it again to review it.');
      return;
    }
    this.rec = rec;
    const { moves, fens } = positionsOf(rec.pgn);
    this.moves = moves;
    this.fens = fens;
    this.plies = moves.map((mv, k) => this.classify(mv, k));
    this.smart = new Map(enrichRecord(rec).mistakes.map((m) => [m.ply, m]));
    this.idx = Math.max(0, Math.min(fens.length - 1, idx || 0));
    this.flipped = false;
    this.variation = null;
    this.renderStatic();
    this.render();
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
  povMate(pos, side) { return pos.mate === null ? null : side === 'w' ? pos.mate : -pos.mate; },

  classify(mv, k) {
    const mover = this.fens[k].split(' ')[1];
    const before = this.rec.positions[k];
    const after = this.rec.positions[k + 1];
    const base = { san: mv.san, from: mv.from, to: mv.to, mover, moveNo: Math.floor(k / 2) + 1 };
    if (k < SKIP_PLIES || !before || !after) return { ...base, cls: 'book', drop: 0 };

    const winBefore = winPercent(this.povCp(before, mover));
    const winAfter = winPercent(this.povCp(after, mover));
    const playedBest = before.best && before.best.slice(0, 4) === mv.from + mv.to;
    const drop = playedBest ? 0 : Math.max(0, winBefore - winAfter);
    const hadMate = (this.povMate(before, mover) || 0) > 0;
    const keptMate = (this.povMate(after, mover) || 0) > 0;

    let cls;
    if (playedBest) cls = 'best';
    else if (hadMate && !keptMate && drop >= 10) cls = 'miss';
    else if (drop > 25) cls = 'blunder';
    else if (drop >= 15) cls = 'mistake';
    else if (drop >= 10) cls = 'inaccuracy';
    else if (drop >= 5) cls = 'good';
    else if (drop >= 2) cls = 'excellent';
    else cls = 'best';

    return {
      ...base, cls, drop, winBefore, winAfter,
      bestUci: before.best,
      bestSan: before.best ? uciToSan(this.fens[k], before.best) : '',
      bestPv: before.pv || [],
    };
  },

  sideStats(side) {
    const list = this.plies.filter((p) => p.mover === side);
    const counts = {};
    CLASS_ORDER.forEach((c) => { counts[c] = 0; });
    list.forEach((p) => { counts[p.cls]++; });
    const scored = list.filter((p) => p.cls !== 'book');
    const acc = scored.length ? scored.reduce((s, p) => s + moveAccuracy(p.drop), 0) / scored.length : null;
    return { counts, acc };
  },

  // Header, accuracy table and graph: these only change when a new game is opened.
  renderStatic() {
    const m = this.rec.meta;
    const white = m.color === 'w' ? m.player : m.opponent;
    const black = m.color === 'w' ? m.opponent : m.player;
    const resultText = m.result === 'draw' ? '½–½' : (m.result === 'win') === (m.color === 'w') ? '1–0' : '0–1';
    $('rvTitle').innerHTML = `${escapeHtml(white)} <span class="vs">vs</span> ${escapeHtml(black)} <span class="rv-result">${resultText}</span>`;
    $('rvSub').innerHTML = [
      m.eco ? escapeHtml(m.eco + ' ' + m.opening) : escapeHtml(m.opening),
      escapeHtml(m.timeClass),
      m.endTime ? new Date(m.endTime * 1000).toLocaleDateString() : '',
      'depth ' + this.rec.depth,
      /^https?:/.test(m.url) ? `<a href="${escapeHtml(m.url)}" target="_blank" rel="noopener">Chess.com ↗</a>` : '',
    ].filter(Boolean).join(' · ');

    const w = this.sideStats('w');
    const b = this.sideStats('b');
    const fmtAcc = (a) => (a === null ? '–' : a.toFixed(1));
    $('rvStats').innerHTML = `
      <div class="acc-row">
        <div class="acc-box white"><span>${escapeHtml(white)}</span><b>${fmtAcc(w.acc)}</b></div>
        <div class="acc-label">Accuracy</div>
        <div class="acc-box black"><span>${escapeHtml(black)}</span><b>${fmtAcc(b.acc)}</b></div>
      </div>
      <table class="class-table">${CLASS_ORDER.map((c) => `
        <tr><td class="n">${w.counts[c]}</td><td><span class="cicon ${CLASSES[c].cls}">${CLASSES[c].icon}</span> ${CLASSES[c].label}</td><td class="n">${b.counts[c]}</td></tr>`).join('')}
      </table>`;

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
      if (!['inaccuracy', 'mistake', 'miss', 'blunder'].includes(p.cls)) return '';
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
    for (let k = 0; k < this.plies.length; k += 2) {
      const cell = (j) => {
        const p = this.plies[j];
        if (!p) return '<span class="mv empty"></span>';
        const c = CLASSES[p.cls];
        return `<button class="mv" data-ply="${j + 1}"><span class="cicon ${c.cls}" title="${c.label}">${c.icon}</span>${escapeHtml(p.san)}</button>`;
      };
      const startsBlack = this.fens[0].split(' ')[1] === 'b';
      html += `<div class="mv-row"><span class="mv-no">${Math.floor(k / 2) + 1}.</span>${startsBlack && k === 0 ? '<span class="mv empty">…</span>' + cell(0) : cell(k) + cell(k + 1)}</div>`;
    }
    $('rvMoves').innerHTML = html;
  },

  render() {
    const k = this.idx - 1;            // move that led to this position
    const ply = k >= 0 ? this.plies[k] : null;
    const orient = this.flipped ? (this.rec.meta.color === 'w' ? 'b' : 'w') : this.rec.meta.color;

    let fen, arrows = [], highlights = [], evalPos;
    if (this.variation) {
      const v = this.variation;
      fen = v.fens[v.at];
      if (v.at > 0) {
        const mv = v.moves[v.at - 1];
        highlights = [{ sq: mv.from, color: 'green' }, { sq: mv.to, color: 'green' }];
      }
      evalPos = null;
    } else {
      fen = this.fens[this.idx];
      evalPos = this.rec.positions[this.idx];
      if (ply) {
        const bad = ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(ply.cls);
        const hl = bad ? 'red' : 'green';
        highlights = [{ sq: ply.from, color: hl }, { sq: ply.to, color: hl }];
        if (ply.bestUci && ply.cls !== 'best' && ply.cls !== 'book') arrows.push({ uci: ply.bestUci, color: 'green' });
      }
      if (this.showEngine && evalPos && evalPos.best) arrows.push({ uci: evalPos.best, color: 'blue' });
    }
    renderBoard(fen, arrows, highlights, orient, $('rvBoard'));

    // eval bar (white's share at the bottom when White is at the bottom)
    if (evalPos) {
      const whiteWin = winPercent(evalPos.cp);
      $('rvBarFill').style.height = whiteWin + '%';
      const txt = evalPos.mate !== null ? '#' + Math.abs(evalPos.mate) : Math.abs(evalPos.cp) >= MATE_CP ? '#' : (Math.abs(evalPos.cp) / 100).toFixed(1);
      $('rvBarText').textContent = txt;
      $('rvBarText').className = 'bar-text ' + (evalPos.cp >= 0 ? 'for-white' : 'for-black');
    } else if (!this.variation && this.idx < SKIP_PLIES) {
      $('rvBarFill').style.height = '50%';
      $('rvBarText').textContent = '';
    }
    $('rvBar').classList.toggle('flipped', orient === 'b');

    // graph cursor
    const cur = document.getElementById('rvCursor');
    if (cur) { const cx = this.graphX(this.idx); cur.setAttribute('x1', cx); cur.setAttribute('x2', cx); }

    // move list highlight
    document.querySelectorAll('#rvMoves .mv').forEach((b) => b.classList.toggle('current', !this.variation && Number(b.dataset.ply) === this.idx));
    const curBtn = document.querySelector('#rvMoves .mv.current');
    if (curBtn) curBtn.scrollIntoView({ block: 'nearest' });

    this.renderExplain(ply);
    $('rvEngineBtn').classList.toggle('active', this.showEngine);
  },

  renderExplain(ply) {
    const el = $('rvExplain');
    if (this.variation) {
      const v = this.variation;
      el.innerHTML = `<div class="ex-head"><span class="cicon c-best">★</span> Engine line</div>
        <div class="ex-line">${this.lineHtml(v.baseFen, v.uci, v.basePly, v.at)}</div>
        <button class="btn small" id="rvExitVar">← Back to game</button>`;
      $('rvExitVar').onclick = () => { this.variation = null; this.render(); };
      this.bindLine(el);
      return;
    }
    if (!ply) {
      el.innerHTML = '<div class="ex-head">Starting position</div><p class="hint">Use ← → (or the buttons) to step through the game. Click the graph to jump.</p>';
      return;
    }
    const c = CLASSES[ply.cls];
    const name = ply.moveNo + (ply.mover === 'w' ? '. ' : '… ') + ply.san;
    const after = this.rec.positions[this.idx];
    const evalTxt = after ? formatScore({ cp: after.cp, mate: after.mate }) : '';
    const verdict = {
      book: 'a book move', best: 'the best move', excellent: 'an excellent move', good: 'a good move',
      inaccuracy: 'an inaccuracy', mistake: 'a mistake', miss: 'a missed win', blunder: 'a blunder',
    }[ply.cls];
    let html = `<div class="ex-head"><span class="cicon big ${c.cls}">${c.icon}</span> <span><b>${escapeHtml(name)}</b> is ${verdict}</span><span class="ex-eval">${escapeHtml(evalTxt)}</span></div>`;
    const who = ply.mover === this.rec.meta.color ? 'You' : 'Your opponent';
    if (ply.cls === 'book') {
      html += `<p class="hint">A normal opening move. The first 3 moves are not checked.</p>`;
    } else if (ply.cls === 'best' || ply.cls === 'excellent') {
      html += `<p class="hint">${who === 'You' ? 'You' : 'They'} found the right idea. The position is ${standing(ply.winAfter)} for ${who === 'You' ? 'you' : 'them'}.</p>`;
    } else if (ply.bestSan) {
      const lost = ply.drop >= 10 ? `${who} went from <b>${standing(ply.winBefore)}</b> to <b>${standing(ply.winAfter)}</b>.` : 'A small slip.';
      html += `<p>${lost} Better was <b class="good-move">${escapeHtml(ply.bestSan)}</b> (the green arrow).</p>`;
      const mk = this.smart && this.smart.get(this.idx - 1);
      if (mk) {
        const pat = PATTERNS[mk.pattern];
        html += `<div class="ex-why"><b>What went wrong: ${escapeHtml(pat.label)}</b>${mk.patternDetail ? ' (' + escapeHtml(mk.patternDetail) + ')' : ''}. ${escapeHtml(pat.why)}
          <div class="ex-fix"><b>Next time:</b> ${escapeHtml(pat.fix)}</div>
          ${mk.situations.length ? '<div>' + mk.situations.map((s) => '<span class="sit">' + escapeHtml(SITUATIONS[s].label) + '</span>').join('') + '</div>' : ''}</div>`;
      }
    }
    if (ply.bestPv && ply.bestPv.length && ply.cls !== 'book') {
      html += `<div class="ex-sub">What Stockfish would have played instead (click a move to see it):</div>
        <div class="ex-line">${this.lineHtml(this.fens[this.idx - 1], ply.bestPv, this.idx - 1, -1)}</div>`;
    }
    el.innerHTML = html;
    this.bindLine(el);
  },

  lineHtml(fen, pv, basePly, activeAt) {
    const c = new Chess(fen);
    const out = [];
    pv.slice(0, 8).forEach((uci, i) => {
      const r = c.move(uciToMove(uci));
      if (!r) return;
      const ply = basePly + i;
      const num = Math.floor(ply / 2) + 1;
      const prefix = ply % 2 === 0 ? num + '. ' : i === 0 ? num + '… ' : '';
      out.push(`${prefix}<button class="pv-mv ${activeAt === i + 1 ? 'current' : ''}" data-i="${i + 1}" data-fen="${escapeHtml(fen)}" data-pv="${escapeHtml(pv.join(' '))}" data-base="${basePly}">${escapeHtml(r.san)}</button>`);
    });
    return out.join(' ');
  },

  bindLine(el) {
    el.querySelectorAll('.pv-mv').forEach((b) => b.addEventListener('click', () => {
      this.enterVariation(b.dataset.fen, b.dataset.pv.split(' '), Number(b.dataset.base), Number(b.dataset.i));
    }));
  },

  enterVariation(baseFen, uci, basePly, at) {
    const c = new Chess(baseFen);
    const fens = [baseFen];
    const moves = [];
    for (const u of uci.slice(0, 8)) {
      const r = c.move(uciToMove(u));
      if (!r) break;
      moves.push(r);
      fens.push(c.fen());
    }
    this.variation = { baseFen, uci, basePly, fens, moves, at: Math.min(at, fens.length - 1) };
    this.render();
  },

  go(idx) {
    if (this.variation) {
      const v = this.variation;
      if (idx === 'next') v.at = Math.min(v.fens.length - 1, v.at + 1);
      else if (idx === 'prev') { if (v.at <= 1) { this.variation = null; } else v.at--; }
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
    const bad = (p) => ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(p.cls) && p.mover === this.rec.meta.color;
    this.variation = null;
    if (dir > 0) {
      for (let k = this.idx; k < this.plies.length; k++) if (bad(this.plies[k])) return this.go(k + 1);
    } else {
      for (let k = this.idx - 2; k >= 0; k--) if (bad(this.plies[k])) return this.go(k + 1);
    }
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
    $('rvMoves').addEventListener('click', (e) => {
      const b = e.target.closest('.mv[data-ply]');
      if (b) { this.variation = null; this.go(Number(b.dataset.ply)); }
    });
    $('rvGraph').addEventListener('click', (e) => {
      const rect = $('rvGraph').getBoundingClientRect();
      const frac = (e.clientX - rect.left) / rect.width;
      this.variation = null;
      this.go(Math.round(frac * (this.fens.length - 1)));
    });
    document.addEventListener('keydown', (e) => {
      if (!this.rec || $('review').classList.contains('hidden')) return;
      if (e.target.matches('input, textarea, select')) return;
      const keys = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', Home: 'first', End: 'last' };
      if (keys[e.key]) { e.preventDefault(); this.go(keys[e.key]); }
      else if (e.key === 'Escape') this.close();
      else if (e.key === 'f') { this.flipped = !this.flipped; this.render(); }
    });
  },
};
