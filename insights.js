/* Smart mistake patterns.
 *
 * Every flagged move gets:
 *   - one PATTERN: what went wrong on the board (hung piece split into three kinds,
 *     allowed fork, pin/skewer, back-rank mate, greedy capture, missed tactic, ...)
 *   - zero or more SITUATIONS: the circumstances (time trouble, moved too fast,
 *     long think, winning position, right after another mistake, already lost)
 * Each board pattern is checked against the engine's own line: material really has
 * to be lost (or missed) within the next 4 plies, so it is not a guess.
 *
 * Game-level signals: slipped wins, endgame conversion, mistake rate per phase
 * (per 100 of your moves, not raw counts) and clock habits.
 *
 * Everything is computed from stored records (PGN + per-position engine scores), so
 * improving these rules never needs games to be analyzed again.
 * Uses helpers from app.js: boardFromFen, attackersOf, uciToMove, winPercent, ...
 */
'use strict';

const PATTERNS = {
  'walked-into-mate': {
    label: 'Walked into mate',
    why: 'After your move the opponent had a forced mate. Usually a check or a capture you did not look at.',
    fix: 'Before every move, list all of the opponent\'s checks. That takes five seconds and stops most of these.',
  },
  'back-rank': {
    label: 'Back-rank mate',
    why: 'Your king was stuck behind its own pawns, and a rook or queen could mate on the back rank.',
    fix: 'Make luft (h3/h6 or g3/g6) once the position is quiet, and keep a rook or queen guarding the back rank.',
  },
  'missed-mate': {
    label: 'Missed a forced mate',
    why: 'You had a forced mate and played something else.',
    fix: 'When the opponent\'s king is short of squares, look at every check first, even ones that sacrifice material.',
  },
  'allowed-fork': {
    label: 'Allowed a fork',
    why: 'Your move let one enemy piece attack two of yours at once (often a knight, or a queen with a check).',
    fix: 'Watch for undefended pieces and for your king and queen standing a knight\'s jump apart. Ask: "Which squares hit two of my pieces?"',
  },
  'ignored-threat': {
    label: 'Ignored a threat',
    why: 'One of your pieces was already attacked and you made a move elsewhere. The opponent just took it.',
    fix: 'Before choosing a move, ask what the opponent\'s last move threatens. Blunder-checking starts with their idea, not yours.',
  },
  'moved-into-attack': {
    label: 'Moved into an attack',
    why: 'The piece you moved went to a square where it could be won for free, or taken by a cheaper piece.',
    fix: 'For the square you are moving to, count attackers and defenders, and check which enemy pawns and minor pieces can reach it.',
  },
  'removed-defender': {
    label: 'Removed a defender',
    why: 'The piece you moved was protecting something, or blocking a line. Moving it left another piece hanging.',
    fix: 'Before moving a piece, ask what it is defending right now, and whether moving it opens a line.',
  },
  'allowed-pin': {
    label: 'Allowed a pin or skewer',
    why: 'Your pieces were lined up on a file, rank or diagonal, and an enemy bishop, rook or queen used that line.',
    fix: 'Watch for your king, queen and rooks sharing a line with an enemy long-range piece, and step off that line early.',
  },
  'greedy-capture': {
    label: 'Greedy capture',
    why: 'You took material, but the capture lost more than it won (poisoned pawn, a recapture you missed, or a trap).',
    fix: 'Before a capture, look at the opponent\'s reply. "What does my opponent get after I take?" A free pawn is rarely free.',
  },
  'missed-tactic': {
    label: 'Missed a winning tactic',
    why: 'There was a sequence that won material, and you played a quieter move.',
    fix: 'Look for checks, captures and threats on every move, for you as well as the opponent. Daily tactics puzzles train exactly this.',
  },
  'allowed-promotion': {
    label: 'Let a passed pawn through',
    why: 'After your move the opponent\'s pawn could not be stopped from promoting.',
    fix: 'Blockade passed pawns early, ideally with a knight or the king. Count how many moves each side needs to promote before you go after anything else.',
  },
  'missed-promotion': {
    label: 'Missed a promotion',
    why: 'You could have pushed or escorted a pawn through to promote, and did not.',
    fix: 'Passed pawns must be pushed. In endgames, check whether your pawn can simply run.',
  },
  'king-shelter': {
    label: 'Weakened king shelter',
    why: 'You moved a pawn in front of your castled king. That opened lines and squares for the opponent\'s attack.',
    fix: 'Leave the pawns in front of your king alone unless you have a concrete reason.',
  },
  'king-walk': {
    label: 'Exposed the king',
    why: 'Your king moved into the open while queens were still on the board.',
    fix: 'Keep the king safe until the queens are traded. In the middlegame, king moves are rarely the answer.',
  },
  'positional': {
    label: 'Positional / strategic',
    why: 'No direct tactic, but the move made your position worse: a weaker plan, a passive piece, a bad trade or a pawn weakness.',
    fix: 'Compare your move with Stockfish\'s on the board. Look at which pieces it activates and what plan it follows.',
  },
};

