/* Human difficulty, from Maia-3: a network trained to predict the move a human of a given
 * rating plays. For a mistake it answers "how many players at your rating find the best
 * move here?" and "how common was the move you played?".
 *
 * Optional. Off by default; when turned on the model (about 23 MB) is downloaded once and
 * cached by the browser. Results are deterministic, so they are stored with each game.
 *
 * Maia-3 by the University of Toronto CSSLab (github.com/CSSLab/maia3, AGPL-3.0);
 * JS wrapper maia3-js (MIT) running on ONNX Runtime Web.
 */
'use strict';

const MAIA_MODULE = 'https://esm.sh/maia3-js@0.2.0/web';
const MAIA_MODEL = 'https://huggingface.co/cemoss17/maia3-onnx/resolve/main/maia3_5m.onnx';
const MAIA_VERSION = 1;

// How hard the best move was to find, from the share of players at this rating who play it.
function difficultyOf(pBest) {
  if (pBest === null || pBest === undefined) return null;
  if (pBest >= 0.4) return { key: 'easy', label: 'Easy', text: 'most players at your level find it' };
  if (pBest >= 0.15) return { key: 'medium', label: 'Medium', text: 'some players at your level find it' };
  return { key: 'hard', label: 'Hard', text: 'few players at your level find it' };
}

function pct(p) {
  if (p === null || p === undefined) return '–';
  const v = p * 100;
  return v >= 1 ? v.toFixed(0) + '%' : '<1%';
}

