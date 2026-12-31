/* AI coach chat: talk to Claude about a game or about your statistics.
 *
 * Claude gets the context up front (the whole game with Stockfish's evaluations, or the
 * dashboard's statistics) and three tools that run here in the browser: Stockfish on any
 * position, Stockfish on a given move, and a move player that returns the position after
 * a line. So when it needs a concrete line it asks the engine instead of guessing.
 *
 * Uses the same key and model as coach.js. Conversations are saved (a game's with the game
 * in IndexedDB, the dashboard's in localStorage) and sent back unchanged on every turn.
 */
'use strict';

const CHAT_SYSTEM = `You are a friendly, honest chess coach chatting with a club player inside the app Blunderprint, which analyzed their games with Stockfish.

How to work:
- You cannot see a board, and calculating in your head is error-prone. For any concrete claim (an evaluation, what a move threatens, whether a line works, what happens after a move) use the tools first, then explain.
- Positions are FEN strings. To reach a position after some moves, call play_moves; never write a FEN yourself.
- stockfish_eval gives the evaluation and best line for a position. stockfish_try_move tells you how good a specific move is compared with the best move, and the best reply to it.
- Engine scores are in pawns from White's side (+1.0 is about a pawn better for White). Put them in plain words for the player.
- Use the analysis you were given for the game's own moves; use the tools for anything else.
- Keep answers short, at most about 150 words, unless the player asks for more. Use standard notation (Nf3, exd5, O-O). Address the player as "you".`;

const CHAT_TOOLS = [
  {
    name: 'stockfish_eval',
    description: 'Run Stockfish on a position. Returns the evaluation (from White\'s side and in words), the side to move and the best line in standard notation.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'The position, as a FEN string.' },
        depth: { type: 'integer', description: 'Search depth, 8 to 18. Default 14. Higher is slower.' },
      },
      required: ['fen'],
    },
  },
  {
    name: 'stockfish_try_move',
    description: 'Check one move in a position with Stockfish: whether it is legal, the evaluation after it, how much worse it is than the best move, and the best reply.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'The position before the move, as a FEN string.' },
        move: { type: 'string', description: 'The move, in standard notation (Nf3) or UCI (g1f3).' },
        depth: { type: 'integer', description: 'Search depth, 8 to 18. Default 14.' },
      },
      required: ['fen', 'move'],
    },
  },
  {
    name: 'play_moves',
    description: 'Play a sequence of moves from a position, without the engine. Returns the FEN after them, the pieces of each side, whose move it is, check or mate, and the legal moves. Stops at the first illegal move and says why.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'The starting position, as a FEN string.' },
        moves: { type: 'array', items: { type: 'string' }, description: 'Moves in order, in standard notation or UCI.' },
      },
      required: ['fen', 'moves'],
    },
  },
];

// ---------------------------------------------------------------- tools (run in the browser)