const PATTERN_ORDER = Object.keys(PATTERNS);

const SITUATIONS = {
  'time-trouble': { label: 'In time trouble', why: 'Played with little time left on the clock.', fix: 'Use less time in the opening and early middlegame, and play on the increment.' },
  'hasty': { label: 'Moved too fast', why: 'Played much faster than your clock allowed, with time to spare.', fix: 'In sharp positions, spend the time: you had it.' },
  'long-think': { label: 'Long think, still wrong', why: 'Thought for twice your average time per move, and still went wrong.', fix: 'Long thinks pay off with a structured method: candidate moves first, then calculate each one.' },
  'when-winning': { label: 'Let up when winning', why: 'Made the mistake from a clearly winning position (win chance 70% or more).', fix: 'When you are winning, look for the opponent\'s counterplay before you go for more.' },
  'after-mistake': { label: 'Right after another mistake (tilt)', why: 'Came within two moves of an earlier mistake or blunder, often while still upset about it.', fix: 'After a mistake, stop and reset: re-evaluate the position as it is now, not as you hoped it would be.' },
  'already-lost': { label: 'Position already bad', why: 'Your win chance was 25% or less before the move.', fix: 'These matter least. Find the moves that make the position hardest to play for the opponent.' },
};

// ---------------------------------------------------------------- helpers

function materialOf(fen, color) {
  let total = 0;
  for (const p of Object.values(boardFromFen(fen))) {
    if (p.color === color && p.type !== 'k') total += PIECE_VALUES[p.type];
  }
  return total;
}

function materialDiff(fen, color) {
  return materialOf(fen, color) - materialOf(fen, color === 'w' ? 'b' : 'w');
}

// Play up to `maxPlies` moves of `pv` from `fen`. Returns the fens reached and the moves.
function playLine(fen, pv, maxPlies) {
  const c = new Chess(fen);
  const fens = [fen];
  const moves = [];
  for (const uci of (pv || []).slice(0, maxPlies)) {
    const r = c.move(uciToMove(uci));
    if (!r) break;
    moves.push(r);
    fens.push(c.fen());
  }
  return { fens, moves, chess: c };
}

// Material balance for `color` along a line, read at the last point where the opponent
// has just moved (so a recapture is always counted).
function materialAfterLine(fen, pv, color, maxPlies) {
  const line = playLine(fen, pv, maxPlies);
  for (let i = line.fens.length - 1; i >= 0; i--) {
    if (line.fens[i].split(' ')[1] === color) return materialDiff(line.fens[i], color);
  }
  return materialDiff(fen, color);
}

function materialWord(n) {
  n = Math.abs(n);
  if (n >= 9) return 'the queen';
  if (n >= 5) return 'a rook';
  if (n >= 3) return 'a piece';
  if (n === 2) return 'the exchange or two pawns';
  return 'a pawn';
}