const Maia = {
  enabled: localStorage.getItem('bp:maia') === '1',
  model: null,
  loading: null,
  failed: false,
  byMistake: new Map(),   // "gameUrl#color|ply" -> { b, p, t, elo }
  cache: new Map(),       // "fen|elo|oppo" -> prediction summary
  filling: false,
  queue: Promise.resolve(),

  // Runs model calls one at a time: the mistake difficulty, sparring and the strength
  // estimate can all want the model at once.
  exclusive(fn) {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  },

  setEnabled(on) {
    this.enabled = on;
    localStorage.setItem('bp:maia', on ? '1' : '0');
  },

  load() {
    if (this.model) return Promise.resolve(this.model);
    if (this.loading) return this.loading;
    this.loading = (async () => {
      Log.info('Loading the Maia-3 model (about 23 MB, only the first time)…');
      setMaiaStatus('loading the model…');
      const { Maia3 } = await import(MAIA_MODULE);
      const m = new Maia3({
        variant: '5m',
        url: MAIA_MODEL,
        onProgress: (loaded, total) => { if (total) setMaiaStatus('loading the model… ' + Math.round((loaded / total) * 100) + '%'); },
      });
      await m.load();
      this.model = m;
      Log.good('Maia-3 ready.');
      return m;
    })().catch((e) => {
      this.failed = true;
      this.loading = null;
      Log.bad('Maia-3 could not load: ' + (e.message || e));
      setMaiaStatus('could not load the model');
      throw e;
    });
    return this.loading;
  },

  // Move probabilities for `fen`, as a player rated `elo` against `oppo`.
  async predict(fen, elo, oppo) {
    const key = fen + '|' + elo + '|' + oppo;
    if (this.cache.has(key)) return this.cache.get(key);
    const model = await this.load();
    const r = await this.exclusive(() => model.predict({ fen, selfElo: elo, oppoElo: oppo }));
    const moves = [...r.moves.entries()].sort((a, b) => b[1] - a[1]);
    const out = { moves: new Map(moves), top: moves.slice(0, 3) };
    this.cache.set(key, out);
    return out;
  },

  // Every legal move's probability (UCI -> p), for a player rated `elo` against `oppo`.
  // priorFens: earlier positions, oldest first (Maia uses up to 8 of them). No per-move WDL
  // passes (topK 0), so this costs one forward pass.
  async policy(fen, elo, oppo, priorFens) {
    const model = await this.load();
    const input = { fen, selfElo: elo, oppoElo: oppo, topK: 0 };
    if (priorFens && priorFens.length) input.priorFens = priorFens.slice(-8);
    const r = await this.exclusive(() => model.predict(input));
    return r.moves;
  },

  // Probability of a UCI move, with or without a promotion letter.
  prob(pred, uci) {
    if (!pred || !uci) return null;
    if (pred.moves.has(uci)) return pred.moves.get(uci);
    for (const [k, v] of pred.moves) if (k.slice(0, 4) === uci.slice(0, 4)) return v;
    return 0;
  },

  ratingsOf(rec) {
    const clamp = (r) => Math.max(600, Math.min(2600, r));
    const w = Number(pgnHeader(rec.pgn, 'WhiteElo')) || 1500;
    const b = Number(pgnHeader(rec.pgn, 'BlackElo')) || 1500;
    return { w: clamp(w), b: clamp(b) };
  },

  keyOf(m) { return m.gameUrl + '#' + m.color + '|' + m.ply; },
  get(m) { return this.byMistake.get(this.keyOf(m)) || null; },

  // Picks up results already stored with the games.
  absorb(records) {
    for (const rec of records) {
      if (!rec.maia || rec.maia.v !== MAIA_VERSION) continue;
      for (const [ply, d] of Object.entries(rec.maia.byPly)) this.byMistake.set(rec.meta.url + '#' + rec.meta.color + '|' + ply, d);
    }
  },

  // Computes the missing results for these games' mistakes, costliest first, and stores them.
  async fill(records, onUpdate) {
    if (!this.enabled || this.filling || this.failed) return;
    const todo = [];
    for (const rec of records) {
      for (const m of rec.mistakes) {
        const k = rec.meta.url + '#' + rec.meta.color + '|' + m.ply;
        if (!this.byMistake.has(k)) todo.push({ rec, m, k });
      }
    }
    if (!todo.length) return;
    todo.sort((a, b) => b.m.drop - a.m.drop);
    this.filling = true;
    const dirty = new Set();
    try {
      await this.load();
      let done = 0;
      for (const { rec, m, k } of todo) {
        if (!this.enabled) break;
        const r = this.ratingsOf(rec);
        const elo = r[rec.meta.color];
        const oppo = r[rec.meta.color === 'w' ? 'b' : 'w'];
        const pred = await this.predict(m.fenBefore, elo, oppo);
        const d = {
          b: this.prob(pred, m.bestUci),
          p: this.prob(pred, m.from + m.to + (m.promotion || '')),
          t: pred.top.map(([u, p]) => [u, Math.round(p * 1000) / 1000]),
          elo,
        };
        this.byMistake.set(k, d);
        rec.maia = rec.maia && rec.maia.v === MAIA_VERSION ? rec.maia : { v: MAIA_VERSION, byPly: {} };
        rec.maia.byPly[m.ply] = d;
        dirty.add(rec);
        done++;
        setMaiaStatus(`checking how hard each mistake was… ${done}/${todo.length}`);
        if (done % 15 === 0) { onUpdate && onUpdate(false); await sleep(0); }
      }
      for (const rec of dirty) await Store.put(rec);
      setMaiaStatus('');
    } catch (e) {
      // load() already reported it
    } finally {
      this.filling = false;
      onUpdate && onUpdate(true);
    }
  },

  // Plain-words summary for one mistake (used in the modal and the review).
  sentence(d, bestSan, playedSan) {
    if (!d) return '';
    const diff = difficultyOf(d.b);
    return `<b>${diff.label}:</b> at about ${d.elo}, ${pct(d.b)} of players find <b class="good-move">${escapeHtml(bestSan || '?')}</b>` +
      (playedSan ? `, and ${pct(d.p)} play <b class="bad-move">${escapeHtml(playedSan)}</b> like you did` : '') + '.';
  },
};

function setMaiaStatus(text) {
  const el = document.getElementById('maiaStatus');
  if (el) el.textContent = text ? 'Human difficulty: ' + text : '';
}
