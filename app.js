/* Blunderprint — finds and groups the most common mistakes in a player's Chess.com games.
 * Plain browser JavaScript. Needs the global `Chess` from chess.js 0.10.3 and worker.js.
 */
'use strict';

// ---------------------------------------------------------------- constants

const SKIP_PLIES = 6;              // the first 3 full moves are not evaluated
const MAX_GAMES = 300;
const RECORD_VERSION = 2;        // records older than this are analyzed again
const MATE_CP = 10000;             // centipawn stand-in for a forced mate
const CDN_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/stockfish.js/10.0.2/';
const API = 'https://api.chess.com/pub/player/';
const PIECE_NAMES = { p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' };
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
const PHASES = ['Opening', 'Middlegame', 'Endgame'];
const SEVERITIES = ['Blunder', 'Mistake', 'Inaccuracy'];
const DRAW_RESULTS = ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'];

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- small helpers

function winPercent(cp) {
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

// Per-move accuracy from the Win% lost (Lichess formula).
function moveAccuracy(drop) {
  const acc = 103.1668 * Math.exp(-0.04354 * Math.max(0, drop)) - 3.1669;
  return Math.min(100, Math.max(0, acc));
}

function severityOf(drop) {
  if (drop > 25) return 'Blunder';
  if (drop >= 15) return 'Mistake';
  if (drop >= 10) return 'Inaccuracy';
  return null;
}

function phaseOf(moveNo) {
  if (moveNo <= 12) return 'Opening';
  if (moveNo <= 30) return 'Middlegame';
  return 'Endgame';
}

// Plain-words description of a win chance (0–100, from the player's side).
function standing(win) {
  if (win >= 85) return 'winning';
  if (win >= 65) return 'clearly better';
  if (win >= 55) return 'slightly better';
  if (win > 45) return 'equal';
  if (win > 35) return 'slightly worse';
  if (win > 15) return 'clearly worse';
  return 'losing';
}

function swingText(before, after) {
  const a = standing(before), b = standing(after);
  if (a === b) return 'still ' + a + ', but with less margin';
  return a + ' → ' + b;
}

const SEVERITY_PLAIN = {
  Blunder: 'threw away a big part of your chances',
  Mistake: 'cost you a lot',
  Inaccuracy: 'cost you a little',
};

function formatScore(score) {
  if (score.mate !== null && score.mate !== undefined) return (score.mate > 0 ? '#' : '#-') + Math.abs(score.mate);
  if (Math.abs(score.cp) >= MATE_CP) return score.cp > 0 ? 'won' : 'lost';
  const pawns = score.cp / 100;
  return (pawns > 0 ? '+' : '') + pawns.toFixed(2);
}

function formatDuration(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60);
  if (m < 60) return m + 'm ' + (sec % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function openingFromEcoUrl(url) {
  if (!url) return '';
  const slug = decodeURIComponent(url.split('/openings/')[1] || '').split(/[?#]/)[0];
  // Drop the trailing move list ("-2.Bb2-e6" or "...4.e4-d6") and keep the name.
  return slug.replace(/(\.{3}|-)\d+\..*$/, '').replace(/-/g, ' ').trim();
}

function pgnHeader(pgn, name) {
  const m = pgn.match(new RegExp('\\[' + name + ' "([^"]*)"\\]'));
  return m ? m[1] : '';
}

function gameIdFromUrl(url) {
  const m = String(url).match(/(\d{5,})(?!.*\d{5,})/);
  return m ? m[1] : null;
}

function uciToMove(uci) {
  if (!uci || uci === '(none)') return null;
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined };
}

function uciToSan(fen, uci) {
  const mv = uciToMove(uci);
  if (!mv) return '';
  const c = new Chess(fen);
  const r = c.move(mv);
  return r ? r.san : uci;
}

function pvToSan(fen, pv, maxPlies) {
  const c = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, maxPlies)) {
    const r = c.move(uciToMove(uci));
    if (!r) break;
    out.push(r.san);
  }
  return out;
}

// ---------------------------------------------------------------- activity log

const Log = {
  write(text, kind) {
    const li = document.createElement('li');
    if (kind) li.className = kind;
    const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    li.innerHTML = '<time>' + t + '</time>' + escapeHtml(text);
    const log = $('log');
    log.appendChild(li);
    while (log.children.length > 400) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
    $('logLast').textContent = text.trim();
  },
  info(t) { this.write(t); },
  good(t) { this.write(t, 'good'); },
  warn(t) { this.write(t, 'warn'); },
  bad(t) { this.write(t, 'bad'); },
};

// ---------------------------------------------------------------- storage (IndexedDB, localStorage fallback)

const Store = {
  db: null,
  mode: 'memory',
  memory: new Map(),

  async open() {
    if (window.indexedDB) {
      try {
        this.db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('blunderprint', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('games', { keyPath: 'key' });
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        this.mode = 'indexeddb';
        return;
      } catch (e) { /* fall through */ }
    }
    try {
      localStorage.setItem('bp:test', '1');
      localStorage.removeItem('bp:test');
      this.mode = 'localstorage';
    } catch (e) {
      this.mode = 'memory';
    }
  },

  _tx(mode) { return this.db.transaction('games', mode).objectStore('games'); },
  _req(req) { return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); }); },

  async get(key) {
    if (this.mode === 'indexeddb') return this._req(this._tx('readonly').get(key));
    if (this.mode === 'localstorage') { const v = localStorage.getItem('bp:game:' + key); return v ? JSON.parse(v) : undefined; }
    return this.memory.get(key);
  },

  async put(record) {
    if (this.mode === 'indexeddb') return this._req(this._tx('readwrite').put(record));
    if (this.mode === 'localstorage') {
      try { localStorage.setItem('bp:game:' + record.key, JSON.stringify(record)); }
      catch (e) { Log.warn('Browser storage is full, so this game was not saved.'); }
      return;
    }
    this.memory.set(record.key, record);
  },

  async all() {
    if (this.mode === 'indexeddb') return this._req(this._tx('readonly').getAll());
    if (this.mode === 'localstorage') {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k.startsWith('bp:game:')) out.push(JSON.parse(localStorage.getItem(k)));
      }
      return out;
    }
    return [...this.memory.values()];
  },

  async clear() {
    if (this.mode === 'indexeddb') return this._req(this._tx('readwrite').clear());
    if (this.mode === 'localstorage') {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i).startsWith('bp:game:')) keys.push(localStorage.key(i));
      keys.forEach((k) => localStorage.removeItem(k));
      return;
    }
    this.memory.clear();
  },
};

// ---------------------------------------------------------------- Chess.com API

class UserError extends Error {}

async function fetchJson(url, run) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      if (attempt === 4) throw new UserError('Could not reach Chess.com. Check your connection and try again.');
      Log.warn('Network error, retrying in ' + attempt * 2 + 's…');
      await sleep(attempt * 2000);
      continue;
    }
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (res.status === 429) {
      const wait = Number(res.headers.get('Retry-After')) || attempt * 5;
      Log.warn('Chess.com rate limit hit, waiting ' + wait + 's before trying again…');
      await sleep(wait * 1000);
      if (run && run.stopped) throw new UserError('Stopped.');
      continue;
    }
    if (res.status >= 500 && attempt < 4) {
      Log.warn('Chess.com returned ' + res.status + ', retrying…');
      await sleep(attempt * 2000);
      continue;
    }
    throw new UserError('Chess.com returned an error (' + res.status + ').');
  }
  throw new UserError('Chess.com kept refusing requests (rate limit). Wait a minute and try again.');
}

async function getArchives(username, run) {
  Log.info('Looking up player "' + username + '" on Chess.com…');
  const data = await fetchJson(API + encodeURIComponent(username.toLowerCase()) + '/games/archives', run);
  if (!data) throw new UserError('No Chess.com player named "' + username + '". Check the spelling.');
  const archives = data.archives || [];
  if (!archives.length) throw new UserError('"' + username + '" has no games on Chess.com yet.');
  Log.info('Found ' + archives.length + ' monthly archives.');
  return archives.slice().reverse(); // newest first
}

function monthLabel(archiveUrl) {
  const m = archiveUrl.match(/(\d{4})\/(\d{2})$/);
  if (!m) return archiveUrl;
  return new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleString([], { month: 'short', year: 'numeric' });
}

function toMeta(g, username, forcedColor) {
  const user = (username || '').toLowerCase();
  let color = forcedColor;
  if (!color) {
    if (g.white && g.white.username.toLowerCase() === user) color = 'w';
    else if (g.black && g.black.username.toLowerCase() === user) color = 'b';
    else color = 'w';
  }
  const me = color === 'w' ? g.white : g.black;
  const opp = color === 'w' ? g.black : g.white;
  let result = 'loss';
  if (me.result === 'win') result = 'win';
  else if (DRAW_RESULTS.includes(me.result)) result = 'draw';
  const ecoUrl = g.eco || pgnHeader(g.pgn, 'ECOUrl');
  return {
    url: g.url,
    pgn: g.pgn,
    color,
    player: me.username,
    opponent: opp.username,
    opponentRating: opp.rating,
    result,
    timeClass: g.time_class || 'unknown',
    timeControl: g.time_control || '',
    endTime: g.end_time || 0,
    eco: pgnHeader(g.pgn, 'ECO'),
    opening: openingFromEcoUrl(ecoUrl) || pgnHeader(g.pgn, 'Opening') || 'Unknown opening',
  };
}

