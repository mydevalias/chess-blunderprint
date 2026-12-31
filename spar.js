/* Play it out vs Maia: replay a mistake position as a real game.
 *
 * You start from the position before your mistake and play on. Your opponent is Maia-3, a
 * model of how humans of a given rating move. Its reply is drawn from its predicted move
 * probabilities (rare moves left out), so it plays a different, human-like game every time,
 * mistakes included. Stockfish grades each of your moves and keeps the score.
 *
 * The game ends at checkmate or a draw, when Stockfish sees a decisive (non-mate) edge for a
 * few turns in a row after a minimum number of moves, after SPAR_MAX_PLIES, or when you stop.
 * A forced mate on the board is never called early: you have to deliver it (or avoid it). The result is graded against a goal
 * that depends on how the position stood: win it, keep the edge, or hold it.
 *
 * Runs inside the practice board (practice.js): an exercise of type 'spar'. Practice calls
 * sparInit, sparMove, sparHint and renderSpar for it.
 */
'use strict';

const SPAR_DECISIVE = 900;    // centipawns from your side: about a rook up
const SPAR_CALL_AFTER = 3;    // turns in a row at a decisive edge before Stockfish calls the game
const SPAR_MIN_MOVES = 8;     // ... and never before this many of your moves
const SPAR_MAX_PLIES = 120;   // 60 moves each, then the result is read from the evaluation
const SPAR_MIN_P = 0.02;      // Maia moves rarer than this are never picked

function sparGoal(win) {
  if (win >= 75) return { key: 'win', text: 'win the game', why: 'You were winning here.' };
  if (win >= 45) return { key: 'edge', text: 'don\'t lose, and win if you can', why: 'The position was about level or better for you.' };
  return { key: 'hold', text: 'hold it: a draw is a success', why: 'You were already worse here.' };
}

function sparTag(drop) {
  if (drop >= 20) return { mark: '??', word: 'a blunder' };
  if (drop >= 10) return { mark: '?', word: 'a mistake' };
  if (drop >= 5) return { mark: '?!', word: 'an inaccuracy' };
  return null;
}

// A move the way a human would pick it: drawn from Maia's probabilities, ignoring rare moves.
function sampleMaiaMove(moves) {
  const all = [...moves.entries()].sort((a, b) => b[1] - a[1]);
  const list = all.filter(([, p]) => p >= SPAR_MIN_P);
  if (!list.length) return all[0] || null;
  const total = list.reduce((s, [, p]) => s + p, 0);
  let r = Math.random() * total;
  for (const e of list) {
    r -= e[1];
    if (r <= 0) return e;
  }
  return list[list.length - 1];
}

const clampElo = (r) => Math.max(600, Math.min(2600, Math.round(r / 100) * 100));