const ChatTools = {
  // Returns { ok, text, label }: text goes back to Claude, label is shown in the chat.
  async run(name, input) {
    const bad = (msg) => ({ ok: false, text: msg, label: msg });
    if (!input || typeof input !== 'object') return bad('Input must be an object.');
    if (typeof input.fen !== 'string') return bad('fen must be a string.');
    const fen = input.fen.trim();
    const check = new Chess().validate_fen(fen);
    if (!check.valid) return bad('Invalid FEN: ' + check.error);
    const depth = Math.max(8, Math.min(18, Number.isInteger(input.depth) ? input.depth : 14));

    if (name === 'stockfish_eval') {
      const r = await this.eval(fen, depth);
      return { ok: true, text: r.text, label: `Stockfish: ${r.short}` };
    }
    if (name === 'stockfish_try_move') {
      if (typeof input.move !== 'string') return bad('move must be a string.');
      const c = new Chess(fen);
      const mv = this.move(c, input.move);
      if (!mv) return bad(`${input.move} is not legal here. Legal moves: ${c.moves().join(' ')}`);
      const mover = fen.split(' ')[1];
      const best = await this.eval(fen, depth);
      const after = await this.eval(c.fen(), depth);
      const win = (r) => winPercent(mover === 'w' ? r.score.cp : -r.score.cp);
      const lost = Math.max(0, win(best) - win(after));
      const sameAsBest = best.score.bestMove && best.score.bestMove.slice(0, 4) === mv.from + mv.to;
      const verdict = sameAsBest ? 'This is Stockfish\'s best move.'
        : `Compared with the best move ${best.bestSan}, it gives up ${lost.toFixed(0)} percentage points of ${mover === 'w' ? 'White' : 'Black'}'s winning chances (${win(best).toFixed(0)}% → ${win(after).toFixed(0)}%).`;
      return {
        ok: true,
        text: `${mv.san}: legal. Evaluation after it: ${after.evalText}. ${verdict}\nBest play after ${mv.san}: ${after.line || '(none, the game is over)'}\nFEN after ${mv.san}: ${c.fen()}`,
        label: `Stockfish checked ${mv.san}: ${formatScore(after.score)}${sameAsBest ? ', best move' : lost >= 1 ? `, −${lost.toFixed(0)}% vs ${best.bestSan}` : ', about as good as best'}`,
      };
    }
    if (name === 'play_moves') {
      if (!Array.isArray(input.moves) || input.moves.some((m) => typeof m !== 'string')) return bad('moves must be a list of strings.');
      const c = new Chess(fen);
      const played = [];
      for (const m of input.moves.slice(0, 40)) {
        const mv = this.move(c, m);
        if (!mv) {
          return {
            ok: true,
            text: `Stopped: ${m} is not legal after ${played.join(' ') || 'the start'}. FEN there: ${c.fen()}\nLegal moves: ${c.moves().join(' ')}`,
            label: `Played ${played.length} moves; ${m} is illegal`,
          };
        }
        played.push(mv.san);
      }
      const status = c.in_checkmate() ? 'Checkmate.' : c.in_stalemate() ? 'Stalemate.' : c.in_check() ? 'Check.' : '';
      return {
        ok: true,
        text: `Played: ${played.join(' ') || '(nothing)'}\nFEN: ${c.fen()}\n${c.turn() === 'w' ? 'White' : 'Black'} to move. ${status}\n${piecesText(c.fen())}\nLegal moves: ${c.moves().join(' ') || 'none'}`,
        label: `Played ${played.join(' ') || 'no moves'}`,
      };
    }
    return bad('Unknown tool ' + name);
  },

  move(c, text) {
    const t = String(text).trim().replace(/[!?]+$/, '').replace(/^\d+\.(\.\.)?\s*/, '');
    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(t)) return c.move(uciToMove(t));
    return c.move(t.replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O'), { sloppy: true });
  },

  async eval(fen, depth) {
    await engine.init();
    const stm = fen.split(' ')[1];
    const score = await scorePosition(fen, depth, stm); // from the side to move
    // to White's side
    const w = { cp: stm === 'w' ? score.cp : -score.cp, mate: score.mate === null || score.mate === undefined ? null : stm === 'w' ? score.mate : -score.mate, bestMove: score.bestMove };
    const c = new Chess(fen);
    const line = playLine(fen, score.pv || [], 10).moves;
    const start = Math.max(0, (Number(fen.split(' ')[5]) || 1) * 2 - (stm === 'w' ? 2 : 1));
    const lineText = line.map((m, i) => ((start + i) % 2 === 0 ? Math.floor((start + i) / 2) + 1 + '. ' : i === 0 ? Math.floor((start + i) / 2) + 1 + '... ' : '') + m.san).join(' ');
    const words = standing(winPercent(w.cp));
    const evalText = `${formatScore(w)} (White is ${words === 'equal' ? 'about equal' : words})`;
    const status = c.in_checkmate() ? ' The side to move is checkmated.' : c.in_stalemate() ? ' Stalemate.' : '';
    return {
      score: w,
      bestSan: score.bestMove ? uciToSan(fen, score.bestMove) : '',
      line: lineText,
      evalText,
      short: `${formatScore(w)}${line[0] ? ', best ' + line[0].san : ''}`,
      text: `Evaluation: ${evalText}, depth ${depth}.${status} ${stm === 'w' ? 'White' : 'Black'} to move.\nBest line: ${lineText || '(none)'}`,
    };
  },
};