async function collectRecentGames(username, count, timeClass, run) {
  const archives = await getArchives(username, run);
  const games = [];
  for (const url of archives) {
    if (run.stopped) break;
    Log.info('Fetching games from ' + monthLabel(url) + '…');
    const data = await fetchJson(url, run);
    const list = ((data && data.games) || [])
      .filter((g) => g.rules === 'chess' && g.pgn)
      .filter((g) => timeClass === 'all' || g.time_class === timeClass)
      .sort((a, b) => b.end_time - a.end_time);
    for (const g of list) {
      if (games.length >= count) break;
      games.push(toMeta(g, username));
    }
    Log.info(monthLabel(url) + ': ' + list.length + ' matching games (' + games.length + '/' + count + ' collected).');
    if (games.length >= count) break;
    await sleep(150); // be polite to the API
  }
  if (!games.length) {
    throw new UserError(timeClass === 'all'
      ? '"' + username + '" has no standard chess games to analyze.'
      : '"' + username + '" has no ' + timeClass + ' games.');
  }
  return games;
}

async function findGameByLink(username, link, run) {
  const id = gameIdFromUrl(link);
  if (!id) throw new UserError('That does not look like a Chess.com game link.');
  const archives = await getArchives(username, run);
  Log.info('Searching ' + username + "'s archives for game " + id + ' (newest first)…');
  for (const url of archives) {
    if (run.stopped) throw new UserError('Stopped.');
    const data = await fetchJson(url, run);
    const g = ((data && data.games) || []).find((x) => gameIdFromUrl(x.url) === id || (x.pgn && x.pgn.includes(id)));
    if (g) {
      Log.good('Found it in ' + monthLabel(url) + '.');
      return g;
    }
    Log.info('Not in ' + monthLabel(url) + '.');
    await sleep(120);
  }
  throw new UserError('Game ' + id + ' is not in ' + username + "'s archives. Check that the username is one of the two players.");
}

// ---------------------------------------------------------------- Stockfish UCI wrapper

// Same loader as worker.js, for a Blob URL worker that pulls Stockfish from the CDN.
const BLOB_SHIM = `
self.SF_BASE = ${JSON.stringify(CDN_BASE)};
(function () {
  var base = self.SF_BASE;
  var hasWasm = typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
  if (self.fetch) {
    var realFetch = self.fetch.bind(self);
    self.fetch = function (input, init) {
      if (typeof input === 'string' && /(^|\\/)stockfish\\.wasm$/.test(input)) input = base + 'stockfish.wasm';
      return realFetch(input, init);
    };
  }
  importScripts(base + (hasWasm ? 'stockfish.wasm.js' : 'stockfish.js'));
})();
`;

class StockfishEngine {
  constructor() {
    this.worker = null;
    this.waiters = [];       // { prefix, resolve }
    this.onLine = null;      // line handler for the running search
    this.queue = Promise.resolve();
    this.ready = null;
  }

  init() {
    if (!this.ready) {
      this.ready = this._boot().catch((e) => { this.ready = null; throw e; });
    }
    return this.ready;
  }

  async _boot() {
    setEngineStatus('loading engine…');
    try {
      await this._start(() => new Worker('worker.js'), 'local worker');
    } catch (e) {
      Log.warn('Local engine worker did not start (' + (e.message || e) + '). Trying the CDN copy…');
      const url = URL.createObjectURL(new Blob([BLOB_SHIM], { type: 'application/javascript' }));
      await this._start(() => new Worker(url), 'CDN worker');
    }
    this.send('setoption name Hash value 32');
    await this._isReady();
    setEngineStatus('engine ready');
  }

  _start(makeWorker, label) {
    return new Promise((resolve, reject) => {
      let w;
      try { w = makeWorker(); } catch (e) { reject(e); return; }
      const fail = (err) => { clearTimeout(timer); this.waiters = []; w.terminate(); reject(err); };
      const timer = setTimeout(() => fail(new Error('timed out')), 25000);
      w.onmessage = (e) => this._handle(String(e.data));
      w.onerror = (e) => {
        e.preventDefault && e.preventDefault();
        fail(new Error(e.message || 'worker error'));
      };
      this.worker = w;
      this._waitFor('uciok').then(() => {
        clearTimeout(timer);
        w.onerror = (e) => Log.bad('Engine error: ' + (e.message || 'unknown'));
        Log.good('Stockfish loaded (' + label + ').');
        resolve();
      });
      w.postMessage('uci');
    });
  }

  _handle(line) {
    for (const part of line.split('\n')) {
      if (!part) continue;
      if (this.onLine) this.onLine(part);
      this.waiters = this.waiters.filter((w) => {
        if (part.startsWith(w.prefix)) { w.resolve(part); return false; }
        return true;
      });
    }
  }

  _waitFor(prefix) {
    return new Promise((resolve) => this.waiters.push({ prefix, resolve }));
  }

  send(cmd) { this.worker.postMessage(cmd); }

  _isReady() {
    const p = this._waitFor('readyok');
    this.send('isready');
    return p;
  }

  newGame() {
    return this._enqueue(async () => { this.send('ucinewgame'); await this._isReady(); });
  }

  /**
   * Evaluates a position. Returns { cp, mate, bestMove, pv, depth }, scored from
   * `pov`'s side ('w' or 'b'); pass nothing for the side to move.
   * cp holds a mate as ±MATE_CP so it can go straight into winPercent().
   */
  evaluatePosition(fen, depth = 12, pov) {
    return this._enqueue(() => this._search(fen, depth, pov));
  }

  _enqueue(job) {
    const p = this.queue.then(job);
    this.queue = p.catch(() => {});
    return p;
  }

  _search(fen, depth, pov) {
    const sideToMove = fen.split(' ')[1];
    return new Promise((resolve) => {
      let last = null;
      const stopTimer = setTimeout(() => this.send('stop'), 60000);
      this.onLine = (line) => {
        if (line.startsWith('info') && line.includes(' score ')) {
          const s = line.match(/ score (cp|mate) (-?\d+)/);
          if (!s) return;
          const bound = / (lower|upper)bound/.test(line);
          if (bound && last) return;
          const d = line.match(/ depth (\d+)/);
          const pv = line.match(/ pv (.+)$/);
          last = {
            kind: s[1],
            value: Number(s[2]),
            depth: d ? Number(d[1]) : 0,
            pv: pv ? pv[1].trim().split(/\s+/) : (last ? last.pv : []),
          };
        } else if (line.startsWith('bestmove')) {
          clearTimeout(stopTimer);
          this.onLine = null;
          const best = line.split(/\s+/)[1];
          let cp = 0;
          let mate = null;
          if (last && last.kind === 'mate') {
            mate = last.value;
            cp = mate > 0 ? MATE_CP : -MATE_CP; // "mate 0" = side to move is mated
            if (mate === 0) mate = null;
          } else if (last) {
            cp = last.value;
          }
          const flip = pov && pov !== sideToMove;
          if (flip) { cp = -cp; if (mate !== null) mate = -mate; }
          resolve({ cp, mate, bestMove: best, pv: last ? last.pv : [], depth: last ? last.depth : 0 });
        }
      };
      this.send('position fen ' + fen);
      this.send('go depth ' + depth);
    });
  }
}

const engine = new StockfishEngine();

function setEngineStatus(text) { $('engineStatus').textContent = text; }

// ---------------------------------------------------------------- board geometry for tactic detection

function boardFromFen(fen) {
  const rows = fen.split(' ')[0].split('/');
  const board = {};
  rows.forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += Number(ch); continue; }
      const sq = 'abcdefgh'[f] + (8 - r);
      board[sq] = { type: ch.toLowerCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' };
      f++;
    }
  });
  return board;
}

function sqXY(sq) { return [sq.charCodeAt(0) - 97, Number(sq[1]) - 1]; }
function xySq(x, y) { return x >= 0 && x < 8 && y >= 0 && y < 8 ? String.fromCharCode(97 + x) + (y + 1) : null; }

// Pieces of `color` that attack `square`.
function attackersOf(board, square, color) {
  const [x, y] = sqXY(square);
  const out = [];
  const at = (sx, sy) => { const s = xySq(sx, sy); return s ? board[s] : undefined; };
  const add = (sx, sy, types) => {
    const p = at(sx, sy);
    if (p && p.color === color && types.includes(p.type)) out.push({ square: xySq(sx, sy), type: p.type });
  };
  const dir = color === 'w' ? -1 : 1; // a white pawn attacks from one rank below
  add(x - 1, y + dir, 'p'); add(x + 1, y + dir, 'p');
  for (const [dx, dy] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) add(x + dx, y + dy, 'n');
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (dx || dy) add(x + dx, y + dy, 'k');
  const rays = [[1, 0, 'rq'], [-1, 0, 'rq'], [0, 1, 'rq'], [0, -1, 'rq'], [1, 1, 'bq'], [1, -1, 'bq'], [-1, 1, 'bq'], [-1, -1, 'bq']];
  for (const [dx, dy, types] of rays) {
    let sx = x + dx, sy = y + dy;
    while (xySq(sx, sy)) {
      const p = at(sx, sy);
      if (p) {
        if (p.color === color && types.includes(p.type)) out.push({ square: xySq(sx, sy), type: p.type });
        break;
      }
      sx += dx; sy += dy;
    }
  }
  return out;
}

/**
 * After the player's move, did the opponent's best reply win material for free?
 * True when that reply captures a player's piece (knight or bigger) that is either
 * undefended or worth more than the capturing piece.
 */