Object.assign(Practice, {
  // Starts a session of 'spar' items (from the dashboard) or a single one (from the review).
  sparFrom(m) {
    if (state.run) { showError('Wait for the analysis to finish (or stop it) before practicing.'); return; }
    this.filter = m.pattern;
    this.mode = 'spar';
    this.items = [{ m, type: 'spar' }];
    this.results = [];
    this.i = 0;
    $('practice').classList.remove('hidden');
    document.body.classList.add('no-scroll');
    $('pxTitle').textContent = 'Play it out vs Maia';
    $('pxSub').textContent = `Move ${m.moveNo} of your game vs ${this.opponentOf(m)}`;
    this.loadEngineThen(() => this.show());
  },

  // From a finished exercise: play the same position out.
  async sparHere() {
    const item = this.items[this.i];
    if (!item || this.busy) return;
    item.state = await this.freshState({ m: item.m, type: 'spar' });
    this.show();
  },

  async sparInit(st) {
    const m = st.item.m;
    let r = { w: 1500, b: 1500 };
    try {
      const rec = await Store.get(m.gameUrl + '#' + m.color);
      if (rec) r = Maia.ratingsOf(rec);
    } catch (e) { /* default ratings */ }
    const opp = m.color === 'w' ? 'b' : 'w';
    st.movesLeft = Infinity;
    st.spar = {
      you: clampElo(r[m.color]),
      gameOpp: clampElo(r[opp]),
      elo: clampElo(r[opp]),
      goal: sparGoal(m.winBefore),
      chess: new Chess(st.fen),   // kept for the whole game, so repetitions are detected
      started: false,
      result: null,
      takebacks: 0,
      stack: [],
      yours: [],     // { san, drop, tag, best }
      streak: 0,     // > 0: your turns in a row with a decisive edge; < 0: theirs
      note: '',
      lastMaia: null,
      error: '',
    };
  },

  sparPending(text) {
    return `<div class="px-type">Play it out vs Maia</div><p class="px-task">${escapeHtml(text)}</p>`;
  },

  async sparMove(uci) {
    const c = this.cur;
    const s = c.spar;
    if (s.result || this.busy) return;
    const fenBefore = c.fen;
    const chessLen = s.chess.history().length;
    const played = s.chess.move(uciToMove(uci));
    if (!played) return;
    this.busy = true;
    s.started = true;
    s.error = '';
    s.stack.push({ chessLen, hist: c.history.length, bestNow: c.bestNow, streak: s.streak, yours: s.yours.length, lastMaia: s.lastMaia });
    const before = c.bestNow || await scorePosition(fenBefore, this.depth(), c.side);
    this.addMove(fenBefore, played, s.chess.fen(), 'you');
    c.fen = s.chess.fen();
    c.arrows = [];
    c.marks = [];
    this.drawBoard();
    this.setPrompt(this.sparPending(`${played.san}: Stockfish is checking it…`));

    const after = await scorePosition(c.fen, this.depth(), c.side);
    if (this.cur !== c) { this.busy = false; return; }
    const drop = Math.max(0, winPercent(before.cp) - winPercent(after.cp));
    const isBest = before.bestMove && before.bestMove.slice(0, 4) === uci.slice(0, 4);
    const tag = isBest ? null : sparTag(drop);
    const best = before.bestMove ? uciToSan(fenBefore, before.bestMove) : null;
    s.yours.push({ san: played.san, label: c.history[c.history.length - 1].label, drop, tag, best });
    if (tag) c.history[c.history.length - 1].label += tag.mark;
    s.note = tag
      ? `<b>${escapeHtml(played.san)}${tag.mark}</b> was ${tag.word} (−${drop.toFixed(0)}%).` + (best ? ` Better was <b class="good-move">${escapeHtml(best)}</b>.` : '')
      : '';
    if (s.chess.game_over()) c.bestNow = after;   // the final position, for the eval line
    if (this.sparEnded(after)) { this.busy = false; return; }

    // Maia answers.
    this.setPrompt(this.sparPending(Maia.model ? 'Maia is thinking…' : 'Loading Maia (about 23 MB, only the first time)…'));
    let reply = null;
    try {
      const prior = c.history.slice(0, -1).map((h) => h.fen);
      const moves = await Maia.policy(c.fen, s.elo, s.you, prior);
      reply = sampleMaiaMove(moves);
    } catch (e) {
      this.busy = false;
      if (this.cur !== c) return;
      this.sparUndo();
      s.error = 'Maia could not load (' + escapeHtml(e.message || String(e)) + '). Check your connection and try the move again.';
      this.drawBoard();
      this.renderPrompt();
      return;
    }
    if (this.cur !== c) { this.busy = false; return; }
    let r = reply ? s.chess.move(uciToMove(reply[0])) : null;
    if (!r && after.bestMove) r = s.chess.move(uciToMove(after.bestMove));   // never expected
    if (!r) { this.busy = false; this.sparFinish('draw', 'No move for Maia.'); return; }
    this.addMove(c.fen, r, s.chess.fen(), 'reply');
    c.fen = s.chess.fen();
    c.arrows = [{ uci: r.from + r.to, color: 'amber' }];
    s.lastMaia = { san: r.san, p: reply && reply[0].slice(0, 4) === r.from + r.to ? reply[1] : null };
    this.drawBoard();
    c.bestNow = await scorePosition(c.fen, this.depth(), c.side);
    this.busy = false;
    if (this.cur !== c) return;
    if (!this.sparEnded(c.bestNow, true)) this.renderPrompt();
  },

  // Checks for the end of the game after a move. `score` is from your side.
  // yourTurn: Maia just moved, so the decisive-edge count advances.
  sparEnded(score, yourTurn) {
    const c = this.cur;
    const s = c.spar;
    const ch = s.chess;
    if (ch.in_checkmate()) {
      const youMated = ch.turn() !== c.side;
      this.sparFinish(youMated ? 'won' : 'lost', youMated ? 'Checkmate. You won.' : 'Checkmate. Maia won.');
      return true;
    }
    if (ch.in_stalemate()) { this.sparFinish('draw', 'Stalemate.'); return true; }
    if (ch.in_threefold_repetition()) { this.sparFinish('draw', 'Draw by repetition.'); return true; }
    if (ch.insufficient_material()) { this.sparFinish('draw', 'Draw: not enough material to mate.'); return true; }
    if (ch.in_draw()) { this.sparFinish('draw', 'Draw by the 50-move rule.'); return true; }
    if (!yourTurn) return false;
    const mate = score.mate !== null && score.mate !== undefined;
    if (mate) s.streak = 0;   // play mates out
    else if (score.cp >= SPAR_DECISIVE) s.streak = s.streak > 0 ? s.streak + 1 : 1;
    else if (score.cp <= -SPAR_DECISIVE) s.streak = s.streak < 0 ? s.streak - 1 : -1;
    else s.streak = 0;
    const enough = s.stack.length >= SPAR_MIN_MOVES;
    if (enough && s.streak >= SPAR_CALL_AFTER) { this.sparFinish('won', `Stockfish calls it: you are ${formatScore(score)} and Maia can't hold this.`); return true; }
    if (enough && s.streak <= -SPAR_CALL_AFTER) { this.sparFinish('lost', `Stockfish calls it: you are ${formatScore(score)}, so this is lost.`); return true; }
    if (s.stack.length * 2 >= SPAR_MAX_PLIES) { this.sparFinish('limit', `${SPAR_MAX_PLIES / 2} moves played.`); return true; }
    return false;
  },

  sparFinish(kind, how) {
    const c = this.cur;
    const s = c.spar;
    const m = c.item.m;
    s.result = { kind, how };
    c.done = true;
    const w = c.bestNow ? winPercent(c.bestNow.cp) : 50;
    let outcome;
    if (kind === 'won') outcome = 'solved';
    else if (kind === 'lost') outcome = 'missed';
    else if (kind === 'draw') outcome = s.goal.key === 'hold' ? 'solved' : 'partial';
    else outcome = w >= Math.min(85, m.winBefore) - 10 ? 'partial' : 'missed';   // stopped or out of moves
    s.result.outcome = outcome;
    this.record(outcome);
    this.drawBoard();
    this.renderPrompt();
  },

  // Takes back your last move and Maia's answer.
  sparUndo() {
    const c = this.cur;
    const s = c.spar;
    const t = s.stack.pop();
    if (!t) return;
    while (s.chess.history().length > t.chessLen) s.chess.undo();
    c.history.length = t.hist;
    c.view = c.history.length - 1;
    c.fen = s.chess.fen();
    c.bestNow = t.bestNow;
    s.streak = t.streak;
    s.yours.length = t.yours;
    s.lastMaia = t.lastMaia;
    s.result = null;
    s.note = '';
    c.done = false;
    c.arrows = [];
    c.marks = [];
    this.selected = null;
  },

  sparTakeback() {
    const c = this.cur;
    if (!c || this.busy || !c.spar.stack.length) return;
    this.sparUndo();
    c.spar.takebacks++;
    c.spar.started = c.spar.stack.length > 0;
    this.drawBoard();
    this.renderPrompt();
  },

  sparHint() {
    const c = this.cur;
    if (!c || c.done || this.busy || !c.bestNow || !c.bestNow.bestMove) return;
    if (!this.live()) this.step('last');
    c.hints++;
    c.arrows = [{ uci: c.bestNow.bestMove, color: 'green' }];
    c.arrowsAt = null;
    c.spar.note = `Stockfish suggests <b class="good-move">${escapeHtml(uciToSan(c.fen, c.bestNow.bestMove))}</b> (purple arrow).`;
    this.drawBoard();
    this.renderPrompt();
  },

  renderSpar() {
    const c = this.cur;
    const s = c.spar;
    const m = c.item.m;
    const game = `From your game vs ${escapeHtml(this.opponentOf(m))}${m.opening ? ' · ' + escapeHtml(m.opening) : ''}`;
    let html = `<div class="px-type">Play it out vs Maia</div><div class="px-game">${game}</div>`;
    if (!s.started) {
      html += `<p class="px-task">In the game you played <b>${escapeHtml(m.san)}</b> here and went from ${standing(m.winBefore)} to ${standing(m.winAfter)}.
        Now play on against Maia, which moves the way a human of the chosen rating does. ${escapeHtml(s.goal.why)} <b>Goal: ${escapeHtml(s.goal.text)}.</b></p>`;
    }
    const opts = [];
    for (let e = 600; e <= 2600; e += 100) {
      const who = e === s.gameOpp ? ' (your opponent)' : e === s.you ? ' (you)' : '';
      opts.push(`<option value="${e}"${e === s.elo ? ' selected' : ''}>${e}${who}</option>`);
    }
    html += `<label class="sp-elo">Maia plays like a <select id="spElo"${s.result ? ' disabled' : ''}>${opts.join('')}</select> player</label>`;
    if (c.bestNow) {
      const w = winPercent(c.bestNow.cp);
      html += `<div class="sp-eval"><b class="sp-score">${escapeHtml(formatScore(c.bestNow))}</b> <span>${standing(w)} for you</span> <span class="faint">Stockfish, from your side</span></div>`;
    }
    if (s.lastMaia && !s.result) {
      html += `<p class="hint sp-maia">Maia played <b>${escapeHtml(s.lastMaia.san)}</b>` +
        (s.lastMaia.p !== null ? `: ${pct(s.lastMaia.p)} of players at ${s.elo} would.` : '.') + '</p>';
    }
    if (s.error) html += `<div class="px-fb bad">${s.error}</div>`;
    if (s.note && !s.result) html += `<div class="px-fb ${s.note.startsWith('Stockfish') ? 'neutral' : 'bad'}">${s.note}</div>`;

    if (!s.result) {
      if (!s.started) html += '<p class="hint">Your move. Drag or click a piece.</p>';
      html += `<div class="px-actions">
        <button class="btn small" id="spHint" title="h">Hint</button>
        <button class="btn small" id="spBack"${s.stack.length ? '' : ' disabled'}>Take back</button>
        <button class="btn small" id="spStop"${s.started ? '' : ' disabled'}>Stop here</button>
        <button class="btn small" id="pxSkip">Skip</button>
      </div>`;
    } else {
      const r = s.result;
      const cls = r.outcome === 'solved' ? 'good' : r.outcome === 'missed' ? 'bad' : 'neutral';
      const head = {
        won: '✓ You won it.',
        lost: '✗ Maia won this one.',
        draw: s.goal.key === 'hold' ? '✓ Held: a draw.' : '≈ A draw.',
        stopped: 'Stopped.',
        limit: 'Out of moves.',
      }[r.kind];
      const tagged = s.yours.filter((y) => y.tag);
      const extras = [];
      if (c.hints) extras.push(`${c.hints} ${c.hints === 1 ? 'hint' : 'hints'}`);
      if (s.takebacks) extras.push(`${s.takebacks} ${s.takebacks === 1 ? 'takeback' : 'takebacks'}`);
      html += `<div class="px-fb ${cls}"><b>${head}</b> ${escapeHtml(r.how)}` +
        (r.kind === 'stopped' || r.kind === 'limit' ? ` The position is ${standing(c.bestNow ? winPercent(c.bestNow.cp) : 50)} for you.` : '') + '</div>';
      html += `<div class="sp-summary"><b>${s.yours.length} ${s.yours.length === 1 ? 'move' : 'moves'}</b>` +
        (tagged.length ? `, ${tagged.length} that cost you:` : ', none of them a real slip.') +
        (extras.length ? ` <span class="faint">(${extras.join(', ')})</span>` : '') +
        (tagged.length ? '<ul>' + tagged.map((y) => `<li><b>${escapeHtml(y.label)}${y.tag.mark}</b> −${y.drop.toFixed(0)}%${y.best ? `, better was <b class="good-move">${escapeHtml(y.best)}</b>` : ''}</li>`).join('') + '</ul>' : '') +
        '</div>';
      html += `<div class="px-learn">${this.lessonHtml()}</div>
        <div class="px-actions"><button class="btn primary" id="pxNext">${this.i + 1 < this.items.length ? 'Next position →' : 'See results'}</button>
        <button class="btn small" id="spAgain">Play again</button>
        <button class="btn small" id="spBack">Take back</button>
        <button class="btn small" id="pxReview">Open in game review</button></div>
        <p class="hint px-keys">Use ◀ ▶ under the board (or the arrow keys) to replay the game.</p>`;
    }
    this.setPrompt(html);
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    on('spHint', () => this.sparHint());
    on('spBack', () => this.sparTakeback());
    on('spStop', () => { if (!this.busy && s.started) this.sparFinish('stopped', 'You stopped the game.'); });
    on('spAgain', () => this.sparHere());
    const sel = $('spElo');
    if (sel) sel.onchange = () => { s.elo = Number(sel.value); };
  },
});
