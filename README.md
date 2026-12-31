# Blunderprint

Find the mistakes you keep making on Chess.com.

Blunderprint downloads your recent Chess.com games, runs Stockfish on every one of your moves **inside your browser**, and groups your inaccuracies, mistakes and blunders into patterns: which game phase, which piece, which openings, and whether you hung a piece or missed a mate. Nothing is uploaded. There is no server and no build step. It is four static files and a copy of Stockfish.

## Features

- **Recent games:** analyze your last 1–300 games (presets for 10, 25, 50, 100 or 300, with a time estimate), filtered by time control (All, Bullet, Blitz, Rapid). The dashboard can also show your last 100 or 300 stored games. The username box remembers players you analyzed before and offers them in a dropdown; picking one shows their stored games.
- **Single game:** paste a Chess.com game link (or any PGN) and analyze just that game.
- **Stockfish 10 in WebAssembly**, single-threaded, so it runs on GitHub Pages without special COOP/COEP headers. The depth can be changed (default 12).
- **Live progress:** current game and move, seconds per position, time remaining, and an activity log that prints every mistake as it is found.
- **Pause / Resume / Stop.** Finished games are saved as soon as they are done.
- **Saved in your browser:** every analyzed game is stored in IndexedDB (localStorage as a fallback). Reloading the page or analyzing more games never evaluates a stored game twice. Clear cache wipes them.
- **Game review:** step through any game move by move.
  - Eval bar, plus an eval graph you can click to jump.
  - Every move of both sides is tagged Brilliant / Great / Best / Excellent / Good / Book / Inaccuracy / Mistake / Miss / Blunder.
    - Brilliant: a sacrifice that Stockfish agrees with.
    - Great: the best move that punishes the opponent's mistake.
    - Miss: a move that lets an opponent's mistake or a forced mate go.
  - Accuracy for both players, overall and by game phase, plus a rough game-rating guess.
  - Player bars: rating, the clock at that moment (live time controls only), captured pieces and material lead.
  - A purple arrow for the better move and a teal arrow for the best move from the current position.
  - Engine lines you can click to play through.
  - **Play your own moves on the board:** Stockfish rates each one live.
  - **Retry** a mistake: find a better move yourself, with a hint and a solution.
  - Copy PGN, copy FEN or download the PGN.
  - Keys: ← → ↑ ↓, Esc, and `f` to flip.
- **How your games compare:** a table that compares all games in view with one group. The groups are:
  - your last 20% of games, the first 20%, or the last 10;
  - as White, or as Black;
  - against stronger or weaker opponents (50+ rating points apart);
  - one time control.

  It compares score, accuracy, mistakes and blunders per game, mistakes per 100 moves, the average cost of a mistake, converting winning positions, and mistakes by game phase. Each difference is marked ✓ better, ✗ worse or ≈ (too small to read into), with a one-line summary above. Small groups get a warning.
- **Trend charts** (hover for details):
  - accuracy game by game, with a rolling average and the chosen group highlighted (click a dot to review that game);
  - average winning chances by move number, all games against the chosen group;
  - mistakes by move number per 100 of your moves, by severity;
  - score by opponent strength.
- **Smart mistake patterns** (see below), plus your **biggest leaks** ranked by total win chance lost, each with why it happens, how to fix it, and examples from your own games.
- **Practice from your own mistakes:** each session draws a new, weighted-random set of positions from your games. Nothing is cached, patterns are mixed, and each exercise type is picked fresh, preferring the ones used least so far. There are five exercise types:
  - *Find the best move*: missed tactics and missed mates. Mates continue to the end, and the engine answers each of your moves.
  - *Spot the threat*: you play your opponent's strongest reply to your mistake.
  - *Find a safe move*: any move that keeps the position counts.
  - *Find a good move*: quiet positions, with some tolerance.
  - *Which move is better?*: your game move against Stockfish's.

  Answers are checked live by Stockfish, so any move that holds up is accepted. Positions that were already lost, and small slips where several moves were about equally good, are not turned into exercises. They are habits, covered by the advice cards. A leak card's *Practice this* button drills just that pattern.
