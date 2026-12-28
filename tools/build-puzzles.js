#!/usr/bin/env node
/* Builds puzzles/*.json from the Lichess puzzle database (CC0, https://database.lichess.org/#puzzles).
 *
 *   curl -sL https://database.lichess.org/lichess_db_puzzle.csv.zst | zstd -dc | head -n 1000000 > sample.csv
 *   node tools/build-puzzles.js sample.csv
 *
 * The CSV is sorted by puzzle id, which is random, so the first million rows are a fair sample.
 * Output: one file per 100 rating points (puzzles/0500.json … puzzles/2700.json) and a small
 * puzzles/index.json, so the app only downloads the band it needs.
 * Each puzzle is [id, fen, moves, rating, themes]. As on Lichess, the FEN is the position before
 * the opponent's move, and the first move in `moves` is that opponent move.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PER_BAND = 300;
const PER_GROUP = 30;          // each theme group gets at least this many per band, when available
const MIN_BAND = 500;
const MAX_BAND = 2700;

// Must match PUZZLE_GROUPS in puzzles.js.
const GROUPS = {
  mate: ['mate', 'mateIn1', 'mateIn2', 'mateIn3', 'mateIn4', 'mateIn5'],
  fork: ['fork'],
  pin: ['pin', 'skewer'],
  hanging: ['hangingPiece', 'trappedPiece'],
  discovered: ['discoveredAttack', 'doubleCheck'],
  defender: ['capturingDefender', 'deflection', 'attraction', 'interference'],
  backrank: ['backRankMate'],
  promotion: ['promotion', 'advancedPawn', 'underPromotion'],
  defense: ['defensiveMove'],
  king: ['exposedKing', 'kingsideAttack'],
  endgame: ['endgame'],
  sacrifice: ['sacrifice'],
};

// Deterministic shuffle, so rebuilding from the same CSV gives the same files.
function rng(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error('usage: node tools/build-puzzles.js sample.csv'); process.exit(1); }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const bands = new Map();
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    if (f.length < 8) continue;
    const [id, fen, moves, rating, dev, popularity, plays, themes] = f;
    const r = Number(rating);
    if (Number(dev) > 90 || Number(popularity) < 85 || Number(plays) < 300) continue;
    const band = Math.min(MAX_BAND, Math.max(MIN_BAND, Math.floor(r / 100) * 100));
    if (!bands.has(band)) bands.set(band, []);
    bands.get(band).push([id, fen, moves, r, themes]);
  }

  const outDir = path.join(__dirname, '..', 'puzzles');
  fs.mkdirSync(outDir, { recursive: true });
  const index = { source: 'Lichess puzzle database (CC0)', bands: [] };
  const random = rng(42);
  for (const band of [...bands.keys()].sort((a, b) => a - b)) {
    const pool = bands.get(band);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const chosen = new Set();
    for (const themes of Object.values(GROUPS)) {
      let n = 0;
      for (const p of pool) {
        if (n >= PER_GROUP || chosen.size >= PER_BAND) break;
        if (p[4].split(' ').some((t) => themes.includes(t))) { if (!chosen.has(p)) chosen.add(p); n++; }
      }
    }
    for (const p of pool) {
      if (chosen.size >= PER_BAND) break;
      chosen.add(p);
    }
    const list = [...chosen].sort((a, b) => a[3] - b[3]);
    const name = String(band).padStart(4, '0') + '.json';
    fs.writeFileSync(path.join(outDir, name), JSON.stringify(list));
    const groups = {};
    for (const [g, themes] of Object.entries(GROUPS)) {
      groups[g] = list.filter((p) => p[4].split(' ').some((t) => themes.includes(t))).length;
    }
    index.bands.push({ band, file: name, count: list.length, groups });
    console.log(name, list.length, 'from', pool.length);
  }
  fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index));
}

main();
