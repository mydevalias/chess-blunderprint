/* AI coach: plain-words explanations of mistakes, written by Claude.
 *
 * Optional, and only with the user's own Anthropic API key. The key is kept in this
 * browser (localStorage) and sent only to api.anthropic.com. Claude does not analyze the
 * position itself: it gets the facts Stockfish and the pattern detector already worked out
 * (the lines, the evaluation, the material, the pattern) and puts them into words.
 *
 * Explanations are saved with the game in IndexedDB, so each one is written only once.
 */
'use strict';

const ANTHROPIC_SDK = 'https://esm.sh/@anthropic-ai/sdk@1.25.0';

// Prices in dollars per million tokens (input, output), for the cost line under each answer.
const AI_MODELS = [
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6 (best)', input: 4, output: 20, fallbacks: true },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', input: 2, output: 10, fallbacks: true },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (cheapest)', input: 0.1, output: 0.5, fallbacks: false },
];

const EXPLAIN_SYSTEM = `You are a friendly chess coach explaining one move to a club player, in plain English.

You are given facts that Stockfish and a pattern detector already worked out: the position, the move that was played, the engine's best move and line, the opponent's best answer to the move played, what happens to the material, and the type of mistake.

Calculating is not your job. Stockfish did that. Your job is to explain the idea behind the lines in words a club player understands.
- Use only the moves in the lines given. Never invent other variations.
- Do not claim a piece is attacked, hanging or trapped unless the lines or the material figures show it.
- Write 2 to 4 short sentences, at most about 90 words: what went wrong or what the move allowed, the concrete point of the better move, and one practical takeaway for next time.
- Say "you" for the player whose move it is if that is the user; otherwise say "your opponent".
- Write moves in standard notation, like Nf3 or exd5. You may use **bold** for one or two key moves.
- No headings, no lists, no preamble, no sign-off.`;