function detectHungPiece(fenAfter, oppBestUci, playerColor) {
  const mv = uciToMove(oppBestUci);
  if (!mv) return null;
  const board = boardFromFen(fenAfter);
  const victim = board[mv.to];
  const attacker = board[mv.from];
  if (!victim || !attacker || victim.color !== playerColor || victim.type === 'k') return null;
  const value = PIECE_VALUES[victim.type];
  if (value < 3) return null;
  const defenders = attackersOf(board, mv.to, playerColor);
  if (defenders.length === 0 || value > PIECE_VALUES[attacker.type]) {
    return 'hung ' + PIECE_NAMES[victim.type].toLowerCase() + ' on ' + mv.to;
  }
  return null;
}

// ---------------------------------------------------------------- game analysis

function positionsOf(pgn) {
  const chess = new Chess();
  if (!chess.load_pgn(pgn, { sloppy: true })) throw new Error('Could not read the PGN.');
  const moves = chess.history({ verbose: true });
  const startFen = chess.header().FEN;
  const replay = startFen ? new Chess(startFen) : new Chess();
  const fens = [replay.fen()];
  for (const m of moves) {
    replay.move({ from: m.from, to: m.to, promotion: m.promotion });
    fens.push(replay.fen());
  }
  return { moves, fens };
}

// Scores a position from `pov`, using the engine unless the game is already over.
async function scorePosition(fen, depth, pov) {
  const c = new Chess(fen);
  const stm = fen.split(' ')[1];
  if (c.in_checkmate()) {
    const cp = stm === pov ? -MATE_CP : MATE_CP;
    return { cp, mate: null, bestMove: null, pv: [], depth: 0 };
  }
  if (c.in_stalemate() || c.insufficient_material()) {
    return { cp: 0, mate: null, bestMove: null, pv: [], depth: 0 };
  }
  return engine.evaluatePosition(fen, depth, pov);
}

async function analyzeGame(meta, depth, run, onStep) {
  const { moves, fens } = positionsOf(meta.pgn);
  const color = meta.color;
  const plies = [];
  for (let i = SKIP_PLIES; i < moves.length; i++) {
    if (fens[i].split(' ')[1] === color) plies.push(i);
  }

  await engine.newGame();
  const scores = new Map();
  const drops = [];
  const mistakes = [];
  let step = 0;

  const getScore = async (idx) => {
    if (!scores.has(idx)) {
      const t0 = performance.now();
      scores.set(idx, await scorePosition(fens[idx], depth, color));
      run.recordEvalTime(performance.now() - t0);
    }
    return scores.get(idx);
  };

  for (const i of plies) {
    while (run.paused && !run.stopped) await sleep(200);
    if (run.stopped) return null;

    const mv = moves[i];
    const moveNo = Math.floor(i / 2) + 1;
    const label = moveNo + (color === 'w' ? '. ' : '... ') + mv.san;
    onStep({ step: ++step, total: plies.length, label });

    const before = await getScore(i);
    const after = await getScore(i + 1);
    const winBefore = winPercent(before.cp);
    const winAfter = winPercent(after.cp);
    // Playing the engine's own choice is never a mistake, even when two searches disagree a little.
    const playedBest = before.bestMove && before.bestMove.slice(0, 4) === mv.from + mv.to;
    const drop = playedBest ? 0 : winBefore - winAfter;
    drops.push(Math.max(0, drop));

    const severity = severityOf(drop);
    if (!severity) continue;

    let tactic = 'Positional';
    let tacticDetail = '';
    const hadMate = before.mate !== null && before.mate > 0;
    const stillMate = after.mate !== null && after.mate > 0;
    const facesMate = (after.mate !== null && after.mate < 0) || after.cp <= -MATE_CP;
    const facedMate = before.mate !== null && before.mate < 0;
    if (facesMate && !facedMate) {
      tactic = 'Walked into mate';
      tacticDetail = after.mate ? 'allowed mate in ' + Math.abs(after.mate) : 'allowed mate';
    } else if (hadMate && !stillMate) {
      tactic = 'Missed mate';
      tacticDetail = 'had mate in ' + before.mate;
    } else {
      const hung = detectHungPiece(fens[i + 1], after.bestMove, color);
      if (hung) { tactic = 'Hung piece'; tacticDetail = hung; }
    }

    const bestSan = uciToSan(fens[i], before.bestMove);
    const mistake = {
      gameUrl: meta.url,
      opening: meta.opening,
      eco: meta.eco,
      timeClass: meta.timeClass,
      color,
      ply: i,
      moveNo,
      san: mv.san,
      from: mv.from,
      to: mv.to,
      piece: PIECE_NAMES[mv.piece],
      fenBefore: fens[i],
      fenAfter: fens[i + 1],
      before: { cp: before.cp, mate: before.mate },
      after: { cp: after.cp, mate: after.mate },
      winBefore,
      winAfter,
      drop,
      severity,
      phase: phaseOf(moveNo),
      tactic,
      tacticDetail,
      bestUci: before.bestMove,
      bestSan,
      bestLine: pvToSan(fens[i], before.pv || [], 6),
      replyUci: after.bestMove,
      replySan: uciToSan(fens[i + 1], after.bestMove),
    };
    mistakes.push(mistake);
    const mark = severity === 'Blunder' ? '??' : severity === 'Mistake' ? '?' : '?!';
    Log[severity === 'Blunder' ? 'bad' : 'warn'](
      '  ' + label + mark + ' ' + severity.toLowerCase() + ', −' + drop.toFixed(1) + '% (best was ' + (bestSan || '?') + ')' +
      (tactic !== 'Positional' ? ' · ' + tacticDetail : ''));
  }

  // Fill in the few positions the loop above did not need, so the review has an eval for every move.
  for (let idx = SKIP_PLIES; idx < fens.length; idx++) {
    if (scores.has(idx)) continue;
    while (run.paused && !run.stopped) await sleep(200);
    if (run.stopped) return null;
    onStep({ step, total: plies.length, label: 'remaining positions' });
    await getScore(idx);
  }
  const positions = fens.map((f, idx) => {
    const sc = scores.get(idx);
    if (!sc) return null;
    const sign = color === 'w' ? 1 : -1;
    return {
      cp: sc.cp * sign,
      mate: sc.mate === null ? null : sc.mate * sign,
      best: sc.bestMove || null,
      pv: (sc.pv || []).slice(0, 8),
    };
  });

  const accuracy = drops.length ? drops.reduce((s, d) => s + moveAccuracy(d), 0) / drops.length : null;
  return {
    key: meta.url + '#' + color,
    version: RECORD_VERSION,
    positions,
    depth,
    analyzedAt: Date.now(),
    username: (meta.player || '').toLowerCase(),
    meta: { ...meta, pgn: undefined },
    pgn: meta.pgn,
    movesAnalyzed: plies.length,
    accuracy,
    mistakes,
  };
}

// ---------------------------------------------------------------- run controller

const state = {
  run: null,            // the analysis in progress
  runRecords: [],       // records from the latest analysis
  scope: 'run',
  username: '',
  sort: { key: 'drop', dir: -1 },
  flipped: false,
  current: null,        // mistake shown in the modal
  view: 'before',
};

class Run {
  constructor() {
    this.paused = false;
    this.stopped = false;
    this.evalTimes = [];
    this.startedAt = Date.now();
  }
  recordEvalTime(ms) {
    this.evalTimes.push(ms);
    if (this.evalTimes.length > 60) this.evalTimes.shift();
  }
  avgEvalMs() {
    if (!this.evalTimes.length) return 400;
    return this.evalTimes.reduce((a, b) => a + b, 0) / this.evalTimes.length;
  }
}

function showError(msg) {
  const el = $('error');
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = msg;
  el.classList.remove('hidden');
}

function setRunning(running) {
  $('startBtn').disabled = running;
  $('pauseBtn').disabled = !running;
  $('stopBtn').disabled = !running;
  $('pauseBtn').textContent = 'Pause';
  $('progressWrap').classList.toggle('hidden', !running && !state.run);
  if (!running && Maia.enabled) setTimeout(renderDashboard, 0);
}

function setProgress(fraction, text, sub, eta) {
  $('progressWrap').classList.remove('hidden');
  $('progressBar').style.width = Math.max(0, Math.min(100, fraction * 100)).toFixed(1) + '%';
  if (text !== undefined) $('progressText').textContent = text;
  if (sub !== undefined) $('progressSub').textContent = sub;
  if (eta !== undefined) $('etaText').textContent = eta;
}

function readDepth() {
  const d = Math.round(Number($('depth').value));
  return Math.min(22, Math.max(6, isFinite(d) ? d : 12));
}

async function start() {
  showError('');
  const tab = document.querySelector('.tab.active').dataset.tab;
  const username = $('username').value.trim();
  const depth = readDepth();
  $('depth').value = depth;

  if (tab === 'recent' && !/^[A-Za-z0-9_-]{3,25}$/.test(username)) {
    showError('Enter a valid Chess.com username (3–25 letters, numbers, - or _).');
    return;
  }

  if (/^[A-Za-z0-9_-]{3,25}$/.test(username)) UserPicker.remember(username);
  state.username = username;
  const run = new Run();
  state.run = run;
  setRunning(true);
  $('log').innerHTML = '';

  try {
    let metas;
    if (tab === 'recent') {
      const count = Math.min(MAX_GAMES, Math.max(1, Math.round(Number($('gameCount').value)) || 50));
      $('gameCount').value = count;
      setProgress(0, 'Fetching games from Chess.com…', '', '');
      metas = await collectRecentGames(username, count, $('timeClass').value, run);
      Log.good('Collected ' + metas.length + ' games. Starting analysis at depth ' + depth + '.');
    } else {
      metas = [await singleGameMeta(username, run)];
    }
    if (run.stopped) throw new UserError('Stopped.');
    await analyzeAll(metas, depth, run);
    if (tab === 'single' && !run.stopped && state.runRecords[0]) Review.open(state.runRecords[0], 0);
  } catch (e) {
    if (e instanceof UserError) {
      if (e.message !== 'Stopped.') showError(e.message);
      Log.bad(e.message);
    } else {
      console.error(e);
      showError('Something went wrong: ' + (e.message || e));
      Log.bad('Error: ' + (e.message || e));
    }
  } finally {
    state.run = null;
    setRunning(false);
    refreshLibrary();
  }
}

