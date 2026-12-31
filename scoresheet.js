/* Scoresheet: a photo of a paper scoresheet to a PGN, in the browser.
 *
 * 1. You mark where the moves are: one box per column of moves (White and Black cells, not
 *    the move numbers). Each box has four draggable corners, so a tilted or slightly skewed
 *    photo still lines up. The box is split evenly into rows, two cells per row.
 * 2. Each cell is cut out of the photo (bilinear warp), turned to grey and its contrast
 *    stretched. Cells with almost no ink mark the end of the game.
 * 3. Reading is constrained to legal moves. The handwriting model (TrOCR small, trained on
 *    handwritten English lines) does not transcribe the cell. Instead it scores every legal
 *    move in the position, as text, against the cell image (teacher forcing: the probability
 *    of that exact string). Common ways of writing a move count too ("Nf3+" or "Nf3",
 *    "exd5" or "ed5", "O-O" or "0-0"). Optionally Maia-3 adds how likely a human is to play
 *    each move, which settles look-alikes such as a4/d4 or Bb5/Bd5.
 * 4. A small beam search (SHEET_BEAM games) runs over the moves, because one misread move
 *    changes every position after it. The best game is shown with a confidence per move.
 *    You can fix any move (or say where the game ended); reading then runs again, reusing
 *    the work already done.
 *
 * Nothing is uploaded. TrOCR (Microsoft, MIT) runs on Transformers.js (Apache-2.0) in
 * ONNX Runtime Web; the quantized model is about 64 MB, cached by the browser after the
 * first time.
 */
'use strict';

const SHEET_TJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';
const SHEET_MODEL = 'Xenova/trocr-small-handwritten';
const SHEET_BEAM = 3;            // games kept while reading
const SHEET_PRIOR = 1.0;         // weight of Maia's log-probability against the handwriting score
const SHEET_PRIOR_FLOOR = 1e-3;  // a move Maia finds very unlikely still gets this much
const SHEET_MAX_SIDE = 2400;     // photos are scaled down to this
const SHEET_BATCH = 40;          // candidate strings per decoder run
const SHEET_BLANK = 0.004;       // share of ink pixels below which a cell counts as empty
const SHEET_CELL_H = 96;         // height of a cut-out cell, in pixels
let SHEET_TONE = [0.3, 0.75];    // stroke core / paper, as shares of the paper-to-ink range

// The ways a move is commonly written by hand.
function sanVariants(san) {
  const base = san.replace(/[+#]$/, '');
  const v = new Set([base, san]);
  if (base.includes('x')) v.add(base.replace('x', ''));
  if (base.includes('=')) v.add(base.replace('=', ''));
  if (base.startsWith('O-O')) v.add(base.replace(/O/g, '0'));
  // Pawn captures are often written with only the files: "exd5" -> "ed5", "ed"
  if (/^[a-h]x[a-h][1-8]/.test(base)) v.add(base[0] + base.slice(2));
  return [...v];
}

// ------------------------------------------------------------------ the handwriting model

const SheetOCR = {
  T: null,
  model: null,
  processor: null,
  tokenizer: null,
  loading: null,

  load(onProgress) {
    if (this.model) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const T = await import(SHEET_TJS);
      const files = {};
      const progress_callback = (p) => {
        if (p.status !== 'progress' || !p.total) return;
        files[p.file] = [p.loaded, p.total];
        const v = Object.values(files);
        onProgress && onProgress(v.reduce((s, x) => s + x[0], 0), v.reduce((s, x) => s + x[1], 0));
      };
      this.processor = await T.AutoProcessor.from_pretrained(SHEET_MODEL, { progress_callback });
      this.tokenizer = await T.AutoTokenizer.from_pretrained(SHEET_MODEL, { progress_callback });
      this.model = await T.VisionEncoderDecoderModel.from_pretrained(SHEET_MODEL, { dtype: 'q8', progress_callback });
      const cfg = this.model.config;
      this.start = cfg.decoder_start_token_id ?? 2;
      this.eos = cfg.eos_token_id ?? 2;
      this.pad = cfg.pad_token_id ?? 1;
      this.T = T;
    })().catch((e) => { this.loading = null; throw e; });
    return this.loading;
  },

  // The image encoder's output for one cell, kept so its moves can be scored many times.
  async encode(canvas) {
    const img = await this.T.RawImage.fromURL(canvas.toDataURL('image/png'));
    const { pixel_values } = await this.processor(img);
    const out = await this.model.sessions['model'].run({ pixel_values: pixel_values.ort_tensor ?? pixel_values });
    const hs = Object.values(out)[0];
    return { data: hs.data, dims: hs.dims, type: hs.type };
  },

  // log P(text | cell) for each string, ending with the end-of-text token.
  async score(enc, strings) {
    const T = this.T;
    const out = new Map();
    const [, S, H] = enc.dims;
    for (let i0 = 0; i0 < strings.length; i0 += SHEET_BATCH) {
      const chunk = strings.slice(i0, i0 + SHEET_BATCH);
      const toks = chunk.map((s) => this.tokenizer.encode(s, { add_special_tokens: false }));
      const L = Math.max(...toks.map((x) => x.length)) + 1;
      const B = chunk.length;
      const ids = new BigInt64Array(B * L);
      toks.forEach((tk, i) => {
        const row = [this.start, ...tk];
        for (let j = 0; j < L; j++) ids[i * L + j] = BigInt(j < row.length ? row[j] : this.pad);
      });
      const rep = new enc.data.constructor(B * S * H);
      for (let i = 0; i < B; i++) rep.set(enc.data, i * S * H);
      const res = await this.model({
        encoder_outputs: new T.Tensor(enc.type, rep, [B, S, H]),
        decoder_input_ids: new T.Tensor('int64', ids, [B, L]),
      });
      const V = res.logits.dims[2];
      const d = res.logits.data;
      toks.forEach((tk, i) => {
        const tgt = [...tk, this.eos];
        let s = 0;
        for (let j = 0; j < tgt.length; j++) {
          const off = (i * L + j) * V;
          let mx = -Infinity;
          for (let v = 0; v < V; v++) if (d[off + v] > mx) mx = d[off + v];
          let z = 0;
          for (let v = 0; v < V; v++) z += Math.exp(d[off + v] - mx);
          s += d[off + tgt[j]] - mx - Math.log(z);
        }
        out.set(chunk[i], s);
      });
    }
    return out;
  },
};