const Coach = {
  sdk: null,
  pending: new Map(),   // explanation id -> { text, done, error, el, render }

  // ----------------------------------------------------------------- settings

  key() { return localStorage.getItem('bp:aiKey') || ''; },
  model() {
    const id = localStorage.getItem('bp:aiModel');
    return AI_MODELS.find((m) => m.id === id) || AI_MODELS[0];
  },
  ready() { return !!this.key(); },

  openSettings(afterSave) {
    this.afterSave = afterSave || null;
    $('aiKey').value = this.key();
    $('aiModel').innerHTML = AI_MODELS.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');
    $('aiModel').value = this.model().id;
    $('aiForget').classList.toggle('hidden', !this.key());
    $('aiMsg').textContent = '';
    $('aiSettings').classList.remove('hidden');
    $('aiKey').focus();
  },
  closeSettings() { $('aiSettings').classList.add('hidden'); },
  saveSettings() {
    const k = $('aiKey').value.trim();
    if (k && !/^sk-ant-/.test(k)) { $('aiMsg').textContent = 'That does not look like an Anthropic API key (they start with sk-ant-).'; return; }
    if (k) localStorage.setItem('bp:aiKey', k); else localStorage.removeItem('bp:aiKey');
    localStorage.setItem('bp:aiModel', $('aiModel').value);
    this.closeSettings();
    // Start the waiting request first, so the redraw below picks it up as "being written".
    if (this.afterSave && k) this.afterSave();
    this.afterSave = null;
    this.onChange();
  },
  forget() {
    localStorage.removeItem('bp:aiKey');
    $('aiKey').value = '';
    this.closeSettings();
    this.onChange();
  },
  // Redraw whatever shows AI buttons, so they match the new settings.
  onChange() {
    if (Review.rec) Review.render();
    if (Practice.cur) Practice.renderPrompt();
    if (typeof CoachReport !== 'undefined') CoachReport.refresh();
  },

  // ----------------------------------------------------------------- calling Claude

  async client() {
    if (!this.sdk) this.sdk = (await import(ANTHROPIC_SDK)).default;
    const Anthropic = this.sdk;
    // The key is the user's own and never leaves this browser except to api.anthropic.com.
    return new Anthropic({ apiKey: this.key(), dangerouslyAllowBrowser: true });
  },

  // Streams one answer. onText gets the text so far. Resolves to { text, stop, cost, model }.
  async ask({ system, prompt, effort, maxTokens, onText }) {
    const client = await this.client();
    const model = this.model();
    const params = {
      model: model.id,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort },
    };
    if (model.fallbacks) {
      // If Claude's safety checks decline, the API retries on the model Anthropic recommends.
      params.betas = ['server-side-fallback-2026-07-01'];
      params.fallbacks = 'default';
    }
    const stream = client.beta.messages.stream(params);
    let text = '';
    stream.on('text', (delta) => { text += delta; if (onText) onText(text); });
    const msg = await stream.finalMessage();
    const u = msg.usage || {};
    const tokensIn = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    const cost = (tokensIn * model.input + (u.output_tokens || 0) * model.output) / 1e6;
    return { text: text.trim(), stop: msg.stop_reason, cost, model: msg.model || model.id };
  },

  // A short, readable reason for a failed call.
  errorText(e) {
    const A = this.sdk;
    if (A && e instanceof A.AuthenticationError) return 'Anthropic did not accept the API key. Check it in AI settings.';
    if (A && e instanceof A.PermissionDeniedError) return 'This API key is not allowed to use that model. Pick another model in AI settings.';
    if (A && e instanceof A.RateLimitError) return 'Too many requests right now. Wait a minute and try again.';
    if (A && e instanceof A.APIConnectionError) return 'Could not reach Anthropic. Check your connection.';
    if (A && e instanceof A.APIError) {
      if (/credit balance/i.test(e.message || '')) return 'Your Anthropic account has no credits left. Add some under Billing in the Claude Console.';
      return 'Anthropic returned an error' + (e.status ? ' (' + e.status + ')' : '') + ': ' + (e.message || 'unknown');
    }
    if (!A) return 'Could not load the Anthropic library. Check your connection.';
    return e && e.message ? e.message : String(e);
  },

  stopNote(stop) {
    if (stop === 'refusal') return 'Claude declined to answer this one.';
    if (stop === 'max_tokens') return '(Cut off: the answer ran out of room.)';
    return '';
  },

  costText(cost, model) {
    const m = AI_MODELS.find((x) => model && model.startsWith(x.id));
    const name = m ? m.label.replace(/ \(.*\)$/, '') : model;
    return `${name}${cost ? ' · about $' + (cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)) : ''}`;
  },

  // ----------------------------------------------------------------- mistake explanations

  // Everything Claude needs to explain move k (0-based ply) of a stored game, as plain text.
  mistakeFacts(rec, k) {
    const { moves, fens } = positionsOf(rec.pgn);
    const mv = moves[k];
    const before = rec.positions[k];
    const after = rec.positions[k + 1];
    if (!mv || !before || !after) return null;
    const mover = fens[k].split(' ')[1];
    const opp = mover === 'w' ? 'b' : 'w';
    const colorName = (c) => (c === 'w' ? 'White' : 'Black');
    const isUser = mover === rec.meta.color;
    const pov = (pos) => (mover === 'w' ? pos.cp : -pos.cp);
    const winBefore = winPercent(pov(before));
    const winAfter = winPercent(pov(after));
    const moveName = (i, san) => Math.floor(i / 2) + 1 + (i % 2 === 0 ? '. ' : '... ') + san;
    const sanList = (list, startPly) => list.map((m, i) => (i === 0 || (startPly + i) % 2 === 0 ? moveName(startPly + i, m.san) : m.san)).join(' ');
    const lineText = (fen, pv, startPly) => sanList(playLine(fen, pv, 8).moves, startPly);
    const pieces = (fen, color) => {
      const out = [];
      new Chess(fen).board().forEach((row, r) => row.forEach((p, f) => {
        if (p && p.color === color) out.push((p.type === 'p' ? '' : p.type.toUpperCase()) + 'abcdefgh'[f] + (8 - r));
      }));
      const order = 'KQRBN';
      return out.sort((a, b) => (order.indexOf(a[0]) + 1 || 9) - (order.indexOf(b[0]) + 1 || 9)).join(' ');
    };
    const material = (n) => (n === 0 ? 'no change' : (n > 0 ? '+' : '') + n + ' pawn' + (Math.abs(n) === 1 ? '' : 's'));

    const start = materialDiff(fens[k], mover);
    const playedLine = after.pv && after.pv.length ? after.pv : [];
    const bestLine = before.pv && before.pv.length ? before.pv : (before.best ? [before.best] : []);
    const playedMat = settledMaterial(fens[k + 1], playedLine, mover) - start;
    const bestMat = settledMaterial(fens[k], bestLine, mover) - start;

    const lines = [];
    lines.push(`Game: ${rec.meta.player} (the user, playing ${colorName(rec.meta.color)}) vs ${rec.meta.opponent}. ${rec.meta.timeClass || ''} game. Opening: ${rec.meta.opening || 'unknown'}.`);
    lines.push(`The move being explained was played by ${isUser ? 'the user' : 'the opponent'} (${colorName(mover)}).`);
    const from = Math.max(0, k - 6);
    const recent = sanList(moves.slice(from, k), from);
    if (recent) lines.push(`Moves just before: ${recent}`);
    lines.push(`Position before the move (FEN): ${fens[k]}`);
    lines.push(`White pieces: ${pieces(fens[k], 'w')}`);
    lines.push(`Black pieces: ${pieces(fens[k], 'b')}`);
    lines.push(`Material before the move, from ${colorName(mover)}'s side: ${material(start)}.`);
    lines.push('');
    lines.push(`Move played: ${moveName(k, mv.san)}`);
    lines.push(`${colorName(mover)}'s winning chances: ${winBefore.toFixed(0)}% before, ${winAfter.toFixed(0)}% after (engine score ${formatScore(before)} → ${formatScore(after)}, from White's side).`);
    if (playedLine.length) lines.push(`Best play after the move played: ${lineText(fens[k + 1], playedLine, k + 1)}`);
    lines.push(`Material for ${colorName(mover)} at the end of that line: ${material(playedMat)}.`);
    if (after.mate) lines.push(after.mate * (mover === 'w' ? 1 : -1) < 0 ? `After the move played, ${colorName(opp)} has a forced mate in ${Math.abs(after.mate)}.` : `After the move played, ${colorName(mover)} still has a forced mate.`);
    lines.push('');
    if (before.best) lines.push(`Stockfish's best move instead: ${uciToSan(fens[k], before.best)}`);
    if (bestLine.length) lines.push(`Stockfish's line: ${lineText(fens[k], bestLine, k)}`);
    lines.push(`Material for ${colorName(mover)} at the end of that line: ${material(bestMat)}.`);
    if (before.mate && before.mate * (mover === 'w' ? 1 : -1) > 0) lines.push(`Before the move, ${colorName(mover)} had a forced mate in ${Math.abs(before.mate)}.`);

    if (isUser) {
      const mk = enrichRecord(rec).mistakes.find((m) => m.ply === k);
      if (mk) {
        const pat = PATTERNS[mk.pattern];
        lines.push('');
        lines.push(`Type of mistake (from the pattern detector): ${pat.label}${mk.patternDetail ? ' (' + mk.patternDetail + ')' : ''}. ${pat.why}`);
        if (mk.situations.length) lines.push(`Circumstances: ${mk.situations.map((s) => SITUATIONS[s].label).join(', ')}.`);
      }
      const h = typeof Maia !== 'undefined' && Maia.get({ gameUrl: rec.meta.url, color: rec.meta.color, ply: k });
      if (h && h.b !== null && h.b !== undefined) lines.push(`Of human players rated about ${h.elo}, ${Math.round(h.b * 100)}% find the best move here, and ${Math.round((h.p || 0) * 100)}% play the move that was played.`);
    }
    return lines.join('\n');
  },

  explainId(rec, k) { return rec.key + '|' + k; },

  // Fill `el` with the explanation for move k: the saved one, the one being written, or a button.
  async mountExplain(el, rec, k) {
    if (!el) return;
    const id = this.explainId(rec, k);
    const saved = rec.explanations && rec.explanations[k];
    if (saved) { this.renderExplanation(el, saved); return; }
    const job = this.pending.get(id);
    if (job) { job.el = el; job.render(); return; }
    el.innerHTML = `<button class="btn small ai-btn" type="button">✦ Why? Explain in words</button>
      <span class="hint ai-note">${this.ready() ? '' : 'Uses Claude with your own API key.'}</span>`;
    el.querySelector('button').onclick = () => {
      if (!this.ready()) { this.openSettings(() => this.explain(el, rec, k)); return; }
      this.explain(el, rec, k);
    };
  },

  async explain(el, rec, k) {
    const id = this.explainId(rec, k);
    if (this.pending.has(id)) return;
    const facts = this.mistakeFacts(rec, k);
    if (!facts) { el.innerHTML = '<p class="hint">There is not enough engine data to explain this move.</p>'; return; }
    const job = { text: '', done: false, error: '', el };
    job.render = () => {
      if (!job.el || !job.el.isConnected) return;
      if (job.error) {
        job.el.innerHTML = `<div class="ai-box error">${escapeHtml(job.error)} <button class="btn small" type="button">Try again</button> <a href="#" class="ai-settings-link">AI settings</a></div>`;
        job.el.querySelector('button').onclick = () => { this.pending.delete(id); this.explain(job.el, rec, k); };
        return;
      }
      job.el.innerHTML = `<div class="ai-box">${job.text ? aiMarkdown(job.text) : '<span class="hint">Claude is writing…</span>'}</div>`;
    };
    this.pending.set(id, job);
    job.render();
    try {
      const r = await this.ask({ system: EXPLAIN_SYSTEM, prompt: facts + '\n\nExplain this move.', effort: 'low', maxTokens: 4000, onText: (t) => { job.text = t; job.render(); } });
      const note = this.stopNote(r.stop);
      if (r.stop === 'refusal' || !r.text) { job.error = note || 'Claude returned no text.'; job.render(); return; }
      const entry = { text: r.text + (note ? '\n\n' + note : ''), model: r.model, cost: r.cost, at: Date.now() };
      await this.saveExplanation(rec, k, entry);
      this.pending.delete(id);
      this.renderExplanation(job.el, entry);
    } catch (e) {
      job.error = this.errorText(e);
      job.render();
    }
  },

  // Saved with the game, so it is there next time. Read again first: the copy we hold may be stale.
  async saveExplanation(rec, k, entry) {
    rec.explanations = rec.explanations || {};
    rec.explanations[k] = entry;
    const stored = await Store.get(rec.key);
    if (stored) {
      stored.explanations = Object.assign(stored.explanations || {}, { [k]: entry });
      await Store.put(stored);
    }
    for (const r of state.runRecords || []) {
      if (r !== rec && r.key === rec.key) r.explanations = Object.assign(r.explanations || {}, { [k]: entry });
    }
  },

  renderExplanation(el, entry) {
    if (!el || !el.isConnected) return;
    el.innerHTML = `<div class="ai-box">${aiMarkdown(entry.text)}<div class="ai-meta">✦ Written by ${escapeHtml(this.costText(entry.cost, entry.model))}. AI can get details wrong; the engine lines are the reference. <a href="#" class="ai-settings-link">AI settings</a></div></div>`;
  },

  wire() {
    $('aiSettingsBtn').addEventListener('click', (e) => { e.preventDefault(); this.openSettings(); });
    $('aiClose').addEventListener('click', () => this.closeSettings());
    $('aiSave').addEventListener('click', () => this.saveSettings());
    $('aiForget').addEventListener('click', () => this.forget());
    $('aiSettings').addEventListener('click', (e) => { if (e.target === $('aiSettings')) this.closeSettings(); });
    document.addEventListener('click', (e) => {
      if (e.target.closest('.ai-settings-link')) { e.preventDefault(); this.openSettings(); }
    });
    // While the dialog is open, keys belong to it: the review and practice shortcuts must not fire.
    document.addEventListener('keydown', (e) => {
      if ($('aiSettings').classList.contains('hidden')) return;
      e.stopImmediatePropagation();
      if (e.key === 'Escape') this.closeSettings();
      else if (e.key === 'Enter' && e.target === $('aiKey')) this.saveSettings();
    }, true);
  },
};

// Material balance for `color` along up to 8 plies of `pv`, read at the last point where the
// move just played was not a capture, so an exchange is never counted half-way through.
function settledMaterial(fen, pv, color) {
  const line = playLine(fen, pv, 8);
  for (let i = line.fens.length - 1; i > 0; i--) {
    if (!line.moves[i - 1].captured) return materialDiff(line.fens[i], color);
  }
  return materialDiff(fen, color);
}

// A small, safe Markdown subset: paragraphs, **bold**, "## " headings, "- " and "1. " lists.
function aiMarkdown(text) {
  const inline = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '$1');
  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    let m;
    if (!line) { closeList(); continue; }
    if ((m = line.match(/^#{1,4}\s+(.*)$/))) { closeList(); out.push(`<h4>${inline(m[1])}</h4>`); continue; }
    if ((m = line.match(/^[-*•]\s+(.*)$/)) || (m = line.match(/^\d+[.)]\s+(.*)$/))) {
      const kind = /^\d/.test(line) ? 'ol' : 'ul';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join('');
}