// Does the piece of `byColor` standing on `sq` attack `target`?
function attacksSquare(board, sq, target, byColor) {
  return attackersOf(board, target, byColor).some((a) => a.square === sq);
}

// Enemy pieces worth attacking that the piece on `sq` hits (for fork detection).
function forkTargets(board, sq, victimColor) {
  const piece = board[sq];
  if (!piece) return [];
  const out = [];
  for (const [tsq, p] of Object.entries(board)) {
    if (p.color !== victimColor) continue;
    if (!attacksSquare(board, sq, tsq, piece.color)) continue;
    const undefended = attackersOf(board, tsq, victimColor).length === 0;
    if (p.type === 'k' || PIECE_VALUES[p.type] > PIECE_VALUES[piece.type] || (undefended && PIECE_VALUES[p.type] >= 3)) {
      out.push({ sq: tsq, type: p.type });
    }
  }
  return out;
}

// Pin or skewer along a line from a slider on `sq` (owned by the opponent).
function pinOrSkewer(board, sq, victimColor) {
  const piece = board[sq];
  if (!piece || !'brq'.includes(piece.type)) return null;
  const dirs = [];
  if ('rq'.includes(piece.type)) dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);
  if ('bq'.includes(piece.type)) dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
  const [x0, y0] = sqXY(sq);
  for (const [dx, dy] of dirs) {
    const hit = [];
    let x = x0 + dx, y = y0 + dy;
    while (xySq(x, y) && hit.length < 2) {
      const p = board[xySq(x, y)];
      if (p) {
        if (p.color !== victimColor) break;
        hit.push({ sq: xySq(x, y), type: p.type });
      }
      x += dx; y += dy;
    }
    if (hit.length === 2) {
      const [front, back] = hit;
      const vf = PIECE_VALUES[front.type], vb = PIECE_VALUES[back.type];
      if (vb > vf && vb > PIECE_VALUES[piece.type] - 1) return { kind: 'pin', front, back };
      if (vf > vb && front.type !== 'p') return { kind: 'skewer', front, back };
    }
  }
  return null;
}