async function singleGameMeta(username, run) {
  const input = $('singleInput').value.trim();
  const side = $('singleSide').value;
  if (!input) throw new UserError('Paste a Chess.com game link or a PGN.');

  const looksLikePgn = input.startsWith('[') || /\b1\.\s*[a-hKQRBNO]/.test(input);
  if (looksLikePgn) {
    const test = new Chess();
    if (!test.load_pgn(input, { sloppy: true })) throw new UserError('That PGN could not be read.');
    const h = test.header();
    let color = side === 'auto' ? null : side;
    if (!color) {
      const u = username.toLowerCase();
      if (h.Black && h.Black.toLowerCase() === u) color = 'b';
      else color = 'w';
      if (u && (h.White || '').toLowerCase() !== u && (h.Black || '').toLowerCase() !== u) {
        Log.warn('Username is not in the PGN, so analyzing White. Pick a side to change this.');
      }
    }
    const resultTag = h.Result || '*';
    const result = resultTag === '1/2-1/2' ? 'draw' : (resultTag === '1-0') === (color === 'w') && resultTag !== '*' ? 'win' : resultTag === '*' ? 'draw' : 'loss';
    const url = h.Link || (h.Site && /^https?:/.test(h.Site) ? h.Site : 'pgn:' + hashString(input));
    Log.info('Read PGN: ' + (h.White || '?') + ' vs ' + (h.Black || '?') + '.');
    return {
      url,
      pgn: input,
      color,
      player: color === 'w' ? h.White || 'White' : h.Black || 'Black',
      opponent: color === 'w' ? h.Black || 'Black' : h.White || 'White',
      result,
      timeClass: 'unknown',
      timeControl: h.TimeControl || '',
      endTime: Date.parse((h.Date || '').replace(/\./g, '-')) / 1000 || 0,
      eco: h.ECO || '',
      opening: openingFromEcoUrl(h.ECOUrl) || h.Opening || 'Unknown opening',
    };
  }

  if (!/chess\.com/i.test(input)) throw new UserError('Paste a chess.com game link (or a PGN).');
  if (!/^[A-Za-z0-9_-]{3,25}$/.test(username)) {
    throw new UserError('Enter the Chess.com username of one of the players, so the game can be found in their archive.');
  }

  // Already stored? Then there is nothing to download.
  const id = gameIdFromUrl(input);
  const stored = (await Store.all()).find((r) => gameIdFromUrl(r.meta.url) === id && (side === 'auto' || r.meta.color === side));
  if (stored) {
    Log.good('This game is already stored in your browser.');
    return { ...stored.meta, pgn: stored.pgn };
  }

  setProgress(0, 'Searching for the game…', '', '');
  const g = await findGameByLink(username, input, run);
  return toMeta(g, username, side === 'auto' ? null : side);
}

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

async function analyzeAll(metas, depth, run) {
  // Work out which games are already stored.
  const cached = [];
  for (const m of metas) cached.push(await Store.get(m.url + '#' + m.color));
  const fresh = cached.map((r) => !(r && r.depth >= depth && r.version >= RECORD_VERSION));
  const freshCount = fresh.filter(Boolean).length;
  if (freshCount < metas.length) Log.good((metas.length - freshCount) + ' of ' + metas.length + ' games are already stored and will not be evaluated again.');

  state.runRecords = [];
  state.scope = 'run';
  $('scope').value = 'run';
  if (freshCount > 0) {
    setProgress(0, 'Loading Stockfish…', '', '');
    Log.info('Loading Stockfish…');
    await engine.init();
  }

  let doneFresh = 0;
  let positionsPerGame = 60;
  for (let gi = 0; gi < metas.length; gi++) {
    if (run.stopped) break;
    const meta = metas[gi];
    const title = 'Game ' + (gi + 1) + '/' + metas.length + ' vs ' + meta.opponent;

    if (!fresh[gi]) {
      state.runRecords.push(cached[gi]);
      Log.info(title + ': loaded from storage (' + cached[gi].mistakes.length + ' mistakes).');
      setProgress((gi + 1) / metas.length, title + ' (stored)', '', '');
      continue;
    }

    Log.info(title + ' · ' + meta.opening + ' · playing ' + (meta.color === 'w' ? 'White' : 'Black') + '…');
    const record = await analyzeGame(meta, depth, run, ({ step, total, label }) => {
      const remainingFresh = freshCount - doneFresh - 1;
      const remainingEvals = (total - step + 1) * 1.05 + remainingFresh * positionsPerGame;
      const eta = 'about ' + formatDuration((remainingEvals * run.avgEvalMs()) / 1000) + ' left';
      const fraction = (gi + step / Math.max(1, total)) / metas.length;
      setProgress(fraction, title, 'Move ' + step + '/' + total + ' · evaluating ' + label + ' at depth ' + depth +
        ' · ' + (run.avgEvalMs() / 1000).toFixed(2) + 's per position', run.paused ? 'paused' : eta);
    });
    if (!record) break; // stopped
    positionsPerGame = (positionsPerGame + record.movesAnalyzed * 1.05) / 2;
    doneFresh++;
    await Store.put(record);
    state.runRecords.push(record);
    Log.good(title + ' done: ' + record.mistakes.length + ' mistakes, accuracy ' +
      (record.accuracy !== null ? record.accuracy.toFixed(1) + '%' : 'n/a') + '. Saved to browser storage.');
    renderDashboard();
  }

  if (run.evalTimes.length >= 20) {
    localStorage.setItem('bp:secPerPos:' + depth, (run.avgEvalMs() / 1000).toFixed(3));
    updateEstimate();
  }
  if (run.stopped) {
    Log.warn('Stopped. Finished games are saved.');
    setProgress(1, 'Stopped', '', '');
  } else {
    Log.good('All done. ' + state.runRecords.length + ' games analyzed.');
    setProgress(1, 'Done: ' + state.runRecords.length + ' games', '', 'took ' + formatDuration((Date.now() - run.startedAt) / 1000));
  }
  renderDashboard();
}

// ---------------------------------------------------------------- dashboard

async function recordsInScope() {
  if (state.scope === 'run') return state.runRecords;
  if (state.scope.startsWith('game:')) {
    const r = await Store.get(state.scope.slice(5));
    return r ? [r] : [];
  }
  const user = (state.username || $('username').value.trim()).toLowerCase();
  const all = (await Store.all()).filter((r) => !user || r.username === user);
  const lastN = { last100: 100, last300: 300 }[state.scope];
  if (lastN) return all.sort((a, b) => (b.meta.endTime || 0) - (a.meta.endTime || 0)).slice(0, lastN);
  return all;
}

function countBy(items, keyFn) {
  const m = new Map();
  for (const it of items) { const k = keyFn(it); m.set(k, (m.get(k) || 0) + 1); }
  return m;
}

function renderBars(el, rows, opts = {}) {
  if (!rows.length) { el.innerHTML = '<p class="hint">No data yet.</p>'; return; }
  const max = Math.max(...rows.map((r) => r.value), 1);
  el.innerHTML = rows.map((r) => `
    <div class="bar-row" title="${escapeHtml(r.title || r.label)}">
      <div class="bar-label">${escapeHtml(r.label)}</div>
      <div class="bar-track"><div class="bar-fill ${opts.cls || ''}" style="width:${(r.value / max) * 100}%">
        ${r.stack ? r.stack.map((s) => `<span class="seg ${s.cls}" style="width:${r.value ? (s.value / r.value) * 100 : 0}%"></span>`).join('') : ''}
      </div></div>
      <div class="bar-value">${r.value}${r.extra ? ' <small>' + escapeHtml(r.extra) + '</small>' : ''}</div>
    </div>`).join('');
}

function severityStack(list) {
  return SEVERITIES.map((s) => ({ cls: s.toLowerCase(), value: list.filter((m) => m.severity === s).length }));
}