// ------------------------------------------------------------------ geometry and cells

const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
// Point (u, v) of a quad [top-left, top-right, bottom-right, bottom-left], u and v in 0..1.
function quadPoint(q, u, v) {
  return lerp(lerp(q[0], q[1], u), lerp(q[3], q[2], u), v);
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function pointInQuad(q, p) {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const [xi, yi] = q[i], [xj, yj] = q[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Cuts one cell out of the grey image. Returns { canvas, ink }.
function cutCell(gray, q, u0, u1, v0, v1) {
  const a = quadPoint(q, u0, v0), b = quadPoint(q, u1, v0), c = quadPoint(q, u0, v1);
  const H = SHEET_CELL_H;
  const W = Math.max(64, Math.min(640, Math.round((H * dist(a, b)) / Math.max(1, dist(a, c)))));
  const px = new Float32Array(W * H);
  const { w: gw, h: gh, data } = gray;
  const at = (x, y) => data[Math.max(0, Math.min(gh - 1, y)) * gw + Math.max(0, Math.min(gw - 1, x))];
  for (let y = 0; y < H; y++) {
    const v = v0 + ((y + 0.5) / H) * (v1 - v0);
    for (let x = 0; x < W; x++) {
      const [sx, sy] = quadPoint(q, u0 + ((x + 0.5) / W) * (u1 - u0), v);
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      px[y * W + x] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
    }
  }
  // Paper = a bright percentile, ink = a dark one; stretch between them.
  const sorted = Float32Array.from(px).sort();
  const paper = sorted[Math.floor(sorted.length * 0.9)];
  const dark = sorted[Math.floor(sorted.length * 0.01)];
  // Ink: dark pixels away from the cell's edges (where the printed lines are).
  const isInk = (x, y) => px[y * W + x] < paper * 0.6;
  const ys = Math.floor(H * 0.12), ye = Math.ceil(H * 0.88), xs = Math.floor(W * 0.04), xe = Math.ceil(W * 0.96);
  let ink = 0;
  const colInk = new Array(W).fill(0), rowInk = new Array(H).fill(0);
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      if (isInk(x, y)) { ink++; colInk[x]++; rowInk[y]++; }
    }
  }
  const inkShare = ink / ((ye - ys) * (xe - xs));
  // Crop to the writing plus a margin: the model squeezes its input to a square, so a short
  // move in a wide, mostly empty cell would come out squashed and tiny.
  let x0 = xs, x1 = xe - 1, y0 = ys, y1 = ye - 1;
  if (inkShare >= SHEET_BLANK) {
    const minCol = 1, minRow = 1;
    while (x0 < x1 && colInk[x0] <= minCol) x0++;
    while (x1 > x0 && colInk[x1] <= minCol) x1--;
    while (y0 < y1 && rowInk[y0] <= minRow) y0++;
    while (y1 > y0 && rowInk[y1] <= minRow) y1--;
  }
  const m = Math.round(H * 0.12);
  x0 = Math.max(0, x0 - m); x1 = Math.min(W - 1, x1 + m);
  y0 = Math.max(0, y0 - m); y1 = Math.min(H - 1, y1 + m);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const g = canvas.getContext('2d');
  const img = g.createImageData(cw, ch);
  // A steep curve: the dark core of each stroke goes black and the soft edge (blur, shadow)
  // goes white, so strokes stay thin like ink on paper instead of turning bold.
  const span = Math.max(30, paper - dark);
  const [lo, hi] = SHEET_TONE;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      let t = Math.max(0, Math.min(1, ((px[(y + y0) * W + x + x0] - dark) / span - lo) / (hi - lo)));
      t = t * t * (3 - 2 * t);
      const i = (y * cw + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.round(t * 255);
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return { canvas, ink: inkShare };
}

// ------------------------------------------------------------------ sample sheet

// A made-up sheet in a handwriting-style font, to try the tab without a photo.
// The game is Morphy vs Duke Karl and Count Isouard, Paris 1858 (the "Opera game").
const SAMPLE_GAME = ['e4', 'e5', 'Nf3', 'd6', 'd4', 'Bg4', 'dxe5', 'Bxf3', 'Qxf3', 'dxe5', 'Bc4', 'Nf6', 'Qb3', 'Qe7', 'Nc3', 'c6', 'Bg5', 'b5', 'Nxb5', 'cxb5', 'Bxb5+', 'Nbd7', 'O-O-O', 'Rd8', 'Rxd7', 'Rxd7', 'Rd1', 'Qe6', 'Bxd7+', 'Nxd7', 'Qb8+', 'Nxb8', 'Rd8#'];

function sampleSheet() {
  const W = 1200, H = 1600;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#fbfaf5';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#333';
  g.font = 'bold 34px Georgia, serif';
  g.fillText('SCORESHEET', 470, 80);
  g.font = '22px Georgia, serif';
  g.fillText('White: Paul Morphy', 80, 140);
  g.fillText('Black: Duke Karl / Count Isouard', 620, 140);
  const top = 220, rowH = 44, rows = 30;
  const blocks = [{ x: 60, first: 1 }, { x: 630, first: 31 }];
  const colN = 60, colW = 225;
  g.strokeStyle = '#999';
  g.lineWidth = 1.5;
  for (const bl of blocks) {
    for (let r = 0; r <= rows; r++) {
      g.beginPath(); g.moveTo(bl.x, top + r * rowH); g.lineTo(bl.x + colN + 2 * colW, top + r * rowH); g.stroke();
    }
    for (const x of [bl.x, bl.x + colN, bl.x + colN + colW, bl.x + colN + 2 * colW]) {
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + rows * rowH); g.stroke();
    }
    g.fillStyle = '#555';
    g.font = '20px Georgia, serif';
    for (let r = 0; r < rows; r++) g.fillText(String(bl.first + r), bl.x + 12, top + r * rowH + 30);
  }
  const fonts = ['"Bradley Hand"', '"Segoe Print"', '"Comic Sans MS"', 'cursive'];
  g.fillStyle = '#1d2a6e';
  SAMPLE_GAME.forEach((san, i) => {
    const moveNo = Math.floor(i / 2) + 1;
    const bl = blocks[moveNo <= rows ? 0 : 1];
    const r = moveNo - bl.first;
    const x = bl.x + colN + (i % 2) * colW + 22 + Math.random() * 30;
    const y = top + r * rowH + 32 + (Math.random() - 0.5) * 5;
    g.save();
    g.translate(x, y);
    g.rotate((Math.random() - 0.5) * 0.06);
    g.font = `${30 + Math.round(Math.random() * 4)}px ${fonts.join(', ')}`;
    g.fillText(i % 3 === 0 ? san.replace('+', '') : san, 0, 0);   // some checks left unwritten, as people do
    g.restore();
  });
  const box = (bl) => [[bl.x + colN, top], [bl.x + colN + 2 * colW, top], [bl.x + colN + 2 * colW, top + rows * rowH], [bl.x + colN, top + rows * rowH]];
  return { canvas: c, blocks: [{ quad: box(blocks[0]), first: 1, rows }, { quad: box(blocks[1]), first: 31, rows }] };
}

// ------------------------------------------------------------------ the tab

const Sheet = {
  img: null,        // canvas holding the (scaled) photo
  gray: null,       // { w, h, data: Float32Array } for cutting cells
  blocks: [],       // { quad, first, rows }
  drag: null,
  view: null,       // { scale, ox, oy } image -> canvas
  cells: new Map(), // ply -> { canvas, ink, url, enc, scores: Map }
  priors: new Map(),
  fixed: {},        // ply -> SAN you chose
  endAt: null,      // ply where the game ended (no move there)
  result: null,     // { plies: [...], fens: [...] }
  sel: null,
  reading: false,
  stopRequested: false,
  runId: 0,

  // ---------------------------------------------------------------- photo and grid

  async loadFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const im = new Image();
      im.src = url;
      await im.decode();
      this.setImage(im, im.naturalWidth, im.naturalHeight);
    } catch (e) {
      this.status('That file could not be opened as an image.');
    } finally {
      URL.revokeObjectURL(url);
    }
  },

  setImage(source, w, h, blocks) {
    const k = Math.min(1, SHEET_MAX_SIDE / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round(h * k);
    const g = c.getContext('2d');
    g.drawImage(source, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const gray = new Float32Array(c.width * c.height);
    for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    this.img = c;
    this.gray = { w: c.width, h: c.height, data: gray };
    const W = c.width, H = c.height;
    this.blocks = blocks || [{ quad: [[W * 0.08, H * 0.15], [W * 0.47, H * 0.15], [W * 0.47, H * 0.92], [W * 0.08, H * 0.92]], first: 1, rows: 30 }];
    this.resetReading();
    $('ssWork').classList.remove('hidden');
    this.renderBlocks();
    this.draw();
    this.renderResult();
    this.status(blocks ? 'A generated sample sheet. The boxes are already in place: press Read the moves.' : '');
  },

  resetReading() {
    this.cells = new Map();
    this.priors = new Map();
    this.fixed = {};
    this.endAt = null;
    this.result = null;
    this.sel = null;
  },

  // The grid changed: cells must be cut again, and earlier choices may no longer apply.
  gridChanged() {
    this.cells = new Map();
    this.result = null;
    this.sel = null;
    this.renderResult();
  },

  draw() {
    const cv = $('ssCanvas');
    if (!this.img) return;
    const stage = cv.parentElement;
    const maxW = stage.clientWidth;
    const maxH = Math.max(320, window.innerHeight * 0.75);
    const scale = Math.min(maxW / this.img.width, maxH / this.img.height);
    const cw = Math.round(this.img.width * scale), ch = Math.round(this.img.height * scale);
    const dpr = window.devicePixelRatio || 1;
    cv.width = cw * dpr;
    cv.height = ch * dpr;
    cv.style.width = cw + 'px';
    cv.style.height = ch + 'px';
    this.view = { scale };
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.drawImage(this.img, 0, 0, cw, ch);
    const P = (p) => [p[0] * scale, p[1] * scale];
    this.blocks.forEach((bl, bi) => {
      const q = bl.quad;
      const line = (a, b) => { const A = P(a), B = P(b); g.beginPath(); g.moveTo(A[0], A[1]); g.lineTo(B[0], B[1]); g.stroke(); };
      g.strokeStyle = 'rgba(148,116,240,0.55)';
      g.lineWidth = 1;
      for (let r = 1; r < bl.rows; r++) line(quadPoint(q, 0, r / bl.rows), quadPoint(q, 1, r / bl.rows));
      line(quadPoint(q, 0.5, 0), quadPoint(q, 0.5, 1));
      g.strokeStyle = '#9474f0';
      g.lineWidth = 2.5;
      for (let i = 0; i < 4; i++) line(q[i], q[(i + 1) % 4]);
      // highlight the selected move's cell
      if (this.sel !== null) {
        const cell = this.cellList().find((x) => x.ply === this.sel);
        if (cell && cell.bi === bi) {
          const u0 = cell.col * 0.5, u1 = u0 + 0.5, v0 = cell.row / bl.rows, v1 = (cell.row + 1) / bl.rows;
          const pts = [quadPoint(q, u0, v0), quadPoint(q, u1, v0), quadPoint(q, u1, v1), quadPoint(q, u0, v1)].map(P);
          g.fillStyle = 'rgba(232,180,60,0.30)';
          g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); g.fill();
        }
      }
      q.forEach((p) => {
        const [x, y] = P(p);
        g.fillStyle = '#9474f0';
        g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.fill();
        g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke();
      });
      const [lx, ly] = P(q[0]);
      g.font = '600 12px system-ui, sans-serif';
      const label = `moves ${bl.first}–${bl.first + bl.rows - 1}`;
      g.fillStyle = 'rgba(20,18,30,0.8)';
      g.fillRect(lx, ly - 20, g.measureText(label).width + 12, 18);
      g.fillStyle = '#fff';
      g.fillText(label, lx + 6, ly - 7);
    });
  },

  toImage(e) {
    const r = $('ssCanvas').getBoundingClientRect();
    return [(e.clientX - r.left) / this.view.scale, (e.clientY - r.top) / this.view.scale];
  },

  wireCanvas() {
    const cv = $('ssCanvas');
    cv.addEventListener('pointerdown', (e) => {
      if (!this.img || this.reading) return;
      const p = this.toImage(e);
      const tol = 18 / this.view.scale;
      let best = null;
      this.blocks.forEach((bl, bi) => bl.quad.forEach((q, ci) => {
        const d = dist(q, p);
        if (d < tol && (!best || d < best.d)) best = { bi, ci, d };
      }));
      if (best) this.drag = { kind: 'corner', bi: best.bi, ci: best.ci };
      else {
        const bi = this.blocks.findIndex((bl) => pointInQuad(bl.quad, p));
        if (bi < 0) return;
        this.drag = { kind: 'move', bi, from: p, orig: this.blocks[bi].quad.map((x) => x.slice()) };
      }
      e.preventDefault();
      cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener('pointermove', (e) => {
      if (!this.drag) {
        if (!this.img) return;
        const p = this.toImage(e);
        const near = this.blocks.some((bl) => bl.quad.some((q) => dist(q, p) < 18 / this.view.scale));
        cv.style.cursor = near ? 'grab' : this.blocks.some((bl) => pointInQuad(bl.quad, p)) ? 'move' : 'default';
        return;
      }
      const p = this.toImage(e);
      const clamp = (pt) => [Math.max(0, Math.min(this.img.width, pt[0])), Math.max(0, Math.min(this.img.height, pt[1]))];
      const bl = this.blocks[this.drag.bi];
      if (this.drag.kind === 'corner') bl.quad[this.drag.ci] = clamp(p);
      else {
        const dx = p[0] - this.drag.from[0], dy = p[1] - this.drag.from[1];
        bl.quad = this.drag.orig.map((q) => clamp([q[0] + dx, q[1] + dy]));
      }
      this.draw();
    });
    const end = () => {
      if (!this.drag) return;
      this.drag = null;
      this.gridChanged();
      this.draw();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
  },

  renderBlocks() {
    const el = $('ssBlocks');
    el.innerHTML = this.blocks.map((bl, i) => `
      <div class="ss-block">
        <b>Box ${i + 1}</b>
        <label>first move <input type="number" min="1" max="200" value="${bl.first}" data-i="${i}" data-k="first"></label>
        <label>rows <input type="number" min="1" max="60" value="${bl.rows}" data-i="${i}" data-k="rows"></label>
        ${this.blocks.length > 1 ? `<button class="btn small" data-remove="${i}">Remove</button>` : ''}
      </div>`).join('') +
      (this.blocks.length < 3 ? '<button class="btn small" id="ssAddBlock">Add a box for the next column of moves</button>' : '');
    el.querySelectorAll('input').forEach((inp) => {
      inp.onchange = () => {
        const v = Math.max(1, Math.round(Number(inp.value) || 1));
        this.blocks[Number(inp.dataset.i)][inp.dataset.k] = v;
        this.gridChanged();
        this.draw();
      };
    });
    el.querySelectorAll('[data-remove]').forEach((b) => {
      b.onclick = () => { this.blocks.splice(Number(b.dataset.remove), 1); this.renderBlocks(); this.gridChanged(); this.draw(); };
    });
    const add = $('ssAddBlock');
    if (add) add.onclick = () => {
      const last = this.blocks[this.blocks.length - 1];
      const w = this.img.width;
      const dx = Math.min(w * 0.45, w - Math.max(...last.quad.map((q) => q[0])) - 4);
      this.blocks.push({ quad: last.quad.map((q) => [Math.min(w, q[0] + Math.max(20, dx)), q[1]]), first: last.first + last.rows, rows: last.rows });
      this.renderBlocks();
      this.gridChanged();
      this.draw();
    };
  },

  // Every cell, in move order: { ply, bi, row, col }.
  cellList() {
    const out = [];
    this.blocks.forEach((bl, bi) => {
      for (let r = 0; r < bl.rows; r++) for (let c = 0; c < 2; c++) out.push({ ply: (bl.first - 1 + r) * 2 + c, bi, row: r, col: c });
    });
    const seen = new Set();
    return out.sort((a, b) => a.ply - b.ply).filter((x) => (seen.has(x.ply) ? false : seen.add(x.ply)));
  },

  cellOf(cell) {
    if (this.cells.has(cell.ply)) return this.cells.get(cell.ply);
    const bl = this.blocks[cell.bi];
    const padU = 0.02, padV = 0.08;
    const u0 = cell.col * 0.5 + padU, u1 = cell.col * 0.5 + 0.5 - padU;
    const v0 = (cell.row + padV) / bl.rows, v1 = (cell.row + 1 - padV) / bl.rows;
    const cut = cutCell(this.gray, bl.quad, u0, u1, v0, v1);
    const out = { ...cut, url: cut.canvas.toDataURL('image/png'), enc: null, scores: new Map() };
    this.cells.set(cell.ply, out);
    return out;
  },

  async priorOf(fen, fens) {
    if (!$('ssMaia').checked) return null;
    const elo = Math.max(600, Math.min(2600, Number($('ssElo').value) || 1500));
    const key = fen + '|' + elo;
    if (!this.priors.has(key)) this.priors.set(key, await Maia.policy(fen, elo, elo, fens.slice(0, -1)));
    return this.priors.get(key);
  },

  // ---------------------------------------------------------------- reading

  async read() {
    if (this.reading || !this.img) return;
    const id = ++this.runId;
    this.reading = true;
    this.stopRequested = false;
    $('ssRead').disabled = true;
    $('ssStop').hidden = false;
    try {
      this.status('Loading the handwriting model (about 64 MB, only the first time)…');
      await SheetOCR.load((l, t) => { if (t > 5e6) this.status(`Loading the handwriting model… ${Math.round((l / t) * 100)}% of ${Math.round(t / 1e6)} MB`); });
      if ($('ssMaia').checked && !Maia.model) {
        this.status('Loading Maia (about 23 MB, only the first time)…');
        await Maia.load();
      }
      await this.decode(id);
    } catch (e) {
      this.status('Could not read the sheet: ' + (e.message || e));
    } finally {
      this.reading = false;
      $('ssRead').disabled = false;
      $('ssStop').hidden = true;
    }
  },

  // Beam search over the whole game. Each state: { fen, fens, sans, ucis, lp }.
  async decode(id) {
    const cells = this.cellList();
    const start = new Chess().fen();
    let beam = [{ fen: start, fens: [start], sans: [], ucis: [], lp: 0 }];
    let stopNote = '';
    const t0 = Date.now();
    let read = 0;
    for (const cell of cells) {
      if (this.stopRequested || id !== this.runId) { stopNote = 'Stopped.'; break; }
      if (this.endAt !== null && cell.ply >= this.endAt) { stopNote = 'The game ends here, as you set it.'; break; }
      const board = new Chess(beam[0].fen);
      if (board.game_over()) { stopNote = board.in_checkmate() ? 'Checkmate on the board, so the game ends there.' : 'The game is drawn on the board here.'; break; }
      const data = this.cellOf(cell);
      const forced = this.fixed[cell.ply];
      if (data.ink < SHEET_BLANK && !forced) { stopNote = `Move ${this.moveName(cell.ply)} is empty, so the game ends there.`; break; }
      const per = beam.map((st) => {
        let moves = new Chess(st.fen).moves({ verbose: true });
        if (forced) moves = moves.filter((m) => m.san === forced);
        return { st, moves };
      });
      if (!per.some((x) => x.moves.length)) {
        stopNote = forced ? `${forced} is not legal at move ${this.moveName(cell.ply)} in the game read so far.` : 'The game is over on the board here.';
        break;
      }
      const left = read ? formatDuration((((Date.now() - t0) / read) * Math.max(0, this.countInked(cells, cell.ply))) / 1000) : '';
      this.status(`Reading move ${this.moveName(cell.ply)} ${cell.ply % 2 ? '(Black)' : '(White)'}` + (left ? ` · about ${left} left` : ''));
      const need = new Set();
      for (const { moves } of per) for (const m of moves) for (const v of sanVariants(m.san)) if (!data.scores.has(v)) need.add(v);
      if (need.size) {
        if (!data.enc) data.enc = await SheetOCR.encode(data.canvas);
        const sc = await SheetOCR.score(data.enc, [...need]);
        sc.forEach((v, k) => data.scores.set(k, v));
      }
      const next = [];
      for (const { st, moves } of per) {
        const prior = moves.length > 1 ? await this.priorOf(st.fen, st.fens) : null;
        for (const m of moves) {
          next.push({ st, m, s: this.moveScore(data, m, prior) });
        }
      }
      next.sort((a, b) => b.st.lp + b.s - (a.st.lp + a.s));
      const seen = new Set();
      beam = [];
      for (const x of next) {
        const ch = new Chess(x.st.fen);
        ch.move(x.m.san);
        const fen = ch.fen();
        if (seen.has(fen)) continue;
        seen.add(fen);
        beam.push({ fen, fens: [...x.st.fens, fen], sans: [...x.st.sans, x.m.san], ucis: [...x.st.ucis, x.m.from + x.m.to + (x.m.promotion || '')], lp: x.st.lp + x.s });
        if (beam.length >= SHEET_BEAM) break;
      }
      read++;
      // Show the best game so far as it grows.
      if (read % 4 === 0) { this.result = this.explain(beam[0]); this.renderResult(); }
    }
    if (id !== this.runId) return;
    this.result = this.explain(beam[0]);
    this.result.note = stopNote;
    const unsure = this.result.plies.filter((p) => p.conf < 0.6).length;
    this.status(`Read ${this.result.plies.length} moves (${Math.ceil(this.result.plies.length / 2)} full moves) in ${formatDuration((Date.now() - t0) / 1000)}. ` +
      (unsure ? `${unsure} ${unsure === 1 ? 'is' : 'are'} unsure (yellow or red): click to check ${unsure === 1 ? 'it' : 'them'} against the photo.` : 'Check them against the photo anyway.') + (stopNote ? ' ' + stopNote : ''));
    this.renderResult();
  },

  countInked(cells, fromPly) {
    let n = 0;
    for (const c of cells) {
      if (c.ply <= fromPly) continue;
      const d = this.cellOf(c);
      if (d.ink < SHEET_BLANK) break;
      n++;
    }
    return n;
  },

  moveScore(data, m, prior) {
    const ocr = Math.max(...sanVariants(m.san).map((v) => (data.scores.has(v) ? data.scores.get(v) : -99)));
    const pr = prior ? Math.log(Math.max(Maia.prob({ moves: prior }, m.from + m.to + (m.promotion || '')) || 0, SHEET_PRIOR_FLOOR)) : 0;
    return ocr + SHEET_PRIOR * pr;
  },

  // For the chosen game: each move with its alternatives and a confidence (share of the
  // probability among the legal moves in that position).
  explain(st) {
    const plies = st.sans.map((san, i) => {
      const fen = st.fens[i];
      const data = this.cells.get(i);
      const moves = new Chess(fen).moves({ verbose: true });
      const key = fen + '|' + Math.max(600, Math.min(2600, Number($('ssElo').value) || 1500));
      const prior = $('ssMaia').checked && moves.length > 1 ? this.priors.get(key) || null : null;
      const scored = data ? moves.map((m) => ({ san: m.san, s: this.moveScore(data, m, prior) })) : [{ san, s: 0 }];
      const top = Math.max(...scored.map((x) => x.s));
      const z = scored.reduce((a, x) => a + Math.exp(x.s - top), 0);
      const alts = scored.map((x) => ({ san: x.san, p: Math.exp(x.s - top) / z })).sort((a, b) => b.p - a.p);
      const me = alts.find((a) => a.san === san);
      return { san, uci: st.ucis[i], fenBefore: fen, fenAfter: st.fens[i + 1], conf: this.fixed[i] ? 1 : me ? me.p : 0, alts: alts.slice(0, 5), fixed: !!this.fixed[i] };
    });
    return { plies, fens: st.fens };
  },

  moveName(ply) {
    return Math.floor(ply / 2) + 1 + (ply % 2 ? '…' : '.');
  },

  // ---------------------------------------------------------------- result panel

  renderResult() {
    const el = $('ssResult');
    if (!this.result || !this.result.plies.length) {
      el.innerHTML = this.img ? '<p class="hint">The moves will appear here as they are read. Each one is checked against the rules, so the result is always a legal game; what can go wrong is reading a different legal move than the one written.</p>' : '';
      return;
    }
    const r = this.result;
    let moves = '';
    r.plies.forEach((p, i) => {
      if (i % 2 === 0) moves += `<span class="ss-no">${i / 2 + 1}.</span>`;
      const cls = p.fixed ? 'fixed' : p.conf >= 0.85 ? 'hi' : p.conf >= 0.6 ? 'mid' : 'lo';
      moves += `<button class="ss-mv ${cls}${this.sel === i ? ' cur' : ''}" data-ply="${i}" title="${p.fixed ? 'Set by you' : Math.round(p.conf * 100) + '% sure'}">${escapeHtml(p.san)}</button>`;
    });
    let detail = '';
    if (this.sel !== null && r.plies[this.sel]) {
      const p = r.plies[this.sel];
      const cell = this.cells.get(this.sel);
      const legal = new Chess(p.fenBefore).moves().sort();
      detail = `<div class="ss-detail">
        <div class="ss-detail-head"><b>Move ${this.moveName(this.sel)} ${escapeHtml(p.san)}</b> <span class="faint">${p.fixed ? 'set by you' : Math.round(p.conf * 100) + '% sure'}</span></div>
        ${cell ? `<img class="ss-crop" src="${cell.url}" alt="The cell as cut from the photo">` : ''}
        <div class="ss-alts">${p.alts.map((a) => `<button class="btn small${a.san === p.san ? ' primary' : ''}" data-use="${escapeHtml(a.san)}">${escapeHtml(a.san)} <small>${Math.round(a.p * 100)}%</small></button>`).join('')}</div>
        <div class="ss-pick"><select id="ssPick">${legal.map((s) => `<option${s === p.san ? ' selected' : ''}>${escapeHtml(s)}</option>`).join('')}</select>
          <button class="btn small" id="ssUse">Use this move</button>
          <button class="btn small" id="ssEnd" title="Everything from here on is ignored">The game ended before this move</button>
          ${p.fixed ? '<button class="btn small" id="ssUnfix">Let it read this one again</button>' : ''}</div>
        <div id="ssBoard" class="board ss-board"></div>
      </div>`;
    }
    const result = this.hdr('ssRes') || '*';
    el.innerHTML = `
      <div class="ss-legend"><span class="ss-mv hi">sure</span><span class="ss-mv mid">fairly sure</span><span class="ss-mv lo">unsure</span><span class="ss-mv fixed">set by you</span></div>
      <div class="ss-moves">${moves}</div>
      ${r.note ? `<p class="hint">${escapeHtml(r.note)}</p>` : ''}
      ${this.endAt !== null ? '<p class="hint">You set where the game ended. <button class="btn small" id="ssUnend">Read on past it</button></p>' : ''}
      ${detail}
      <div class="ss-headers">
        <label class="field"><span>White</span><input id="ssWhite" value="${escapeHtml(this.hdr('ssWhite'))}"></label>
        <label class="field"><span>Black</span><input id="ssBlack" value="${escapeHtml(this.hdr('ssBlack'))}"></label>
        <label class="field small"><span>Result</span><select id="ssRes">${['*', '1-0', '0-1', '1/2-1/2'].map((x) => `<option${x === result ? ' selected' : ''}>${x}</option>`).join('')}</select></label>
        <label class="field small"><span>Date</span><input id="ssDate" placeholder="2026.12.31" value="${escapeHtml(this.hdr('ssDate'))}"></label>
        <label class="field"><span>Event</span><input id="ssEvent" value="${escapeHtml(this.hdr('ssEvent'))}"></label>
      </div>
      <textarea id="ssPgn" class="ss-pgn" rows="5" readonly></textarea>
      <div class="buttons">
        <button class="btn small" id="ssCopy">Copy PGN</button>
        <button class="btn small" id="ssDownload">Download PGN</button>
        <label class="field inline"><span>I played</span><select id="ssSide"><option value="w">White</option><option value="b">Black</option></select></label>
        <button class="btn small primary" id="ssAnalyze">Analyze this game</button>
      </div>`;
    if (this._side) $('ssSide').value = this._side;
    this.updatePgn();
    el.querySelectorAll('.ss-mv[data-ply]').forEach((b) => { b.onclick = () => this.select(Number(b.dataset.ply)); });
    el.querySelectorAll('[data-use]').forEach((b) => { b.onclick = () => this.fix(this.sel, b.dataset.use); });
    const on = (bid, fn) => { const x = document.getElementById(bid); if (x) x.onclick = fn; };
    on('ssUse', () => this.fix(this.sel, $('ssPick').value));
    on('ssEnd', () => { this.endAt = this.sel; this.sel = null; this.cut(); });
    on('ssUnend', () => { this.endAt = null; this.read(); });
    on('ssUnfix', () => { delete this.fixed[this.sel]; this.read(); });
    on('ssCopy', async () => { try { await navigator.clipboard.writeText($('ssPgn').value); $('ssCopy').textContent = 'Copied'; } catch (e) { $('ssPgn').select(); } });
    on('ssDownload', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([$('ssPgn').value], { type: 'application/x-chess-pgn' }));
      a.download = 'scoresheet.pgn';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    on('ssAnalyze', () => this.analyze());
    ['ssWhite', 'ssBlack', 'ssRes', 'ssDate', 'ssEvent'].forEach((k) => { $(k).oninput = $(k).onchange = () => { this._hdr = { ...this._hdr, [k]: $(k).value }; this.updatePgn(); }; });
    $('ssSide').onchange = () => { this._side = $('ssSide').value; };
    if (this.sel !== null && r.plies[this.sel]) {
      const p = r.plies[this.sel];
      renderBoard(p.fenAfter, [], [{ sq: p.uci.slice(0, 2), color: 'last' }, { sq: p.uci.slice(2, 4), color: 'last' }], this.sel % 2 ? 'b' : 'w', $('ssBoard'));
    }
  },

  hdr(k) { return (this._hdr && this._hdr[k]) || ''; },

  select(ply) {
    this.sel = this.sel === ply ? null : ply;
    this.renderResult();
    this.draw();
  },

  fix(ply, san) {
    if (ply === null || !san) return;
    this.fixed[ply] = san;
    // Choices after this one were made for the old position; drop the ones that no longer fit.
    this.sel = ply;
    this.read();
  },

  // The game ends before `endAt`: keep the moves before it.
  cut() {
    if (!this.result) return;
    const n = this.endAt;
    this.result.plies = this.result.plies.slice(0, n);
    this.result.fens = this.result.fens.slice(0, n + 1);
    this.result.note = '';
    this.renderResult();
    this.draw();
  },

  pgn() {
    const ch = new Chess();
    const hdr = {
      Event: $('ssEvent') ? $('ssEvent').value || 'Scoresheet' : 'Scoresheet',
      Date: ($('ssDate') && $('ssDate').value) || '????.??.??',
      White: ($('ssWhite') && $('ssWhite').value) || '?',
      Black: ($('ssBlack') && $('ssBlack').value) || '?',
      Result: ($('ssRes') && $('ssRes').value) || '*',
    };
    Object.entries(hdr).forEach(([k, v]) => ch.header(k, v));
    for (const p of this.result ? this.result.plies : []) ch.move(p.san);
    const body = ch.pgn({ max_width: 80 });
    return /(\*|1-0|0-1|1\/2-1\/2)\s*$/.test(body) ? body : body + ' ' + hdr.Result;
  },

  updatePgn() {
    if ($('ssPgn')) $('ssPgn').value = this.pgn();
  },

  analyze() {
    const pgn = this.pgn();
    document.querySelector('.tab[data-tab="single"]').click();
    $('singleInput').value = pgn;
    $('singleSide').value = $('ssSide') ? $('ssSide').value : 'w';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    $('startBtn').click();
  },

  status(text) { $('ssStatus').textContent = text; },

  wire() {
    $('ssFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) this.loadFile(f); e.target.value = ''; });
    $('ssSample').addEventListener('click', () => {
      const s = sampleSheet();
      this._hdr = { ssWhite: 'Paul Morphy', ssBlack: 'Duke Karl / Count Isouard', ssEvent: 'Paris Opera', ssDate: '1858.??.??', ssRes: '1-0' };
      this.setImage(s.canvas, s.canvas.width, s.canvas.height, s.blocks);
    });
    $('ssRead').addEventListener('click', () => this.read());
    $('ssStop').addEventListener('click', () => { this.stopRequested = true; this.status('Stopping after this move…'); });
    ['ssMaia', 'ssElo'].forEach((k) => $(k).addEventListener('change', () => { if (this.result) this.status('Press Read the moves to read again with this setting.'); }));
    this.wireCanvas();
    let t = null;
    window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => this.draw(), 120); });
  },
};