- **Play it out vs Maia:** start from the position before one of your mistakes and play the rest as a game against [Maia-3](#human-difficulty-optional-maia-3), which moves the way a human of a chosen rating does (your opponent's rating by default). Practice checks one move. This checks whether you can actually win the position, or hold it, against a human-like opponent.
  - Choose *Play out vs Maia* next to *Start practice*, or press *Play it out vs Maia* after an exercise or on one of your mistakes in the game review.
  - Maia's replies are drawn from its predicted move probabilities, leaving out moves under 2%. So every game is different, and Maia makes human mistakes.
  - Stockfish grades each of your moves (?!, ?, ??), shows the eval, and gives a hint on request. You can take moves back.
  - The game ends at checkmate or a draw. It also ends when Stockfish sees an edge of about +9 for 3 turns in a row (after at least 8 of your moves), after 60 moves, or when you stop. A forced mate is always played out.
  - The goal depends on how the position stood: win it (you were winning), don't lose (about level), or hold it (you were worse, so a draw counts).
  - The first game downloads Maia (about 23 MB, once). The *Human difficulty* option does not need to be on.
  Moving around: drag or click pieces. ◀ ▶ (or the arrow keys) step through the last few moves of the game before the exercise, the moves you played, and, once it is over, the full engine line. *Previous* / *Next* move between positions, which keep their state. Keys: `h` hint, `s` solution, `n` / `p` next / previous position, Enter to continue.
- **Plain-language feedback:** a coach summary (how many serious mistakes per game, where you go wrong most, whether you convert won positions, how you play when short on time, and the top 3 things to work on). Every mistake is described in words, for example "you went from clearly better to losing", rather than only as a win-percentage number.
- **Dashboard:**
  - summary cards: total mistakes, average accuracy and W/D/L, weakest phase (errors per 100 of your moves), most blunder-prone piece, winning positions converted, endgames held, errors in time trouble, #1 leak
  - slipped wins: games where you reached +1.5, fell below +0.5 for good, and did not win
  - bar charts by pattern, situation, phase, piece and your top 5 problem openings (split by color)
  - a filterable, sortable **top 100 mistakes** table
  - click any mistake to see the position on a board, with your move in red, Stockfish's best move in green and the opponent's best reply in amber
- **Stored games list:** click any stored game to see the dashboard for that game alone, or switch the dashboard to *all stored games for this user*.


## Puzzles

The **Puzzles** tab serves puzzles from the [Lichess puzzle database](https://database.lichess.org/#puzzles) (CC0, public domain).

- **Difficulty:** *Easier*, *Normal* or *Harder* serve puzzles 200 points below, at, or 200 above your puzzle rating. You can also type a rating.
- **Puzzle rating:** starts at the average rating in your analyzed games, or 1200 without one. It goes up when you solve and down when you miss (a simple Elo update). Solving with a hint leaves it unchanged. Rating, streak and the puzzles you've seen are stored in the browser.
- **Themes:** mates, forks, pins and skewers, loose pieces, discovered attacks, and more. *Your weak spots* picks the themes that match your most costly mistake patterns from the analysis (for example *Allowed a fork* → fork puzzles).
- **How it plays:** the opponent's move is played first, then you find the rest. Any mating move counts. Drag or click to move. ◀ ▶ replay the moves, `h` hint, `s` solution, Enter for the next puzzle.

The puzzles are split by rating into `puzzles/0500.json` … `puzzles/2700.json`. There are 300 puzzles per 100 points, about 40 KB a file, and only the band you play is downloaded. To rebuild them:

```bash
curl -sL https://database.lichess.org/lichess_db_puzzle.csv.zst | zstd -dc | head -n 1000000 > sample.csv
node tools/build-puzzles.js sample.csv
```

## Scoresheet: photo to PGN

The **Scoresheet** tab turns a photo of a paper scoresheet into a PGN, in the browser. The photo is not uploaded.

1. **Choose a photo** (on a phone, this can open the camera), or press **Try a sample sheet** to see it work on a generated sheet of the Opera game.
2. **Mark the moves.** Drag the four corners of the box onto the White and Black columns, not the move numbers. Set *first move* and *rows* so the purple lines fall on the sheet's lines, and add a box for each further column of moves. The corners move on their own, so a tilted photo still lines up.
3. **Read the moves.** Each cell is cut out, cleaned up and cropped to the writing. The handwriting model ([TrOCR](https://huggingface.co/microsoft/trocr-small-handwritten) small) never transcribes freely. It scores every *legal* move in the position against the cell image, including the usual handwritten forms (`Nf3`/`Nf3+`, `exd5`/`ed5`, `O-O`/`0-0`). So the result is always a legal game.
   - Optionally Maia-3 adds how likely a human of the given rating is to play each move.
   - A small beam search keeps the 3 best games, because one misread move changes every position after it.
   - An empty cell, or checkmate on the board, ends the game.
4. **Check it.** Moves are colored by confidence. Click one to see the cell cut from the photo, the closest alternatives and the position. Pick another move, or say the game ended there, and the rest is read again.
5. Add the players, result and date, then **Copy** or **Download** the PGN, or press **Analyze this game** to open the full review.

Limits:
- The model (about 64 MB, quantized) downloads once. Reading takes about 3 s per move, so a 40-move game takes about 4 minutes.
- In tests on generated sheets it read the clean sample perfectly, and 31 of 33 moves on a rotated, blurred, unevenly lit copy.
- It has not been tested on many real sheets yet, and messy handwriting will need more fixing. Always check the moves against the photo.
- TrOCR is by Microsoft (MIT license) and runs on [Transformers.js](https://github.com/huggingface/transformers.js) loaded from jsDelivr.

## Human difficulty (optional, Maia-3)

Tick **"Also show how hard each mistake was…"** under the form to turn this on. It is off by default.

[Maia-3](https://github.com/CSSLab/maia3) is a neural network trained to predict the move a human of a given rating plays. For each mistake it gives:

- **Found by:** how many players at your rating find the best move. It is labelled **Easy** (40% or more), **Medium** (15–40%) or **Hard** (under 15%).
- **How common your move was** at your rating, and the three most common moves there. These appear in the mistake popup and in the game review.

What it changes:

- **Coach summary:** counts how many serious mistakes were "easy". Most players at your level would have avoided those, so they are the cheapest points to win back.
- **Practice:** favours positions that players at your level can solve but often miss.

How it runs:

- The model, about 23 MB, comes from Hugging Face. It runs in the browser with ONNX Runtime Web, through [`maia3-js`](https://www.npmjs.com/package/maia3-js) loaded from esm.sh.
- It downloads once and is then cached. Results are stored with each game.
- Ratings come from the PGN, clamped to 600–2600.
- Maia-3 is by the University of Toronto CSSLab, and its code is AGPL-3.0.

## How strong you played (optional, Maia-3)

A rating estimate from your moves alone, not from the result or from Stockfish. Maia-3 says how likely each of your moves was for players rated 600, 800, … 2600. Multiplying that over a game shows which rating explains your moves best. The estimate is the average over that ladder, weighted by how well each rating fits, with a ± spread.

- **Game review:** *How strong did I play?* under the accuracy box estimates the game, with a split by opening, middlegame and endgame (phases with fewer than 8 counted moves are left blank).
- **Dashboard:** the *How strong you played* panel estimates the games in view, 10, 25 or 50 at a time, or all of them. It shows your moves pooled over all estimated games, a split by phase, and a chart of the estimate game by game with your rating for reference. Click a dot to review that game.
- Counted: your moves from move 4 on, except forced moves and moves in positions that were already decided (beyond ±5 before the move).
- Cost: 11 batched Maia passes per move, a few seconds a game in the browser. Results are stored with each game, and you can stop at any time.
- Limits: one game says little (often ±200–300). Maia learned from Lichess games, and Lichess ratings run a few hundred points above Chess.com's for the same strength (more in daily games), so compare games and phases with each other rather than with your Chess.com rating.

## AI coach (optional, Claude)

Click **✦ AI coach** in the header and paste your own [Anthropic API key](https://platform.claude.com/settings/keys) to turn this on. Without a key nothing changes.

- **Why? Explain in words:** in the game review (any inaccuracy, mistake, miss or blunder) and after each practice position. Claude writes 2–4 sentences on what went wrong, the point of the better move, and what to look for next time.
- **Your training plan:** a panel under the coach summary on the dashboard (3 or more games). Claude reads the statistics on the page (overall numbers, the groups that clearly differ, mistakes by phase, conversion, the clock, your costliest habits, and openings played twice or more) and writes a short plan: what is going well, what costs you points, and tasks for the next two weeks. It sends no moves or games. It ends with buttons that start Practice on the patterns it picked. The plan is saved per player, and the panel says when the games in view have changed since it was written.
- **Chat about a game:** *✦ Ask Claude about this game* in the game review. Claude gets the whole game with Stockfish's evaluation after every move, the bad moves with the best move instead, and the mistake patterns. Each question also says which position the board is showing, side lines included. While answering it can use three tools that run in your browser:
  - `stockfish_eval`: Stockfish on any position (evaluation and best line).
  - `stockfish_try_move`: how good a given move is compared with the best move, and the best reply.
  - `play_moves`: the position after a line, with legal moves (so Claude never has to work out a FEN itself).

  Each tool call shows as a line in the chat, such as "♟ Stockfish checked Nd2: −1.20". An explanation's *Ask a follow-up* link opens the chat.
- **Chat about your games:** under the training plan on the dashboard. Claude gets the same statistics as the plan, plus the plan itself, and can use the same tools.
- **Conversations are saved:** a game's chat with the game in IndexedDB, the dashboard chat per player in local storage. *Clear chat* starts over. Prompt caching keeps follow-up questions cheap, and the running cost of each chat is shown under it.
- **Grounded in the engine:** Claude does not calculate. It gets what Stockfish and the pattern detector already found: the position and piece list, the move played, Stockfish's best line, the best reply to the move played, the material at the end of each line, the mistake pattern, and the Maia figure if that is on. It is told to use only those lines.
- **Paid once:** each explanation is saved with the game in IndexedDB, and the plan in local storage, so opening them again costs nothing. The model and the cost of each answer are shown under it.
- **Models:** Claude Opus 5.6 (default), Sonnet 5.6, or Haiku 5.5 (cheapest). Opus 5.6 needs the default 30-day data retention on your Anthropic organization; with zero data retention, pick another model. On a safety decline the API retries on Anthropic's recommended fallback model (server-side fallbacks).
- **Privacy:** the key is kept in this browser's local storage and sent only to `api.anthropic.com`, straight from the page (there is no server in between). Only what you ask about is sent to Anthropic: the facts about that position, or the statistics for the plan.
- The [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) loads from esm.sh the first time you use it.

## How mistakes are found

1. The first 6 plies (3 full moves) are skipped.
2. For each of your moves, Stockfish scores the position before and after it, from your side of the board.
3. Scores become a win chance with the Lichess formula:
   `Win% = 50 + 50 · (2 / (1 + e^(−0.00368208 · cp)) − 1)`. A forced mate counts as ±10000 cp.
4. How much win chance the move lost decides its label:

   | Win% lost | Label |
   |---|---|
   | 10 – 15 | Inaccuracy |
   | 15 – 25 | Mistake |
   | > 25 | Blunder |

   A move that matches Stockfish's own best move is never flagged.
5. Each mistake is tagged with:
   - **Phase:** Opening (moves 1–12), Middlegame (13–30), Endgame (31+)
   - **Piece moved**
   - **Opening:** ECO code and name from Chess.com

## Smart mistake patterns

Inspired by [Blackbox Chess](https://blackboxchess.app/how-it-works), this goes past "you hung a piece". Every flagged move gets one **pattern** (what went wrong on the board) and any number of **situations** (when it went wrong).

A pattern is only assigned when the engine's own line backs it up. Material has to actually change hands within the next 4 plies, and it is measured against Stockfish's best line, so a sacrifice the engine would also make is not called a blunder.

| Pattern | How it is detected |
|---|---|
| Walked into mate | After your move the opponent has a forced mate. |
| Back-rank mate | Same, and the engine's mating line ends with a rook or queen mating your king on its home rank. |
| Missed a forced mate | You had a forced mate and played something that lost it. |
| Allowed a fork | The opponent's best reply lands a piece that attacks two or more of your valuable pieces (the king, pieces worth more than the attacker, or undefended pieces), and you lose material. |
| Ignored a threat | The piece that gets taken did not move. It was already attacked before your move (undefended, or attacked by a cheaper piece). |
| Removed a defender | The piece that gets taken was safe before your move. Your move took away its defender or opened a line. |
| Moved into an attack | The piece you just moved is the one that gets won. |
| Greedy capture | You captured something, and the engine line shows you losing more than you took. |
| Allowed a pin or skewer | The opponent's reply puts a bishop, rook or queen on a line through two of your pieces, and you lose material. |
| Missed a winning tactic | Stockfish's best line wins 2+ points of material and your move did not. A fork is mentioned when the best move was one. |
| Let a passed pawn through / Missed a promotion | A promotion appears early in the opponent's line, or in your own best line. |
| Weakened king shelter | You pushed an f/g/h pawn in front of your castled king (or an a/b/c pawn on the queenside) with queens still on the board. |
| Exposed the king | A non-castling king move with queens still on the board, outside the endgame. |
| Positional / strategic | Everything else: no tactic, but a clear loss of win chance. |

| Situation | Rule |
|---|---|
| In time trouble | Affordable time per move (remaining clock ÷ max(10, 40 − move number) + increment) has fallen below half of what it was at the start, or less than 10% of the game time is left. |
| Moved too fast | Spent less than ¼ of the affordable time, without being in time trouble. |
| Long think, still wrong | Spent 2× the affordable time or more. |
| Let up when winning | Win chance was 70% or more before the move. |
| Right after another mistake (tilt) | Within two of your moves after a previous mistake. |
| Position already bad | Win chance was 25% or less before the move. These count for the least. |

Clock data comes from the `%clk` comments in Chess.com PGNs. Daily games have no clock analysis.

**Game-level signals:**
- **Weakest phase:** mistakes per 100 of your moves, not raw counts. A phase needs 40+ of your moves to be ranked.
- **Conversion:** the share of games where you reached +1.5 that you went on to win.
- **Slipped wins:** games where the eval dropped below +0.5 and never came back, and you did not win. The slip move is linked into the review.
- **Endgames held:** the eval is read at the first point few pieces are left. You held it if you won from +1.5, or did not lose from equal. Endgame types (rook, pawn, minor-piece, queen) are compared.
- **Clock:** mistakes and blunders per 100 moves when low on time, against normal time.

All of this is computed from the stored records (the PGN plus the engine score of every position), so a rule change never means analyzing games again.

Accuracy per game is the average of the Lichess per-move accuracy formula, `103.1668 · e^(−0.04354 · loss) − 3.1669`. It is close to Lichess's number but not identical, because Lichess also weights moves by volatility.

## Run it locally

A web worker can't start from a `file://` page, so serve the folder over HTTP:

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Deploy on GitHub Pages

1. Push this folder to a GitHub repository.
2. Open **Settings → Pages**, choose **Deploy from a branch**, then pick `main` and `/ (root)`.
3. The site goes live at `https://<user>.github.io/<repo>/`.

All paths are relative, so it works from a project subfolder.

## Project layout

```
index.html    page markup
style.css     dark, responsive styles
app.js        Chess.com API, UCI wrapper, analysis, storage, dashboard, board
insights.js   smart mistake patterns, situations, game-level signals, leak ranking
review.js     move-by-move game review (eval bar, graph, classifications)
practice.js   exercises from your own mistakes; shared drag-and-drop board input
spar.js       play a mistake position out against Maia (runs on the practice board)
puzzles.js    Puzzles tab: rating, themes, weak spots
maia.js       optional human difficulty (Maia-3)
strength.js   optional rating estimate from your moves (Maia-3)
scoresheet.js Scoresheet tab: photo of a paper scoresheet to PGN (TrOCR + legal moves)
stats.js      comparisons and trend charts (plain SVG)
coach.js      optional AI explanations and training plan (Claude, your own API key)
chat.js       optional AI chat with Stockfish tools
puzzles/      Lichess puzzles by rating band, plus index.json
tools/        build-puzzles.js (makes puzzles/ from the Lichess CSV)
worker.js     starts Stockfish in a Web Worker
lib/          Stockfish 10 (niklasf/stockfish.js, GPLv3)
  stockfish.wasm.js, stockfish.wasm   WebAssembly build (used by default)
  stockfish.js                        asm.js build (for browsers without WebAssembly)
```

chess.js 0.10.3 loads from cdnjs. If the local worker can't start, app.js builds a **Blob URL worker** that loads Stockfish from cdnjs instead. That gets around the browser rule against starting a worker from another origin.

## Notes and limits

- **Speed:** depth 12 takes about 0.05–0.3 s per position on a recent laptop. 50 games is roughly 3,000 positions, so expect a few minutes. Lower the depth for faster, rougher results.
- **Chess.com API:** requests are made one at a time. On HTTP 429 (rate limit) the app waits and retries.
- **Single game by link:** Chess.com's public API has no endpoint for one game, so the app searches the username's monthly archives from newest to oldest until it finds the game ID. The username must be one of the two players. Pasting the PGN skips the search.
- Variants (Chess960 and others) are skipped.
- Stored games are kept per game URL and side. A game stored at a lower depth than the current setting is analyzed again.

## License

The puzzles come from the Lichess puzzle database, released under CC0.

Stockfish is GPLv3. That covers the files in `lib/` and, when they are distributed together, the project as a whole.