async function renderDashboard() {
  const records = (await recordsInScope()).filter(Boolean);
  const dash = $('dashboard');
  dash.classList.toggle('hidden', !records.length && state.scope === 'run');
  $('howto').classList.toggle('hidden', records.length > 0);

  const titles = { run: 'Results: current analysis', last100: 'Results: your last 100 stored games', last300: 'Results: your last 300 stored games', stored: 'Results: all stored games' };
  $('scopeTitle').textContent = state.scope.startsWith('game:')
    ? 'Results: ' + (records[0] ? records[0].meta.player + ' vs ' + records[0].meta.opponent : 'game')
    : titles[state.scope];

  const ins = buildInsights(records);
  const mistakes = ins.all;
  const blunders = mistakes.filter((m) => m.severity === 'Blunder');
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

  // ---- summary cards
  $('cTotal').textContent = mistakes.length;
  $('cTotalSub').textContent = records.length
    ? plural(blunders.length, 'blunder') + ', ' + plural(mistakes.filter((m) => m.severity === 'Mistake').length, 'mistake') + ', ' +
      plural(mistakes.filter((m) => m.severity === 'Inaccuracy').length, 'inaccuracy').replace('inaccuracys', 'inaccuracies') +
      ' · ' + (mistakes.length / records.length).toFixed(1) + ' per game'
    : '';

  const accs = records.map((r) => r.accuracy).filter((a) => a !== null && a !== undefined);
  $('cAcc').textContent = accs.length ? (accs.reduce((a, b) => a + b, 0) / accs.length).toFixed(1) + '%' : '–';
  const res = countBy(records, (r) => r.meta.result);
  const wins = res.get('win') || 0;
  $('cAccSub').textContent = records.length
    ? wins + 'W · ' + (res.get('draw') || 0) + 'D · ' + (res.get('loss') || 0) + 'L (' + Math.round((wins / records.length) * 100) + '% wins)'
    : '';

  const wp = ins.weakestPhase;
  $('cPhase').textContent = wp && wp.mistakes ? wp.phase : '–';
  $('cPhaseSub').textContent = wp && wp.mistakes
    ? wp.rate.toFixed(1) + ' mistakes per 100 moves there'
    : '';

  const pool = blunders.length ? blunders : mistakes;
  const byPiece = countBy(pool, (m) => m.piece);
  const worstPiece = [...byPiece.entries()].sort((a, b) => b[1] - a[1])[0];
  $('cPiece').textContent = worstPiece ? worstPiece[0] : '–';
  $('cPieceSub').textContent = worstPiece ? worstPiece[1] + ' of ' + pool.length + ' ' + (blunders.length ? 'blunders' : 'mistakes') : '';

  $('cConv').textContent = ins.winning.length ? Math.round((ins.converted.length / ins.winning.length) * 100) + '%' : '–';
  $('cConvSub').textContent = ins.winning.length
    ? 'won ' + ins.converted.length + ' of ' + plural(ins.winning.length, 'game') + ' where you were clearly winning'
    : 'you were not clearly winning in any game yet';

  const held = ins.endgames.filter((e) => e.held).length;
  $('cEnd').textContent = ins.endgames.length ? Math.round((held / ins.endgames.length) * 100) + '%' : '–';
  const worstType = [...ins.endgameTypes.values()].filter((t) => t.n >= 2 && t.held < t.n).sort((a, b) => a.held / a.n - b.held / b.n)[0];
  $('cEndSub').textContent = ins.endgames.length
    ? held + ' of ' + plural(ins.endgames.length, 'endgame') + ' went fine' + (worstType ? ' · trickiest: ' + worstType.type.toLowerCase() + 's' : '')
    : 'no endgames reached yet';

  const ck = ins.clock;
  if (ck.lowRate !== null && ck.lowMoves >= 10) {
    $('cClock').textContent = ck.lowRate.toFixed(1);
    const ratio = ck.normalRate ? ck.lowRate / ck.normalRate : null;
    $('cClockSub').textContent = 'mistakes per 100 moves when short on time, against ' + (ck.normalRate || 0).toFixed(1) + ' normally' +
      (ratio && ratio >= 1.5 ? ': ' + ratio.toFixed(1) + '× worse' : '');
  } else {
    $('cClock').textContent = '–';
    $('cClockSub').textContent = ck.games ? 'you were rarely short on time' : 'no clock data in these games';
  }

  const top = ins.leaks[0];
  $('cLeak').textContent = top ? top.def.label : '–';
  $('cLeakSub').textContent = top ? 'happened in ' + top.games.size + ' of your ' + plural(records.length, 'game') : 'nothing repeats yet';
  renderCoach(ins, records);

  // ---- leaks
  state.leakExamples = [];
  $('leaks').innerHTML = ins.leaks.length ? ins.leaks.slice(0, 6).map((l, i) => {
    const ex = l.examples.slice(0, 4).map((m) => {
      state.leakExamples.push(m);
      return `<button class="chip ex" data-ex="${state.leakExamples.length - 1}"><span class="tag ${m.severity.toLowerCase()}">${m.moveNo}${m.color === 'w' ? '.' : '…'} ${escapeHtml(m.san)}</span> −${m.drop.toFixed(0)}%</button>`;
    }).join('');
    return `<article class="leak">
      <div class="leak-rank">${i + 1}.</div>
      <div class="leak-body">
        <div class="leak-title">${escapeHtml(l.def.label)} <span class="leak-kind">${l.kind === 'pattern' ? 'on the board' : 'when it happens'}</span></div>
        <div class="leak-stats">Happened <b>${l.count} ${l.count === 1 ? 'time' : 'times'}</b> in ${l.games.size} of your ${plural(records.length, 'game')}, each time costing about ${(l.cost / l.count).toFixed(0)}% of your winning chances.</div>
        <p class="leak-why">${escapeHtml(l.def.why)}</p>
        <p class="leak-fix"><b>Try this:</b> ${escapeHtml(l.def.fix)}</p>
        <div class="chips">${ex}</div>
        <button class="btn small practice-leak" data-practice="${escapeHtml(l.kind === 'pattern' ? l.key : 'situation:' + l.key)}">Practice this →</button>
      </div>
    </article>`;
  }).join('') : '<p class="hint">Not enough data yet. Patterns show once they repeat across games.</p>';

  // ---- slipped wins
  $('slipsPanel').classList.toggle('hidden', !ins.slips.length);
  $('slips').innerHTML = ins.slips.map((s, i) => `<button class="chip slip" data-slip="${i}">vs ${escapeHtml(s.rec.meta.opponent)}: ${s.moveNo}${s.rec.meta.color === 'w' ? '.' : '…'} ${escapeHtml(s.san)}</button>`).join('');
  state.slips = ins.slips;

  // ---- charts
  const stackRow = (label, list, extra) => ({ label, value: list.length, stack: severityStack(list), extra });
  renderBars($('chPattern'), PATTERN_ORDER
    .map((p) => stackRow(PATTERNS[p].label, mistakes.filter((m) => m.pattern === p)))
    .filter((r) => r.value).sort((a, b) => b.value - a.value));
  renderBars($('chSituation'), Object.keys(SITUATIONS)
    .map((s) => stackRow(SITUATIONS[s].label, mistakes.filter((m) => m.situations.includes(s))))
    .concat([stackRow('Normal conditions', mistakes.filter((m) => !m.situations.length))])
    .filter((r) => r.value).sort((a, b) => b.value - a.value));
  renderBars($('chPhase'), ins.phaseRates.map((r) => ({
    label: r.phase,
    value: r.mistakes,
    stack: severityStack(mistakes.filter((m) => m.phase === r.phase)),
    extra: r.moves ? r.rate.toFixed(1) + '/100' : '',
  })));
  renderBars($('chPiece'), Object.values(PIECE_NAMES).map((p) => stackRow(p, mistakes.filter((m) => m.piece === p))));

  const openings = new Map();
  for (const r of records) {
    const name = (r.meta.opening || 'Unknown opening') + ' as ' + (r.meta.color === 'w' ? 'White' : 'Black');
    if (!openings.has(name)) openings.set(name, { games: 0, mistakes: [], eco: r.meta.eco });
    const o = openings.get(name);
    o.games++;
  }
  for (const m of mistakes) {
    const name = (m.opening || 'Unknown opening') + ' as ' + (m.color === 'w' ? 'White' : 'Black');
    if (openings.has(name)) openings.get(name).mistakes.push(m);
  }
  const topOpenings = [...openings.entries()]
    .filter(([, o]) => o.mistakes.length)
    .sort((a, b) => b[1].mistakes.reduce((s, m) => s + m.drop, 0) - a[1].mistakes.reduce((s, m) => s + m.drop, 0))
    .slice(0, 5);
  renderBars($('chOpening'), topOpenings.map(([name, o]) => ({
    label: (o.eco ? o.eco + ' ' : '') + name,
    title: name,
    value: o.mistakes.length,
    extra: (o.mistakes.length / o.games).toFixed(1) + '/game · ' + plural(o.games, 'game'),
    stack: severityStack(o.mistakes),
  })));

  // ---- filter options
  const fill = (id, entries, first) => {
    const sel = $(id);
    const cur = sel.value;
    sel.innerHTML = `<option value="">${first}</option>` + entries.map(([v, l]) => `<option value="${v}">${escapeHtml(l)}</option>`).join('');
    sel.value = entries.some(([v]) => v === cur) ? cur : '';
  };
  fill('fPattern', PATTERN_ORDER.filter((p) => mistakes.some((m) => m.pattern === p)).map((p) => [p, PATTERNS[p].label]), 'All patterns');
  fill('fSituation', Object.keys(SITUATIONS).filter((s) => mistakes.some((m) => m.situations.includes(s))).map((s) => [s, SITUATIONS[s].label]).concat([['normal', 'Normal conditions']]), 'All situations');

  state.allMistakes = mistakes;
  Practice.updatePanel(mistakes);
  Puzzles.updatePanel(mistakes, records);
  Stats.render(records);
  Strength.render(records);
  CoachReport.update(records);
  Maia.absorb(records);
  renderTable();
  if ($('startBtn').disabled) return; // analysis still running: Maia runs once it is done (see setRunning)
  if (Maia.enabled && !Maia.filling && records.some((r) => r.mistakes.some((m) => !Maia.get({ gameUrl: r.meta.url, color: r.meta.color, ply: m.ply })))) {
    Maia.fill(records, (final) => (final ? renderDashboard() : renderTable()));
  }
}

