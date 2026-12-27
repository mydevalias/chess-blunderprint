/*
 * Stockfish worker loader.
 *
 * Loads the single-threaded Stockfish 10 build (niklasf/stockfish.js). It needs no
 * SharedArrayBuffer, so it works on GitHub Pages without COOP/COEP headers.
 *
 * Order tried:
 *   1. local lib/stockfish.wasm.js + lib/stockfish.wasm (same origin)
 *   2. the same files from cdnjs
 *   3. the asm.js build (lib/stockfish.js) when WebAssembly is not available
 *
 * Once loaded, the engine takes over self.onmessage and speaks plain UCI:
 * postMessage('go depth 12') in, UCI text lines out.
 *
 * app.js can also run this same code inside a Blob URL worker (with self.SF_BASE set
 * to the CDN) when this file cannot be started as a worker, e.g. from file://.
 */
(function () {
  var CDN = 'https://cdnjs.cloudflare.com/ajax/libs/stockfish.js/10.0.2/';
  var localBase;
  try { localBase = new URL('lib/', self.location.href).href; } catch (e) { localBase = CDN; }
  var base = self.SF_BASE || localBase;

  var hasWasm = typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';

  // The engine fetches "stockfish.wasm" relative to the worker script.
  // Point that request at the folder the engine script was actually loaded from.
  var realFetch = self.fetch ? self.fetch.bind(self) : null;
  var wasmBase = base;
  if (realFetch) {
    self.fetch = function (input, init) {
      if (typeof input === 'string' && /(^|\/)stockfish\.wasm$/.test(input)) {
        input = wasmBase + 'stockfish.wasm';
      }
      return realFetch(input, init);
    };
  }

  function load(from) {
    wasmBase = from;
    importScripts(from + (hasWasm ? 'stockfish.wasm.js' : 'stockfish.js'));
  }

  try {
    load(base);
  } catch (err) {
    if (base === CDN) throw err;
    load(CDN);
  }
})();