function piecesText(fen) {
  const side = { w: [], b: [] };
  new Chess(fen).board().forEach((row, r) => row.forEach((p, f) => {
    if (p) side[p.color].push((p.type === 'p' ? '' : p.type.toUpperCase()) + 'abcdefgh'[f] + (8 - r));
  }));
  const order = 'KQRBN';
  const sort = (l) => l.sort((a, b) => (order.indexOf(a[0]) + 1 || 9) - (order.indexOf(b[0]) + 1 || 9)).join(' ');
  return `White: ${sort(side.w)}\nBlack: ${sort(side.b)}`;
}

// ---------------------------------------------------------------- chat panel

class CoachChat {
  // opts: { root, load(), save(messages), context(), boardNote(), placeholder, suggestions[] }
  constructor(opts) {
    this.o = opts;
    this.messages = [];
    this.busy = false;
    this.stream = null;
    this.live = '';      // text of the answer being written
    this.activity = [];  // tool calls in the current turn: { label, done }
    this.error = '';
    this.cost = 0;
    const root = opts.root;
    root.innerHTML = `
      <div class="chat-log" aria-live="polite"></div>
      <div class="chat-suggest"></div>
      <form class="chat-form">
        <textarea rows="2" placeholder="${escapeHtml(opts.placeholder || 'Ask a question…')}"></textarea>
        <div class="chat-buttons">
          <button class="btn primary small chat-send" type="submit">Send</button>
          <button class="btn small chat-stop hidden" type="button">Stop</button>
        </div>
      </form>
      <div class="chat-foot hint"><span class="chat-cost"></span> <a href="#" class="chat-clear">Clear chat</a> · <a href="#" class="ai-settings-link">AI settings</a></div>`;
    this.el = {
      log: root.querySelector('.chat-log'), suggest: root.querySelector('.chat-suggest'),
      form: root.querySelector('form'), input: root.querySelector('textarea'),
      send: root.querySelector('.chat-send'), stop: root.querySelector('.chat-stop'),
      cost: root.querySelector('.chat-cost'), clear: root.querySelector('.chat-clear'),
    };
    this.el.form.addEventListener('submit', (e) => { e.preventDefault(); this.send(this.el.input.value); });
    this.el.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(this.el.input.value); }
    });
    this.el.stop.addEventListener('click', () => this.stopTurn());
    this.el.clear.addEventListener('click', (e) => { e.preventDefault(); this.clear(); });
    this.el.suggest.addEventListener('click', (e) => {
      const b = e.target.closest('[data-q]');
      if (b) this.send(b.dataset.q);
    });
  }

  // Load the saved conversation for the current context (a game, or a player's stats).
  async reset() {
    if (this.busy) { this.stopTurn(); await this.turnDone; }
    const saved = (await this.o.load()) || {};
    this.messages = saved.messages || [];
    this.cost = saved.cost || 0;
    this.error = '';
    this.live = '';
    this.activity = [];
    this.render();
  }

  persist() { return this.o.save({ messages: this.messages, cost: this.cost }); }

  async clear() {
    if (this.busy) return;
    this.messages = [];
    this.cost = 0;
    this.error = '';
    await this.persist();
    this.render();
  }

  // ----- turn

  async send(text) {
    text = (text || '').trim();
    if (!text || this.busy) return;
    if (!Coach.ready()) { Coach.openSettings(() => this.send(text)); return; }
    this.el.input.value = '';
    const note = this.o.boardNote ? this.o.boardNote() : '';
    const content = note ? [{ type: 'text', text: note }, { type: 'text', text }] : [{ type: 'text', text }];
    const start = this.messages.length;
    this.messages.push({ role: 'user', content });
    this.busy = true;
    this.error = '';
    this.activity = [];
    this.live = '';
    this.render();
    let done;
    this.turnDone = new Promise((r) => { done = r; });
    try {
      await this.loop();
      await this.persist();
    } catch (e) {
      // Take the whole turn back, so the saved conversation stays valid; keep the question.
      this.messages.length = start;
      this.el.input.value = text;
      if (!this.stopped) this.error = Coach.errorText(e);
    } finally {
      this.busy = false;
      this.stream = null;
      this.stopped = false;
      this.live = '';
      this.render();
      done();
    }
  }

  async loop() {
    const client = await Coach.client();
    const model = Coach.model();
    let retries = 0;
    for (let round = 0; round < 12; round++) {
      const params = {
        model: model.id,
        max_tokens: 16000,
        system: [{ type: 'text', text: CHAT_SYSTEM }, { type: 'text', text: this.o.context() }],
        tools: CHAT_TOOLS,
        messages: this.messages,
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' }, // the context and earlier turns are re-read cheaply
      };
      if (model.fallbacks) { params.betas = ['server-side-fallback-2026-07-01']; params.fallbacks = 'default'; }
      let msg;
      try {
        this.stream = client.beta.messages.stream(params);
        this.live = '';
        this.stream.on('text', (d) => { this.live += d; this.renderLive(); });
        msg = await this.stream.finalMessage();
        retries = 0;
      } catch (e) {
        // A tool input that was not valid JSON, or a dropped connection: ask again (twice at most).
        if (this.stopped || e instanceof Coach.sdk.APIError || retries++ >= 2) throw e;
        round--;
        continue;
      }
      this.addCost(msg.usage, model);
      this.live = '';
      const hasTools = msg.content.some((b) => b.type === 'tool_use');
      if (msg.stop_reason !== 'tool_use') {
        // A tool call cut off (by a refusal or the length limit) must not stay in the history.
        if (hasTools) throw new Error(msg.stop_reason === 'refusal' ? 'Claude declined to answer this.' : 'The answer was cut off (it ran out of room).');
        this.messages.push({ role: 'assistant', content: msg.content });
        if (msg.stop_reason === 'refusal') this.error = 'Claude declined to answer this.';
        else if (msg.stop_reason === 'max_tokens') this.error = 'The answer was cut off (it ran out of room).';
        return;
      }
      this.messages.push({ role: 'assistant', content: msg.content });
      const results = [];
      for (const b of msg.content.filter((x) => x.type === 'tool_use')) {
        const item = { label: CHAT_TOOL_LABELS[b.name] || b.name, done: false };
        this.activity.push(item);
        this.renderLive();
        let r;
        try { r = await ChatTools.run(b.name, b.input); } catch (e) { r = { ok: false, text: 'The tool failed: ' + (e.message || e), label: 'Tool failed' }; }
        item.label = r.label;
        item.done = true;
        results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, ...(r.ok ? {} : { is_error: true }) });
        this.renderLive();
        if (this.stopped) throw new Error('stopped');
      }
      this.messages.push({ role: 'user', content: results });
    }
    this.error = 'Claude used too many tool calls on this one. Try a narrower question.';
  }

  stopTurn() {
    if (!this.busy) return;
    this.stopped = true;
    if (this.stream) this.stream.abort();
  }

  addCost(u, model) {
    if (!u) return;
    // Cache writes cost 1.25x and reads 0.1x the input price (5-minute cache).
    const inCost = (u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0) + 0.1 * (u.cache_read_input_tokens || 0);
    this.cost += (inCost * model.input + (u.output_tokens || 0) * model.output) / 1e6;
  }

  // ----- rendering

  // What the player sees: their questions, Claude's text, and one line per tool call.
  render() {
    const parts = [];
    const results = new Map();
    for (const m of this.messages) {
      if (m.role === 'user' && Array.isArray(m.content)) m.content.filter((b) => b.type === 'tool_result').forEach((b) => results.set(b.tool_use_id, b));
    }
    for (const m of this.messages) {
      const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];
      if (m.role === 'user') {
        const texts = blocks.filter((b) => b.type === 'text');
        if (texts.length) parts.push(`<div class="chat-msg user">${escapeHtml(texts[texts.length - 1].text)}</div>`);
        continue;
      }
      const tools = blocks.filter((b) => b.type === 'tool_use');
      if (tools.length) parts.push(`<div class="chat-tools">${tools.map((b) => `<div class="chat-tool">♟ ${escapeHtml(toolSummary(b, results.get(b.id)))}</div>`).join('')}</div>`);
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();
      if (text) parts.push(`<div class="chat-msg ai">${aiMarkdown(text)}</div>`);
    }
    this.el.log.innerHTML = parts.join('') + '<div class="chat-live"></div>' +
      (this.error ? `<div class="ai-box error">${escapeHtml(this.error)}</div>` : '');
    const empty = !this.messages.length && !this.busy;
    this.el.suggest.innerHTML = empty && this.o.suggestions
      ? this.o.suggestions().map((q) => `<button class="btn small" type="button" data-q="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('')
      : '';
    this.el.send.disabled = this.busy;
    this.el.stop.classList.toggle('hidden', !this.busy);
    this.el.clear.classList.toggle('hidden', !this.messages.length || this.busy);
    this.el.cost.textContent = this.cost ? `This chat so far: about $${this.cost.toFixed(this.cost < 0.1 ? 3 : 2)} · ` : '';
    this.renderLive();
  }

  renderLive() {
    const el = this.el.log.querySelector('.chat-live');
    if (!el) return;
    if (!this.busy) { el.innerHTML = ''; return; }
    const tools = this.activity.length ? `<div class="chat-tools">${this.activity.map((a) => `<div class="chat-tool${a.done ? '' : ' running'}">♟ ${escapeHtml(a.label)}${a.done ? '' : '…'}</div>`).join('')}</div>` : '';
    el.innerHTML = tools + (this.live ? `<div class="chat-msg ai">${aiMarkdown(this.live)}</div>` : '<div class="chat-msg ai hint">Thinking…</div>');
    this.el.log.scrollTop = this.el.log.scrollHeight;
  }
}

const CHAT_TOOL_LABELS = { stockfish_eval: 'Stockfish is looking at a position', stockfish_try_move: 'Stockfish is checking a move', play_moves: 'Playing out a line' };

// One line for a finished tool call, rebuilt from the saved result.
function toolSummary(block, result) {
  const i = block.input || {};
  const text = result ? (typeof result.content === 'string' ? result.content : (result.content || []).map((c) => c.text || '').join(' ')) : '';
  if (result && result.is_error) return 'Tool error: ' + text.split('\n')[0];
  if (block.name === 'stockfish_eval') {
    const m = text.match(/Evaluation: (\S+)/);
    const b = text.match(/Best line: (?:\d+\.(?:\.\.)? )?(\S+)/);
    return `Stockfish: ${m ? m[1] : '?'}${b && b[1] !== '(none)' ? ', best ' + b[1] : ''}`;
  }
  if (block.name === 'stockfish_try_move') {
    const m = text.match(/Evaluation after it: (\S+)/);
    return `Stockfish checked ${i.move}: ${m ? m[1] : text.split('\n')[0]}`;
  }
  if (block.name === 'play_moves') return `Played ${(i.moves || []).join(' ')}`;
  return block.name;
}

// ---------------------------------------------------------------- the two chats

// Game context: every move with Stockfish's evaluation, and what went wrong where.
function gameContext(rec) {
  const m = rec.meta;
  const h = (k) => pgnHeader(rec.pgn, k);
  const lines = [];
  lines.push(`The game being discussed. The player (the user) is ${m.player}, playing ${m.color === 'w' ? 'White' : 'Black'}.`);
  lines.push(`White: ${h('White') || '?'} (${h('WhiteElo') || '?'}). Black: ${h('Black') || '?'} (${h('BlackElo') || '?'}). Result: ${h('Result') || '?'} (a ${m.result} for the user). ${m.timeClass || ''} game, time control ${m.timeControl || h('TimeControl') || '?'}. Opening: ${m.opening || '?'}.`);
  lines.push('Starting position: the normal starting position, FEN rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  lines.push('');
  lines.push('Moves, each with Stockfish\'s evaluation after it (pawns, from White\'s side). Moves 1 to 3 are not judged. Bad moves show what was lost (in percentage points of winning chances) and the best move instead.');
  // The chat lives in the game review, which has already classified every move of this game.
  const { moves, fens } = Review;
  const plies = Review.plies;
  const smart = Review.smart;
  moves.forEach((mv, k) => {
    const p = plies[k];
    const after = rec.positions[k + 1];
    let s = `${Math.floor(k / 2) + 1}${k % 2 === 0 ? '.' : '...'} ${mv.san}${after ? ' ' + formatScore(after) : ''}`;
    if (BAD_CLASSES.includes(p.cls)) {
      s += ` (${p.cls}, −${p.drop.toFixed(0)}; best ${p.bestSan}${rec.positions[k] ? ' ' + formatScore(rec.positions[k]) : ''})`;
      const x = smart.get(k);
      if (x) s += ` [${PATTERNS[x.pattern].label}${x.patternDetail ? ': ' + x.patternDetail : ''}]`;
    }
    lines.push(s);
  });
  lines.push(`Final position FEN: ${fens[fens.length - 1]}`);
  return lines.join('\n');
}

const GameChat = {
  chat: null,
  rec: null,
  open: false,

  init() {
    this.chat = new CoachChat({
      root: $('rvChatBody'),
      load: async () => (this.rec && this.rec.chat) || null,
      save: async (data) => {
        if (!this.rec) return;
        this.rec.chat = data;
        const stored = await Store.get(this.rec.key);
        if (stored) { stored.chat = data; await Store.put(stored); }
      },
      context: () => gameContext(this.rec),
      boardNote: () => {
        const fen = Review.currentFen();
        const where = Review.variation
          ? 'a side line the player is exploring on the board'
          : Review.idx === 0 ? 'the starting position' : 'the position after ' + Math.ceil(Review.idx / 2) + (Review.idx % 2 ? '. ' : '... ') + Review.moves[Review.idx - 1].san;
        return `[The board currently shows ${where}. FEN: ${fen}]`;
      },
      placeholder: 'Ask about this game or the position on the board…',
      suggestions: () => ['Why was my move here bad?', 'What was the turning point of this game?', 'What should I have played instead, and why?', 'What plan should I follow in this position?'],
    });
    $('rvChatToggle').addEventListener('click', () => this.setOpen(!this.open));
  },

  // Called when the review opens a game.
  async attach(rec) {
    this.rec = rec;
    await this.chat.reset();
    this.setOpen(!!(rec.chat && rec.chat.messages && rec.chat.messages.length));
  },

  setOpen(on) {
    this.open = on;
    $('rvChat').classList.toggle('open', on);
    $('rvChatToggle').setAttribute('aria-expanded', String(on));
    if (on) this.chat.render();
  },

  // "Ask a follow-up" from an explanation: open the chat and focus it.
  focus() {
    this.setOpen(true);
    $('rvChat').scrollIntoView({ block: 'nearest' });
    this.chat.el.input.focus();
  },
};

const StatsChat = {
  chat: null,
  init() {
    this.chat = new CoachChat({
      root: $('statsChatBody'),
      load: async () => { try { return JSON.parse(localStorage.getItem(this.key())); } catch (e) { return null; } },
      save: async (data) => { localStorage.setItem(this.key(), JSON.stringify(data)); },
      context: () => {
        const plan = CoachReport.saved();
        return 'Statistics from the player\'s games shown on the dashboard:\n\n' + CoachReport.facts(CoachReport.records) +
          (plan ? '\n\nThe training plan you wrote for them earlier:\n' + plan.text : '');
      },
      placeholder: 'Ask about your games, your habits or your plan…',
      suggestions: () => ['What is my biggest weakness?', 'I have 20 minutes a day. Adjust my plan.', 'Am I getting better or worse?', 'Which opening should I work on?'],
    });
  },
  key() { return 'bp:chat:' + CoachReport.user(); },
  // Called when the dashboard shows another player or set of games.
  refresh() {
    const show = CoachReport.records.length >= 3;
    $('statsChat').classList.toggle('hidden', !show);
    const k = this.key();
    if (show && this.loadedKey !== k) { this.loadedKey = k; this.chat.reset(); }
  },
};