// Plain-language summary at the top of the results.
function renderCoach(ins, records) {
  const el = $('coach');
  if (!records.length) { el.innerHTML = ''; return; }
  const n = records.length;
  const serious = ins.all.filter((m) => m.severity !== 'Inaccuracy');
  const blunders = ins.all.filter((m) => m.severity === 'Blunder').length;
  const perGame = serious.length / n;
  const plural = (k, word) => k + ' ' + word + (k === 1 ? '' : 's');

  let headline;
  if (!serious.length) headline = `Clean play. In ${plural(n, 'game')} you made no serious mistakes, only ${plural(ins.all.length, 'small inaccuracy').replace('inaccuracys', 'inaccuracies')}.`;
  else headline = `In ${plural(n, 'game')} you made ${plural(serious.length, 'serious mistake')} (${plural(blunders, 'blunder')}), about ${perGame.toFixed(1)} per game.` +
    (perGame <= 1 ? ' That is solid.' : perGame <= 2.5 ? ' Cutting just one per game would win you noticeably more games.' : ' Most of your games are decided by these moments, so this is where the easy rating points are.');

  const facts = [];
  const wp = ins.weakestPhase;
  const phases = ins.phaseRates.filter((r) => r.moves >= 20);
  const best = phases.slice().sort((a, b) => a.rate - b.rate)[0];
  if (wp && wp.mistakes && best && best.phase !== wp.phase && wp.rate > best.rate * 1.3) {
    facts.push(`You go wrong most in the <b>${wp.phase.toLowerCase()}</b>: about ${wp.rate.toFixed(0)} mistakes per 100 moves, against ${best.rate.toFixed(0)} in the ${best.phase.toLowerCase()}.`);
  }
  if (ins.winning.length >= 2) {
    const pct = Math.round((ins.converted.length / ins.winning.length) * 100);
    facts.push(pct >= 80
      ? `When you get a winning position you usually finish the job (${pct}% of the time).`
      : `You were clearly winning in ${plural(ins.winning.length, 'game')} but won only ${ins.converted.length} (${pct}%). Converting won positions is a big opportunity.`);
  }
  const ck = ins.clock;
  if (ck.lowRate !== null && ck.lowMoves >= 10 && ck.normalRate && ck.lowRate / ck.normalRate >= 1.5) {
    facts.push(`Your play gets about <b>${(ck.lowRate / ck.normalRate).toFixed(1)}× worse when you are short on time</b>, so spend less time early in the game.`);
  }
  const hasty = ins.bySituation.get('hasty');
  if (hasty && hasty.count >= 3 && hasty.count / ins.all.length >= 0.25) {
    facts.push(`${Math.round((hasty.count / ins.all.length) * 100)}% of your mistakes were played quickly while you still had time on the clock. Slowing down in sharp positions will help.`);
  }

  // Human difficulty (Maia): mistakes most players at your level would not make are the cheapest to fix.
  const judged = ins.all.filter((m) => m.severity !== 'Inaccuracy' && Maia.get(m));
  if (Maia.enabled && judged.length >= 3) {
    const easy = judged.filter((m) => Maia.get(m).b >= 0.4).length;
    const hard = judged.filter((m) => Maia.get(m).b < 0.15).length;
    facts.push((easy
      ? `<b>${easy} of your ${judged.length} serious mistakes</b> had a best move that most players at your rating find. Those are the cheapest points to win back.`
      : `None of your ${judged.length} serious mistakes was an easy one: in each, fewer than 40% of players at your rating find the best move.`) +
      (hard ? ` ${hard} ${hard === 1 ? 'was' : 'were'} hard for anyone at your level, so don't worry about ${hard === 1 ? 'it' : 'them'} much.` : ''));
  }
  const todo = ins.leaks.slice(0, 3).map((l) => `<li><b>${escapeHtml(l.def.label)}</b>: ${plural(l.count, 'time')} in ${l.games.size} ${l.games.size === 1 ? 'game' : 'games'}. ${escapeHtml(l.def.fix)}</li>`);

  el.innerHTML = `
    <p class="coach-headline">${headline}</p>
    ${facts.length ? `<ul class="coach-facts">${facts.map((f) => '<li>' + f + '</li>').join('')}</ul>` : ''}
    ${todo.length ? `<div class="coach-todo"><h4>What to work on</h4><ol>${todo.join('')}</ol></div>` : ''}`;
}

// Rough time estimate for the "games" control.
function updateEstimate() {
  const n = Math.min(MAX_GAMES, Math.max(1, Math.round(Number($('gameCount').value)) || 0));
  const depth = readDepth();
  const measured = Number(localStorage.getItem('bp:secPerPos:' + depth));
  const perPos = measured > 0 ? measured : 0.05 * Math.pow(1.45, depth - 10);
  const sec = n * 70 * perPos;
  document.querySelectorAll('.preset').forEach((b) => b.classList.toggle('active', Number(b.dataset.count) === n));
  $('estimate').textContent = n ? `${n} ${n === 1 ? 'game' : 'games'} at depth ${depth} takes about ${formatDuration(Math.max(5, sec))}. Games already stored are instant. You can pause or stop at any time.` : '';
}

function renderTable() {
  const mistakes = state.allMistakes || [];
  const f = {
    severity: $('fSeverity').value,
    phase: $('fPhase').value,
    piece: $('fPiece').value,
    pattern: $('fPattern').value,
    situation: $('fSituation').value,
    opening: $('fOpening').value.trim().toLowerCase(),
  };
  const top = mistakes
    .filter((m) => (!f.severity || m.severity === f.severity) &&
      (!f.phase || m.phase === f.phase) &&
      (!f.piece || m.piece === f.piece) &&
      (!f.pattern || m.pattern === f.pattern) &&
      (!f.situation || (f.situation === 'normal' ? !m.situations.length : m.situations.includes(f.situation))) &&
      (!f.opening || (m.opening + ' ' + m.eco).toLowerCase().includes(f.opening)))
    .sort((a, b) => b.drop - a.drop)
    .slice(0, 100)
    .map((m, i) => ({ ...m, rank: i + 1 }));

  const { key, dir } = state.sort;
  const sevOrder = { Blunder: 0, Mistake: 1, Inaccuracy: 2 };
  const phaseOrder = { Opening: 0, Middlegame: 1, Endgame: 2 };
  const found = (m) => { const d = Maia.get(m); return d ? d.b : -1; };
  const val = (m) => key === 'severity' ? sevOrder[m.severity] : key === 'phase' ? phaseOrder[m.phase] : key === 'pattern' ? PATTERNS[m.pattern].label : key === 'found' ? found(m) : m[key];
  top.sort((a, b) => {
    const va = val(a), vb = val(b);
    if (va < vb) return -dir;
    if (va > vb) return dir;
    return a.rank - b.rank;
  });

  document.querySelectorAll('#mistakeTable th.sortable').forEach((th) => {
    th.classList.toggle('asc', th.dataset.sort === key && dir === 1);
    th.classList.toggle('desc', th.dataset.sort === key && dir === -1);
  });

  state.tableRows = top;
  $('mistakeTable').classList.toggle('no-maia', !Maia.enabled);
  const foundCell = (m) => {
    if (!Maia.enabled) return '<td class="col-found"></td>';
    const d = Maia.get(m);
    if (!d) return '<td class="col-found num"><small>…</small></td>';
    const diff = difficultyOf(d.b);
    return `<td class="col-found num" title="${pct(d.b)} of players around ${d.elo} find ${escapeHtml(m.bestSan || '')}; ${pct(d.p)} play ${escapeHtml(m.san)}"><b>${pct(d.b)}</b><small class="detail diff-${diff.key}">${diff.label}</small></td>`;
  };
  $('tableEmpty').classList.toggle('hidden', top.length > 0);
  $('mistakeTable').querySelector('tbody').innerHTML = top.map((m, idx) => `
    <tr data-idx="${idx}" tabindex="0">
      <td class="num">${m.rank}</td>
      <td><span class="tag ${m.severity.toLowerCase()}">${m.severity}</span></td>
      <td>${m.phase}</td>
      <td class="opening" title="${escapeHtml(m.opening)}">${m.eco ? '<b>' + escapeHtml(m.eco) + '</b> ' : ''}${escapeHtml(m.opening)}</td>
      <td class="num">${m.moveNo}${m.color === 'w' ? '.' : '…'}</td>
      <td class="move bad-move">${escapeHtml(m.san)}</td>
      <td class="move good-move">${escapeHtml(m.bestSan || '–')}</td>
      <td class="cost"><b>−${m.drop.toFixed(0)}%</b><small class="detail">${escapeHtml(swingText(m.winBefore, m.winAfter))}</small></td>
      <td class="pattern-cell">${escapeHtml(PATTERNS[m.pattern].label)}${m.patternDetail ? '<small class="detail">' + escapeHtml(m.patternDetail) + '</small>' : ''}${m.situations.map((s) => `<span class="sit">${escapeHtml(SITUATIONS[s].label)}</span>`).join('')}</td>
      ${foundCell(m)}
      <td>${/^https?:/.test(m.gameUrl) ? `<a href="${escapeHtml(m.gameUrl)}" target="_blank" rel="noopener" class="game-link">Open ↗</a>` : '–'}</td>
    </tr>`).join('');
}

// ---------------------------------------------------------------- previous usernames