function parseClocks(pgn) {
  const out = [];
  const re = /\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/g;
  let m;
  while ((m = re.exec(pgn))) out.push(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  return out;
}

function parseTimeControl(tc) {
  if (!tc || tc.includes('/')) return null; // daily games: no clock analysis
  const [base, inc] = String(tc).split('+').map(Number);
  if (!isFinite(base) || base <= 0) return null;
  return { base, inc: inc || 0 };
}

function affordable(remaining, moveNo, inc) {
  return remaining / Math.max(10, 40 - moveNo) + inc;
}

// ---------------------------------------------------------------- per-record enrichment

const enrichCache = new Map();

function enrichRecord(rec) {
  const cacheKey = rec.key + '|' + rec.analyzedAt;
  if (enrichCache.has(cacheKey)) return enrichCache.get(cacheKey);

  const color = rec.meta.color;
  const opp = color === 'w' ? 'b' : 'w';
  let fens = null;
  let moves = null;
  try { ({ fens, moves } = positionsOf(rec.pgn)); } catch (e) { /* bad pgn */ }
  const positions = rec.positions || null;
  const povCp = (pos) => (color === 'w' ? pos.cp : -pos.cp);

  // clocks
  const clocks = parseClocks(rec.pgn);
  const tc = parseTimeControl(rec.meta.timeControl);
  const hasClocks = tc && moves && clocks.length >= moves.length - 1;
  const clockInfo = (ply) => {
    if (!hasClocks) return null;
    const moveNo = Math.floor(ply / 2) + 1;
    const before = ply >= 2 ? clocks[ply - 2] : tc.base;
    const after = clocks[ply];
    if (before === undefined || after === undefined) return null;
    const spent = Math.max(0, before - after + tc.inc);
    const afford = affordable(before, moveNo, tc.inc);
    const startAfford = affordable(tc.base, 1, tc.inc);
    const gameTime = tc.base + 40 * tc.inc;
    return { before, spent, afford, low: afford < startAfford / 2 || before < gameTime / 10 };
  };

  // per mistake
  const flagged = rec.mistakes.slice().sort((a, b) => a.ply - b.ply);
  const enriched = flagged.map((m, idx) => {
    const after = positions && positions[m.ply + 1];
    const before = positions && positions[m.ply];
    const replyPv = after && after.pv && after.pv.length ? after.pv : (m.replyUci ? [m.replyUci] : []);
    const bestPv = before && before.pv && before.pv.length ? before.pv : (m.bestUci ? [m.bestUci] : []);
    const boardBefore = boardFromFen(m.fenBefore);
    const boardAfter = boardFromFen(m.fenAfter);
    const movedPiece = boardBefore[m.from];

    // Material over the next 4 plies: after your move (your move + 3 replies) vs the engine's best line.
    const start = materialDiff(m.fenBefore, color);
    const playedGain = materialAfterLine(m.fenAfter, replyPv, color, 3) - start;
    const bestGain = materialAfterLine(m.fenBefore, bestPv, color, 4) - start;
    const wasCapture = m.san.includes('x');

    let pattern = null;
    let detail = '';

    // Mate patterns
    const facesMate = (m.after.mate !== null && m.after.mate < 0) || m.after.cp <= -MATE_CP;
    const facedMate = m.before.mate !== null && m.before.mate < 0;
    if (facesMate && !facedMate) {
      pattern = 'walked-into-mate';
      detail = m.after.mate ? 'mate in ' + Math.abs(m.after.mate) : '';
      const line = playLine(m.fenAfter, replyPv, 12);
      if (line.chess.in_checkmate()) {
        const b = boardFromFen(line.chess.fen());
        const kingSq = Object.keys(b).find((s) => b[s].type === 'k' && b[s].color === color);
        const backRank = color === 'w' ? '1' : '8';
        const lastMove = line.moves[line.moves.length - 1];
        if (kingSq && kingSq[1] === backRank && lastMove && 'rq'.includes(lastMove.piece) && lastMove.to[1] === backRank) {
          pattern = 'back-rank';
        }
      }
    } else if (m.before.mate !== null && m.before.mate > 0 && !(m.after.mate !== null && m.after.mate > 0)) {
      pattern = 'missed-mate';
      detail = 'mate in ' + m.before.mate + ' with ' + (m.bestSan || '?');
    }

    // Material lost to the opponent's reply
    // (measured against the best line, so a sacrifice the engine also makes does not count)
    if (!pattern && playedGain <= -2 && playedGain - bestGain <= -2 && replyPv.length) {
      const reply = uciToMove(replyPv[0]);
      const afterReply = playLine(m.fenAfter, replyPv, 1);
      const boardReply = boardFromFen(afterReply.fens[afterReply.fens.length - 1]);
      const victim = boardAfter[reply.to];
      const attacker = boardAfter[reply.from];
      const forks = forkTargets(boardReply, reply.to, color);
      const line = pinOrSkewer(boardReply, reply.to, color);

      if (forks.length >= 2 && attacker) {
        pattern = 'allowed-fork';
        detail = PIECE_NAMES[attacker.type].toLowerCase() + ' fork on ' + reply.to + ' (' + forks.map((f) => PIECE_NAMES[f.type].toLowerCase()).join(' + ') + ')';
      } else if (victim && victim.color === color && attacker) {
        const vName = PIECE_NAMES[victim.type].toLowerCase();
        if (reply.to === m.to) {
          pattern = wasCapture ? 'greedy-capture' : 'moved-into-attack';
          detail = wasCapture ? 'took on ' + m.to + ', then lost ' + materialWord(playedGain) : vName + ' on ' + m.to + ' was lost';
        } else {
          const attackedBefore = attackersOf(boardBefore, reply.to, opp);
          const defendedBefore = attackersOf(boardBefore, reply.to, color);
          const cheapest = Math.min(...attackedBefore.map((a) => PIECE_VALUES[a.type]), 99);
          const hangingBefore = attackedBefore.length > 0 && (defendedBefore.length === 0 || cheapest < PIECE_VALUES[victim.type]);
          if (hangingBefore) {
            pattern = 'ignored-threat';
            detail = vName + ' on ' + reply.to + ' was already attacked';
          } else {
            pattern = 'removed-defender';
            detail = 'moving the ' + (movedPiece ? PIECE_NAMES[movedPiece.type].toLowerCase() : 'piece') + ' left the ' + vName + ' on ' + reply.to + ' loose';
          }
        }
      } else if (line) {
        pattern = 'allowed-pin';
        detail = line.kind + ': ' + PIECE_NAMES[line.front.type].toLowerCase() + ' on ' + line.front.sq + ' and ' + PIECE_NAMES[line.back.type].toLowerCase() + ' on ' + line.back.sq;
      } else if (wasCapture) {
        pattern = 'greedy-capture';
        detail = 'the capture lost ' + materialWord(playedGain) + ' over the next moves';
      } else {
        pattern = 'moved-into-attack';
        detail = 'lost ' + materialWord(playedGain) + ' in the next moves';
      }
    }

    // A tactic was available and you missed it
    if (!pattern && bestGain - playedGain >= 2 && bestGain >= 2) {
      pattern = 'missed-tactic';
      const bestMv = uciToMove(bestPv[0]);
      const afterBest = playLine(m.fenBefore, bestPv, 1);
      const forks = bestMv ? forkTargets(boardFromFen(afterBest.fens[afterBest.fens.length - 1]), bestMv.to, opp) : [];
      detail = (forks.length >= 2 ? 'fork with ' : '') + (m.bestSan || '?') + ' wins ' + materialWord(bestGain);
    }

    // Passed pawns
    if (!pattern) {
      const oppPromo = replyPv.slice(0, 7).some((u, i) => i % 2 === 0 && u.length === 5);
      const myPromo = bestPv.slice(0, 7).some((u, i) => i % 2 === 0 && u.length === 5);
      if (oppPromo) { pattern = 'allowed-promotion'; detail = 'their pawn queens in the engine line'; }
      else if (myPromo && !m.san.includes('=')) { pattern = 'missed-promotion'; detail = 'best line promotes'; }
    }

    // King safety
    if (!pattern && movedPiece && m.phase !== 'Endgame') {
      const oppQueen = Object.values(boardBefore).some((p) => p.type === 'q' && p.color === opp);
      const kingSq = Object.keys(boardBefore).find((s) => boardBefore[s].type === 'k' && boardBefore[s].color === color);
      if (movedPiece.type === 'k' && !m.san.startsWith('O-') && oppQueen) {
        pattern = 'king-walk';
        detail = 'king to ' + m.to + ' with queens on';
      } else if (movedPiece.type === 'p' && kingSq && oppQueen) {
        const kFile = kingSq[0];
        const home = color === 'w' ? '1' : '8';
        const kingside = 'gh'.includes(kFile) && kingSq[1] === home;
        const queenside = 'abc'.includes(kFile) && kingSq[1] === home;
        const shieldRank = color === 'w' ? ['2', '3'] : ['7', '6'];
        if (((kingside && 'fgh'.includes(m.from[0])) || (queenside && 'abc'.includes(m.from[0]))) && shieldRank.includes(m.from[1])) {
          pattern = 'king-shelter';
          detail = m.san + ' in front of the king on ' + kingSq;
        }
      }
    }

    if (!pattern) pattern = 'positional';

    // Situations
    const situations = [];
    const clock = clockInfo(m.ply);
    if (clock) {
      if (clock.low) situations.push('time-trouble');
      else if (clock.spent < clock.afford * 0.25) situations.push('hasty');
      else if (clock.spent >= clock.afford * 2) situations.push('long-think');
    }
    if (m.winBefore >= 70) situations.push('when-winning');
    if (m.winBefore <= 25) situations.push('already-lost');
    // Tilt: a real mistake or blunder within your previous two moves (small inaccuracies don't count).
    const prev = flagged.slice(0, idx).reverse().find((p) => p.severity !== 'Inaccuracy');
    if (prev && m.ply - prev.ply <= 4) situations.push('after-mistake');

    return { ...m, pattern, patternDetail: detail, situations, clock, playedGain, bestGain };
  });

  // ------------ game-level signals
  const game = { phaseMoves: { Opening: 0, Middlegame: 0, Endgame: 0 }, reachedWinning: false, slip: null, endgame: null, clocked: !!hasClocks, movesLowTime: 0, movesNormalTime: 0 };
  if (moves) {
    for (let i = SKIP_PLIES; i < moves.length; i++) {
      if (fens[i].split(' ')[1] !== color) continue;
      game.phaseMoves[phaseOf(Math.floor(i / 2) + 1)]++;
      const c = clockInfo(i);
      if (c) { if (c.low) game.movesLowTime++; else game.movesNormalTime++; }
    }
  }

  if (positions && moves) {
    // Slipped win: reached +1.5 after one of your moves, later fell below +0.5 for good, and did not win.
    let winningAt = -1;
    let lastDropBelow = -1;
    let recovered = false;
    for (let i = SKIP_PLIES; i < moves.length; i++) {
      if (fens[i].split(' ')[1] !== color) continue;
      const before = positions[i], after = positions[i + 1];
      if (!after) continue;
      const cpAfter = povCp(after);
      if (cpAfter >= 150) {
        if (winningAt < 0) winningAt = i;
        recovered = true;
      }
      if (winningAt >= 0 && before && povCp(before) >= 50 && cpAfter < 50) {
        lastDropBelow = i;
        recovered = false;
      }
    }
    game.reachedWinning = winningAt >= 0;
    if (winningAt >= 0 && lastDropBelow >= 0 && !recovered && rec.meta.result !== 'win') {
      const mv = moves[lastDropBelow];
      game.slip = { ply: lastDropBelow, san: mv.san, moveNo: Math.floor(lastDropBelow / 2) + 1 };
    }

    // Endgame: first position where few pieces are left and it is your move.
    for (let i = SKIP_PLIES; i < fens.length; i++) {
      if (fens[i].split(' ')[1] !== color || !positions[i]) continue;
      const b = boardFromFen(fens[i]);
      let pieces = 0;
      const kinds = new Set();
      for (const p of Object.values(b)) {
        if (p.type === 'k' || p.type === 'p') continue;
        pieces += PIECE_VALUES[p.type];
        kinds.add(p.type === 'b' || p.type === 'n' ? 'm' : p.type);
      }
      if (pieces > 26) continue;
      const cp = povCp(positions[i]);
      const stateAt = cp >= 150 ? 'winning' : cp <= -150 ? 'worse' : 'level';
      let type = 'Mixed ending';
      if (kinds.size === 0) type = 'Pawn ending';
      else if (kinds.size === 1) type = { r: 'Rook ending', m: 'Minor-piece ending', q: 'Queen ending' }[[...kinds][0]];
      const held = stateAt === 'winning' ? rec.meta.result === 'win' : stateAt === 'level' ? rec.meta.result !== 'loss' : true;
      game.endgame = { ply: i, state: stateAt, type, held };
      break;
    }
  }

  const out = { rec, mistakes: enriched, game };
  enrichCache.set(cacheKey, out);
  return out;
}

// ---------------------------------------------------------------- aggregation across games

function buildInsights(records) {
  const games = records.map(enrichRecord);
  const all = games.flatMap((g) => g.mistakes);
  const nGames = games.length;

  const group = (keyFn) => {
    const m = new Map();
    for (const g of games) {
      for (const mk of g.mistakes) {
        for (const k of [].concat(keyFn(mk))) {
          if (!m.has(k)) m.set(k, { key: k, count: 0, cost: 0, games: new Set(), examples: [] });
          const e = m.get(k);
          e.count++;
          e.cost += mk.drop;
          e.games.add(g.rec.key);
          e.examples.push(mk);
        }
      }
    }
    for (const e of m.values()) e.examples.sort((a, b) => b.drop - a.drop);
    return m;
  };

  const byPattern = group((mk) => mk.pattern);
  const bySituation = group((mk) => (mk.situations.length ? mk.situations : ['normal']));

  // Top leaks: patterns and situations ranked by total win% lost, each needing 2+ games.
  const leaks = [];
  for (const e of byPattern.values()) {
    if (e.key === 'positional') continue; // too broad to act on; it shows in the pattern chart
    if (e.games.size >= 2 || nGames === 1) leaks.push({ ...e, kind: 'pattern', def: PATTERNS[e.key] });
  }
  for (const e of bySituation.values()) {
    if (e.key === 'normal' || e.key === 'already-lost') continue;
    if (e.games.size >= 2 || nGames === 1) leaks.push({ ...e, kind: 'situation', def: SITUATIONS[e.key] });
  }
  leaks.sort((a, b) => b.cost - a.cost);

  // Phase rates per 100 of your moves.
  const phaseMoves = { Opening: 0, Middlegame: 0, Endgame: 0 };
  games.forEach((g) => PHASES.forEach((p) => { phaseMoves[p] += g.game.phaseMoves[p]; }));
  const phaseRates = PHASES.map((p) => {
    const n = all.filter((m) => m.phase === p).length;
    return { phase: p, mistakes: n, moves: phaseMoves[p], rate: phaseMoves[p] ? (n / phaseMoves[p]) * 100 : 0 };
  });
  const eligible = phaseRates.filter((r) => r.moves >= 40);
  const weakestPhase = (eligible.length ? eligible : phaseRates.filter((r) => r.moves > 0))
    .slice().sort((a, b) => b.rate - a.rate)[0] || null;

  // Conversion
  const winning = games.filter((g) => g.game.reachedWinning);
  const converted = winning.filter((g) => g.rec.meta.result === 'win');
  const slips = games.filter((g) => g.game.slip).map((g) => ({ rec: g.rec, ...g.game.slip }));

  // Endgames
  const endgames = games.filter((g) => g.game.endgame).map((g) => ({ rec: g.rec, ...g.game.endgame }));
  const endgameTypes = new Map();
  for (const e of endgames) {
    if (!endgameTypes.has(e.type)) endgameTypes.set(e.type, { type: e.type, n: 0, held: 0 });
    const t = endgameTypes.get(e.type);
    t.n++;
    if (e.held) t.held++;
  }

  // Clock: blunder rate in time trouble vs normal time (per 100 moves).
  const clocked = games.filter((g) => g.game.clocked);
  const lowMoves = clocked.reduce((s, g) => s + g.game.movesLowTime, 0);
  const normalMoves = clocked.reduce((s, g) => s + g.game.movesNormalTime, 0);
  const clockedMistakes = clocked.flatMap((g) => g.mistakes).filter((m) => m.severity !== 'Inaccuracy');
  const lowErr = clockedMistakes.filter((m) => m.situations.includes('time-trouble')).length;
  const normalErr = clockedMistakes.length - lowErr;
  const clock = {
    games: clocked.length,
    lowMoves, normalMoves,
    lowRate: lowMoves ? (lowErr / lowMoves) * 100 : null,
    normalRate: normalMoves ? (normalErr / normalMoves) * 100 : null,
  };

  return { games, all, byPattern, bySituation, leaks, phaseRates, weakestPhase, winning, converted, slips, endgames, endgameTypes, clock };
}