// Dropdown under the username box: names you analyzed before, plus anyone with stored games.
const UserPicker = {
  KEY: 'bp:users',
  items: [],
  active: -1,

  saved() {
    try { return JSON.parse(localStorage.getItem(this.KEY)) || []; } catch (e) { return []; }
  },
  remember(name) {
    const list = this.saved().filter((u) => u.toLowerCase() !== name.toLowerCase());
    list.unshift(name);
    localStorage.setItem(this.KEY, JSON.stringify(list.slice(0, 20)));
    localStorage.setItem('bp:lastUser', name);
  },

  // Saved names first (most recent first), then other players found in stored games.
  async refresh() {
    const counts = new Map();
    const names = new Map();
    for (const r of await Store.all()) {
      const u = (r.meta.player || '').toLowerCase();
      if (!u || r.meta.url && !/^https?:/.test(r.meta.url)) continue; // skip pasted PGNs
      counts.set(u, (counts.get(u) || 0) + 1);
      if (!names.has(u)) names.set(u, r.meta.player);
    }
    const seen = new Set();
    const out = [];
    for (const n of this.saved().concat([...names.values()])) {
      const u = n.toLowerCase();
      if (seen.has(u)) continue;
      seen.add(u);
      out.push({ name: n, games: counts.get(u) || 0 });
    }
    this.all = out;
    $('userToggle').classList.toggle('hidden', out.length === 0);
  },

  show(filter) {
    const q = (filter || '').toLowerCase();
    this.items = (this.all || []).filter((u) => !q || u.name.toLowerCase().includes(q));
    this.active = -1;
    const list = $('userList');
    list.innerHTML = this.items.map((u, i) => `<li role="option" data-i="${i}"><span>${escapeHtml(u.name)}</span><small>${u.games ? u.games + ' stored' : ''}</small></li>`).join('');
    const open = this.items.length > 0;
    list.classList.toggle('hidden', !open);
    $('username').setAttribute('aria-expanded', String(open));
  },
  hide() {
    $('userList').classList.add('hidden');
    $('username').setAttribute('aria-expanded', 'false');
    this.active = -1;
  },
  isOpen() { return !$('userList').classList.contains('hidden'); },

  async choose(i) {
    const u = this.items[i];
    this.hide();
    if (!u) return;
    $('username').value = u.name;
    if (u.name.toLowerCase() === (state.username || '').toLowerCase() || state.run) return;
    state.username = u.name;
    localStorage.setItem('bp:lastUser', u.name);
    // Show what is already stored for this player.
    if (!u.games) return;
    if (state.scope === 'run' || state.scope.startsWith('game:')) { state.scope = 'last100'; $('scope').value = 'last100'; }
    await renderDashboard();
  },

  wire() {
    const input = $('username');
    input.addEventListener('focus', () => this.show(''));
    input.addEventListener('click', () => { if (!this.isOpen()) this.show(''); });
    input.addEventListener('input', () => this.show(input.value.trim()));
    input.addEventListener('blur', () => setTimeout(() => this.hide(), 120));
    input.addEventListener('keydown', (e) => {
      if (!this.isOpen()) {
        if (e.key === 'ArrowDown') { e.preventDefault(); this.show(''); }
        return;
      }
      const li = $('userList').children;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = this.items.length;
        // -1 means nothing highlighted; wraps around at both ends.
        const next = this.active + (e.key === 'ArrowDown' ? 1 : -1);
        this.active = next >= n ? -1 : next < -1 ? n - 1 : next;
        [...li].forEach((el, i) => el.classList.toggle('active', i === this.active));
        if (li[this.active]) li[this.active].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && this.active >= 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.choose(this.active);
      } else if (e.key === 'Escape') {
        this.hide();
      }
    });
    $('userList').addEventListener('mousedown', (e) => {
      e.preventDefault(); // keep focus in the input
      const li = e.target.closest('li');
      if (li) this.choose(Number(li.dataset.i));
    });
    $('userToggle').addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (this.isOpen()) this.hide();
      else { input.focus(); this.show(''); }
    });
  },
};

// ---------------------------------------------------------------- stored library

async function refreshLibrary() {
  UserPicker.refresh();
  const all = (await Store.all()).sort((a, b) => (b.meta.endTime || 0) - (a.meta.endTime || 0));
  $('libSection').classList.toggle('hidden', all.length === 0);
  $('libCount').textContent = all.length + ' game' + (all.length === 1 ? '' : 's') + ' · ' + Store.mode;
  $('libTable').querySelector('tbody').innerHTML = all.length ? all.map((r) => {
    const m = r.meta;
    const date = m.endTime ? new Date(m.endTime * 1000).toLocaleDateString() : '–';
    return `<tr data-key="${escapeHtml(r.key)}" tabindex="0" class="${state.scope === 'game:' + r.key ? 'selected' : ''}">
      <td>${date}</td>
      <td>${escapeHtml(m.player)} <small>(${m.color === 'w' ? 'W' : 'B'})</small></td>
      <td>${escapeHtml(m.opponent)}${m.opponentRating ? ' <small>' + m.opponentRating + '</small>' : ''}</td>
      <td>${escapeHtml(m.timeClass)}</td>
      <td><span class="res ${m.result}">${m.result}</span></td>
      <td class="num">${r.accuracy != null ? r.accuracy.toFixed(1) + '%' : '–'}</td>
      <td class="num">${r.mistakes.length}</td>
      <td class="opening" title="${escapeHtml(m.opening)}">${escapeHtml(m.opening)}</td>
      <td class="row-actions"><button class="btn small" data-act="review">Review</button><button class="btn small" data-act="stats">Stats</button>${/^https?:/.test(m.url) ? `<a href="${escapeHtml(m.url)}" target="_blank" rel="noopener" title="Open on Chess.com">↗</a>` : ''}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="9" class="hint">Nothing stored yet.</td></tr>';
}

// ---------------------------------------------------------------- board preview

const GLYPHS = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };

function renderBoard(fen, arrows, highlights, orientation, target) {
  const S = 45;
  const board = boardFromFen(fen);
  const flip = orientation === 'b';
  const pos = (sq) => {
    const [x, y] = sqXY(sq);
    return flip ? [(7 - x) * S, y * S] : [x * S, (7 - y) * S];
  };
  let svg = `<svg viewBox="0 0 ${S * 8} ${S * 8}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Chess board">`;
  svg += `<defs>${['red', 'green', 'amber', 'blue'].map((c) => `<marker id="ah-${c}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrow-${c}"/></marker>`).join('')}</defs>`;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const sq = xySq(x, y);
      const [px, py] = pos(sq);
      svg += `<rect x="${px}" y="${py}" width="${S}" height="${S}" class="${(x + y) % 2 ? 'sq-light' : 'sq-dark'}"/>`;
    }
  }
  for (const h of highlights) {
    if (h.color === 'dot') continue;
    const [px, py] = pos(h.sq);
    svg += `<rect x="${px}" y="${py}" width="${S}" height="${S}" class="hl-${h.color}"/>`;
  }
  // coordinates
  for (let i = 0; i < 8; i++) {
    const file = flip ? 'hgfedcba'[i] : 'abcdefgh'[i];
    const rank = flip ? i + 1 : 8 - i;
    svg += `<text x="${i * S + S - 3}" y="${S * 8 - 3}" class="coord" text-anchor="end">${file}</text>`;
    svg += `<text x="3" y="${i * S + 11}" class="coord">${rank}</text>`;
  }
  for (const [sq, p] of Object.entries(board)) {
    const [px, py] = pos(sq);
    svg += `<text x="${px + S / 2}" y="${py + S * 0.8}" text-anchor="middle" class="pc pc-${p.color}">${GLYPHS[p.type]}\uFE0E</text>`;
  }
  for (const h of highlights) {
    if (h.color !== 'dot') continue;
    const [px, py] = pos(h.sq);
    svg += board[h.sq]
      ? `<circle cx="${px + S / 2}" cy="${py + S / 2}" r="${S / 2 - 3}" class="move-ring"/>`
      : `<circle cx="${px + S / 2}" cy="${py + S / 2}" r="${S / 7}" class="move-dot"/>`;
  }
  for (const a of arrows) {
    if (!a.uci) continue;
    const mv = uciToMove(a.uci);
    const [x1, y1] = pos(mv.from);
    const [x2, y2] = pos(mv.to);
    const cx1 = x1 + S / 2, cy1 = y1 + S / 2, cx2 = x2 + S / 2, cy2 = y2 + S / 2;
    const len = Math.hypot(cx2 - cx1, cy2 - cy1) || 1;
    const ex = cx2 - ((cx2 - cx1) / len) * 12, ey = cy2 - ((cy2 - cy1) / len) * 12;
    svg += `<line x1="${cx1}" y1="${cy1}" x2="${ex}" y2="${ey}" class="arrow arrow-${a.color}" marker-end="url(#ah-${a.color})"/>`;
  }
  svg += '</svg>';
  (target || $('board')).innerHTML = svg;
}

function moveUci(m) { return m.from + m.to; }

function drawModalBoard() {
  const m = state.current;
  if (!m) return;
  const orient = state.flipped ? (m.color === 'w' ? 'b' : 'w') : m.color;
  if (state.view === 'before') {
    renderBoard(m.fenBefore,
      [{ uci: moveUci(m), color: 'red' }, { uci: m.bestUci, color: 'green' }],
      [{ sq: m.from, color: 'red' }, { sq: m.to, color: 'red' }].concat(m.bestUci ? [{ sq: m.bestUci.slice(0, 2), color: 'green' }, { sq: m.bestUci.slice(2, 4), color: 'green' }] : []),
      orient);
  } else if (state.view === 'played') {
    renderBoard(m.fenAfter,
      [{ uci: m.replyUci, color: 'amber' }],
      [{ sq: m.from, color: 'red' }, { sq: m.to, color: 'red' }],
      orient);
  } else {
    const c = new Chess(m.fenBefore);
    const mv = uciToMove(m.bestUci);
    if (mv) c.move(mv);
    renderBoard(c.fen(), [],
      mv ? [{ sq: mv.from, color: 'green' }, { sq: mv.to, color: 'green' }] : [],
      orient);
  }
  document.querySelectorAll('.view-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
}

function openMistake(m) {
  state.current = m;
  state.view = 'before';
  state.flipped = false;
  const mark = m.severity === 'Blunder' ? '??' : m.severity === 'Mistake' ? '?' : '?!';
  $('mTitle').textContent = m.moveNo + (m.color === 'w' ? '. ' : '… ') + m.san + mark + ' (' + m.severity + ')';
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  const startNum = m.moveNo;
  const line = m.bestLine && m.bestLine.length
    ? m.bestLine.map((s, i) => {
      const ply = m.ply + i;
      const num = Math.floor(ply / 2) + 1;
      const white = ply % 2 === 0;
      return (white ? num + '. ' : i === 0 ? num + '… ' : '') + escapeHtml(s);
    }).join(' ')
    : '–';
  $('mInfo').innerHTML =
    row('You played', `<span class="bad-move">${escapeHtml(m.san)}</span> with your ${m.piece.toLowerCase()}`) +
    row('Stockfish best', `<span class="good-move">${escapeHtml(m.bestSan || '–')}</span>`) +
    row('Best line', `<span class="line">${line}</span>`) +
    row('Opponent\'s best reply', escapeHtml(m.replySan || '–')) +
    row('Engine score', `${formatScore(m.before)} → ${formatScore(m.after)} <small class="hint">(in pawns, + means you are better)</small>`) +
    row('What it did', `You went from <b>${standing(m.winBefore)}</b> to <b>${standing(m.winAfter)}</b>. This ${m.severity.toLowerCase()} ${SEVERITY_PLAIN[m.severity]} <b class="drop">(−${m.drop.toFixed(0)}% winning chances)</b>.`) +
    (m.pattern ? row('Pattern', '<b>' + escapeHtml(PATTERNS[m.pattern].label) + '</b>' + (m.patternDetail ? ' · ' + escapeHtml(m.patternDetail) : '') +
      '<p class="why">' + escapeHtml(PATTERNS[m.pattern].why) + '</p><p class="why"><b>Fix:</b> ' + escapeHtml(PATTERNS[m.pattern].fix) + '</p>') : '') +
    (Maia.get(m) ? row('How hard', Maia.sentence(Maia.get(m), m.bestSan, m.san) +
      (Maia.get(m).t.length ? '<p class="why">Most common at this level: ' + Maia.get(m).t.map(([u, p]) => escapeHtml(uciToSan(m.fenBefore, u)) + ' ' + pct(p)).join(' · ') + '</p>' : '')) : '') +
    (m.situations && m.situations.length ? row('Situation', m.situations.map((s) => '<span class="sit">' + escapeHtml(SITUATIONS[s].label) + '</span>').join(' ')) : '') +
    (m.clock ? row('Clock', formatDuration(m.clock.before) + ' left · spent ' + m.clock.spent.toFixed(1) + 's (could afford ~' + m.clock.afford.toFixed(1) + 's)') : '') +
    row('Phase', m.phase + ' (move ' + startNum + ')') +
    row('Opening', (m.eco ? escapeHtml(m.eco) + ' ' : '') + escapeHtml(m.opening)) +
    row('Game', /^https?:/.test(m.gameUrl) ? `<a href="${escapeHtml(m.gameUrl)}" target="_blank" rel="noopener">Open on Chess.com ↗</a>` : 'pasted PGN') +
    row('FEN', `<code class="fen">${escapeHtml(m.fenBefore)}</code> <button class="btn small" id="copyFen">Copy</button>`) +
    `<dt></dt><dd><button class="btn primary small" id="reviewFromMistake">Open full game review →</button></dd>`;
  $('copyFen').onclick = () => navigator.clipboard && navigator.clipboard.writeText(m.fenBefore).then(() => { $('copyFen').textContent = 'Copied'; });
  $('reviewFromMistake').onclick = async () => {
    const rec = await Store.get(m.gameUrl + '#' + m.color);
    closeModal();
    if (rec) Review.open(rec, m.ply + 1);
  };
  $('modal').classList.remove('hidden');
  drawModalBoard();
}

function closeModal() {
  $('modal').classList.add('hidden');
  state.current = null;
}

// ---------------------------------------------------------------- wiring

function wire() {
  $('maiaToggle').checked = Maia.enabled;
  $('maiaToggle').addEventListener('change', (e) => {
    Maia.setEnabled(e.target.checked);
    if (!e.target.checked) setMaiaStatus('');
    renderDashboard();
  });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    document.querySelectorAll('.tab-body').forEach((b) => b.classList.toggle('hidden', b.dataset.body !== t.dataset.tab));
    $('startBtn').textContent = t.dataset.tab === 'single' ? 'Analyze game' : 'Start analysis';
    document.querySelector('.controls').classList.toggle('mode-puzzles', t.dataset.tab === 'puzzles');
    document.querySelector('.controls').classList.toggle('mode-sheet', t.dataset.tab === 'scoresheet');
    if (t.dataset.tab === 'scoresheet') Sheet.draw();
  }));

  $('startBtn').addEventListener('click', start);
  document.querySelectorAll('.preset').forEach((b) => b.addEventListener('click', () => {
    $('gameCount').value = b.dataset.count;
    updateEstimate();
  }));
  $('gameCount').addEventListener('input', updateEstimate);
  $('depth').addEventListener('input', updateEstimate);
  updateEstimate();
  UserPicker.wire();
  $('username').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('startBtn').disabled) start(); });

  $('pauseBtn').addEventListener('click', () => {
    const run = state.run;
    if (!run) return;
    run.paused = !run.paused;
    $('pauseBtn').textContent = run.paused ? 'Resume' : 'Pause';
    $('etaText').textContent = run.paused ? 'paused' : '';
    Log.info(run.paused ? 'Paused (the current position finishes first).' : 'Resumed.');
  });

  $('stopBtn').addEventListener('click', () => {
    if (!state.run) return;
    state.run.stopped = true;
    state.run.paused = false;
    Log.warn('Stopping after the current position…');
  });

  $('clearBtn').addEventListener('click', async () => {
    if (state.run) { showError('Stop the analysis before clearing the cache.'); return; }
    if (!confirm('Delete every analyzed game stored in this browser?')) return;
    await Store.clear();
    state.runRecords = [];
    Log.info('Cache cleared.');
    await refreshLibrary();
    await renderDashboard();
  });

  $('scope').addEventListener('change', () => {
    state.scope = $('scope').value;
    renderDashboard();
    refreshLibrary();
  });

  ['fSeverity', 'fPhase', 'fPiece', 'fPattern', 'fSituation'].forEach((id) => $(id).addEventListener('change', renderTable));
  $('fOpening').addEventListener('input', renderTable);

  document.querySelectorAll('#mistakeTable th.sortable').forEach((th) => th.addEventListener('click', () => {
    const key = th.dataset.sort;
    if (state.sort.key === key) state.sort.dir *= -1;
    else state.sort = { key, dir: key === 'drop' ? -1 : 1 };
    renderTable();
  }));

  const tbody = $('mistakeTable').querySelector('tbody');
  const openRow = (e) => {
    if (e.target.closest('a')) return;
    const tr = e.target.closest('tr[data-idx]');
    if (tr) openMistake(state.tableRows[Number(tr.dataset.idx)]);
  };
  tbody.addEventListener('click', openRow);
  tbody.addEventListener('keydown', (e) => { if (e.key === 'Enter') openRow(e); });

  const libBody = $('libTable').querySelector('tbody');
  const openGame = (e) => {
    if (e.target.closest('a')) return;
    const tr = e.target.closest('tr[data-key]');
    if (!tr) return;
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.dataset.act === 'review') {
      Store.get(tr.dataset.key).then((rec) => rec && Review.open(rec, 0));
      return;
    }
    state.scope = 'game:' + tr.dataset.key;
    renderDashboard();
    refreshLibrary();
    $('dashboard').scrollIntoView({ behavior: 'smooth' });
  };
  libBody.addEventListener('click', openGame);
  libBody.addEventListener('keydown', (e) => { if (e.key === 'Enter') openGame(e); });

  document.querySelectorAll('.view-btn').forEach((b) => b.addEventListener('click', () => { state.view = b.dataset.view; drawModalBoard(); }));
  $('flipBtn').addEventListener('click', () => { state.flipped = !state.flipped; drawModalBoard(); });
  $('modalClose').addEventListener('click', closeModal);
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  Review.wire();
  Practice.wire();
  Puzzles.wire();
  Stats.wire();
  Strength.wire();
  Sheet.wire();
  Coach.wire();
  CoachReport.wire();
  GameChat.init();
  StatsChat.init();
  $('leaks').addEventListener('click', (e) => {
    const pr = e.target.closest('[data-practice]');
    if (pr) { Practice.start(pr.dataset.practice); return; }
    const b = e.target.closest('[data-ex]');
    if (b) openMistake(state.leakExamples[Number(b.dataset.ex)]);
  });
  $('slips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-slip]');
    if (b) { const s = state.slips[Number(b.dataset.slip)]; Review.open(s.rec, s.ply + 1); }
  });
}

async function main() {
  if (typeof Chess === 'undefined') {
    showError('chess.js did not load. Check your connection (it comes from cdnjs) and reload.');
    return;
  }
  wire();
  const last = localStorage.getItem('bp:lastUser');
  if (last) { $('username').value = last; state.username = last; }
  await Store.open();
  if (last && !UserPicker.saved().length) UserPicker.remember(last);
  Log.info('Ready. Stored games are kept in ' + (Store.mode === 'indexeddb' ? 'IndexedDB' : Store.mode) + ' in this browser.');
  await refreshLibrary();
  const stored = await Store.all();
  if (stored.length && last) {
    state.scope = 'last100';
    $('scope').value = 'last100';
    await renderDashboard();
  }
}

main();
