// Tests for the Node-side conversion pipeline in lib/converter.mjs.
//
// The real pipeline needs a headless browser. These tests swap the
// `playwright` import for an in-memory fake (via a module resolve hook), so
// everything that runs in Node is exercised for real: mode dispatch and
// fallback, browser launch order, the local asset server, writing the PPTX,
// and the quality warnings. What runs *inside* the page (dom-to-pptx, the
// duplicate-slide fingerprint) is only reachable with a real browser and is
// covered by test/e2e.test.mjs instead.
//
// No network, no API keys, no machine-specific paths: every file lives in a
// fresh temp directory.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import module from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Fake `playwright`: converter.mjs gets this module instead of the real one.
// Each test decides how the fake browser behaves through FAKE.launch.
// ---------------------------------------------------------------------------
const FAKE_PLAYWRIGHT_SOURCE = `
export const chromium = {
  launch: (opts) => globalThis.__slidesmithFake.launch(opts),
};
`;
const FAKE_PLAYWRIGHT_URL = 'data:text/javascript,' + encodeURIComponent(FAKE_PLAYWRIGHT_SOURCE);

const canHook = typeof module.registerHooks === 'function' || typeof module.register === 'function';

function installPlaywrightHook() {
  if (typeof module.registerHooks === 'function') {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'playwright' && String(context.parentURL).endsWith('/lib/converter.mjs')) {
          return { url: FAKE_PLAYWRIGHT_URL, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    return;
  }
  // Node 20.6 - 22.14: async hooks registered from a data: URL.
  const hooks = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'playwright' && String(context.parentURL).endsWith('/lib/converter.mjs')) {
        return { url: ${JSON.stringify(FAKE_PLAYWRIGHT_URL)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }`;
  module.register('data:text/javascript,' + encodeURIComponent(hooks));
}

let convert;
if (canHook) {
  installPlaywrightHook();
  ({ convert } = await import('../lib/converter.mjs'));
}

const FAKE = (globalThis.__slidesmithFake = { launch: null });

// 1x1 PNG, used as the fake screenshot.
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/**
 * Build a fake browser.
 *  - evaluate: array of scripted results for page.evaluate, in call order.
 *    An entry may be a function (receives the evaluate argument).
 *  - slides: number of `.slide` handles screenshots mode sees.
 *  - topLevel: number of `body > *` children (screenshots mode, no .slide).
 *  - onGoto(url): hook run inside page.goto (used to probe the server).
 *  - failAddScript: make the editable path throw at addScriptTag.
 */
function fakeBrowser(opts = {}) {
  const log = { gotoUrls: [], evaluateArgs: [], contexts: [], addScriptTags: 0, closed: 0, screenshots: 0 };
  const queue = [...(opts.evaluate ?? [])];

  const makeHandle = () => ({
    scrollIntoViewIfNeeded: async () => {},
    screenshot: async () => { log.screenshots += 1; return PNG_1PX; },
  });

  const makePage = () => ({
    setViewportSize: async () => {},
    setDefaultTimeout: () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    goto: async (url) => {
      log.gotoUrls.push(url);
      if (opts.onGoto) await opts.onGoto(url);
    },
    addScriptTag: async () => {
      log.addScriptTags += 1;
      if (opts.failAddScript) throw new Error(opts.failAddScript);
    },
    evaluate: async (fn, arg) => {
      log.evaluateArgs.push(arg);
      if (queue.length === 0) {
        // screenshots mode asks for the top-level element count
        return opts.topLevel ?? 1;
      }
      const next = queue.shift();
      return typeof next === 'function' ? next(arg) : next;
    },
    $$: async (selector) => {
      assert.equal(selector, '.slide');
      return Array.from({ length: opts.slides ?? 0 }, makeHandle);
    },
    $: async () => makeHandle(),
  });

  const browser = {
    newPage: async () => makePage(),
    newContext: async (ctxOpts) => { log.contexts.push(ctxOpts); return { newPage: async () => makePage() }; },
    close: async () => { log.closed += 1; },
  };
  return { browser, log };
}

/** Install a fake whose launch() always succeeds with the given browser. */
function useBrowser(fake) {
  const launches = [];
  FAKE.launch = async (launchOpts) => { launches.push(launchOpts); return fake.browser; };
  return launches;
}

function pptxSlideCount(buffer) {
  // ZIP entry names are stored uncompressed, so slide part names are visible.
  const names = new Set(buffer.toString('latin1').match(/ppt\/slides\/slide\d+\.xml/g) ?? []);
  return names.size;
}

function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

let work;
let deckDir;
let deckHtml;

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'slidesmith-pipeline-'));
  deckDir = path.join(work, 'deck');
  await mkdir(path.join(deckDir, 'assets'), { recursive: true });
  deckHtml = path.join(deckDir, '演示 deck.html');
  await writeFile(deckHtml, '<html><body><div class="slide">Hello</div></body></html>');
  await writeFile(path.join(deckDir, 'assets', 'style.css'), 'body{}');
  await writeFile(path.join(deckDir, 'assets', 'logo.svg'), '<svg/>');
  await writeFile(path.join(deckDir, 'assets', 'font.woff2'), 'w2');
  await writeFile(path.join(deckDir, 'assets', 'data.bin'), 'bin');
  // Files the server must never hand out.
  await writeFile(path.join(work, 'secret.txt'), 'TOP SECRET');
  await mkdir(path.join(work, 'deck-private'));
  await writeFile(path.join(work, 'deck-private', 'key.txt'), 'PRIVATE KEY');
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

beforeEach(() => {
  FAKE.launch = async () => { throw new Error('test did not configure a fake browser'); };
});

const opts = { skip: !canHook && 'module hooks need Node 20.6+' };

// ---------------------------------------------------------------------------
// 1. Mode dispatch, fallback and option validation
// ---------------------------------------------------------------------------

test('editable failure falls back to screenshots and reports fellBack', opts, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const fake = fakeBrowser({ failAddScript: 'exotic CSS', slides: 2 });
  useBrowser(fake);
  const out = path.join(work, 'fallback.pptx');

  const result = await convert(deckHtml, out, { quiet: true });

  assert.equal(result.mode, 'screenshots');
  assert.equal(result.fellBack, true);
  assert.equal(result.slideCount, 2);
  assert.equal(fake.log.addScriptTags, 1, 'editable path was attempted first');
  assert.ok(
    warn.mock.calls.some((c) => /Editable conversion failed: exotic CSS/.test(c.arguments[0])),
    'the editable error is surfaced as a warning',
  );
  assert.equal(pptxSlideCount(await readFile(out)), 2);
});

test('fallback: false rethrows the editable error and skips screenshots', opts, async () => {
  const fake = fakeBrowser({ failAddScript: 'exotic CSS' });
  useBrowser(fake);

  await assert.rejects(
    convert(deckHtml, path.join(work, 'nofallback.pptx'), { quiet: true, fallback: false }),
    /exotic CSS/,
  );
  assert.equal(fake.log.contexts.length, 0, 'no screenshots context was created');
  assert.equal(fake.log.closed, 1, 'browser is closed even though conversion failed');
  assert.equal(existsSync(path.join(work, 'nofallback.pptx')), false);
});

test('mode: screenshots never touches the editable path and honours scale', opts, async () => {
  const fake = fakeBrowser({ slides: 1 });
  useBrowser(fake);

  const r1 = await convert(deckHtml, path.join(work, 'shots-default.pptx'), { quiet: true, mode: 'screenshots' });
  assert.equal(r1.mode, 'screenshots');
  assert.equal(r1.fellBack, false);
  assert.equal(fake.log.addScriptTags, 0);
  assert.deepEqual(fake.log.contexts[0], { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });

  await convert(deckHtml, path.join(work, 'shots-3x.pptx'), { quiet: true, mode: 'screenshots', scale: 3 });
  assert.equal(fake.log.contexts[1].deviceScaleFactor, 3);
});

test('invalid scale values are rejected before any browser is launched', opts, async () => {
  let launched = 0;
  FAKE.launch = async () => { launched += 1; throw new Error('should not launch'); };
  for (const scale of [0, -1, Number.NaN, '2', null]) {
    await assert.rejects(
      convert(deckHtml, path.join(work, 'x.pptx'), { mode: 'screenshots', scale }),
      (err) => err instanceof TypeError && /scale must be a finite positive number/.test(err.message),
      `scale ${String(scale)} should be rejected`,
    );
  }
  assert.equal(launched, 0);
});

// ---------------------------------------------------------------------------
// 2. Browser lookup order: system Chrome, then Edge, then bundled Chromium
// ---------------------------------------------------------------------------

test('browser lookup tries chrome, then msedge, then bundled chromium, all headless', opts, async () => {
  const fake = fakeBrowser({ slides: 1 });
  const attempts = [];
  FAKE.launch = async (launchOpts) => {
    attempts.push(launchOpts);
    if (attempts.length < 3) throw new Error('not installed');
    return fake.browser;
  };

  await convert(deckHtml, path.join(work, 'order.pptx'), { quiet: true, mode: 'screenshots' });
  assert.deepEqual(attempts, [
    { headless: true, channel: 'chrome' },
    { headless: true, channel: 'msedge' },
    { headless: true },
  ]);
});

test('browser lookup stops at the first browser that launches', opts, async () => {
  const fake = fakeBrowser({ slides: 1 });
  const attempts = [];
  FAKE.launch = async (launchOpts) => {
    attempts.push(launchOpts.channel ?? 'bundled');
    if (launchOpts.channel === 'chrome') throw new Error('no chrome');
    return fake.browser;
  };

  await convert(deckHtml, path.join(work, 'edge.pptx'), { quiet: true, mode: 'screenshots' });
  assert.deepEqual(attempts, ['chrome', 'msedge']);
});

test('no browser at all gives an actionable error', opts, async () => {
  FAKE.launch = async () => { throw new Error('nope'); };
  await assert.rejects(
    convert(deckHtml, path.join(work, 'none.pptx'), { quiet: true, mode: 'screenshots' }),
    (err) => /No browser found/.test(err.message)
      && /Install Chrome or Edge/.test(err.message)
      && /npx playwright install chromium/.test(err.message),
  );
});

// ---------------------------------------------------------------------------
// 3. Local asset server: serves the deck folder and nothing outside it
// ---------------------------------------------------------------------------

test('local server serves the deck folder with MIME types and blocks escapes', opts, async () => {
  let port;
  const probes = {};
  const fake = fakeBrowser({
    slides: 1,
    onGoto: async (url) => {
      port = Number(new URL(url).port);
      probes.page = await rawGet(port, new URL(url).pathname);
      probes.css = await rawGet(port, '/assets/style.css');
      probes.svg = await rawGet(port, '/assets/logo.svg');
      probes.woff2 = await rawGet(port, '/assets/font.woff2');
      probes.unknown = await rawGet(port, '/assets/data.bin');
      probes.missing = await rawGet(port, '/assets/nope.png');
      probes.parent = await rawGet(port, '/..%2Fsecret.txt');
      probes.sibling = await rawGet(port, '/..%2Fdeck-private%2Fkey.txt');
      probes.badEncoding = await rawGet(port, '/%E0%A4%A');
    },
  });
  useBrowser(fake);

  await convert(deckHtml, path.join(work, 'server.pptx'), { quiet: true, mode: 'screenshots' });

  // The page URL encodes the file name (spaces, non-ASCII) and round-trips.
  assert.match(fake.log.gotoUrls[0], /^http:\/\/127\.0\.0\.1:\d+\/%E6%BC%94%E7%A4%BA%20deck\.html$/);
  assert.equal(probes.page.status, 200);
  assert.match(probes.page.headers['content-type'], /^text\/html/);
  assert.match(probes.page.body, /class="slide"/);

  assert.equal(probes.css.headers['content-type'], 'text/css');
  assert.equal(probes.svg.headers['content-type'], 'image/svg+xml');
  assert.equal(probes.woff2.headers['content-type'], 'font/woff2');
  assert.equal(probes.unknown.headers['content-type'], 'application/octet-stream');
  assert.equal(probes.css.headers['access-control-allow-origin'], '*');
  assert.equal(probes.missing.status, 404);

  assert.equal(probes.parent.status, 403, 'encoded ../ must not leave the deck folder');
  assert.doesNotMatch(probes.parent.body, /TOP SECRET/);
  assert.equal(probes.sibling.status, 403, 'a sibling folder sharing the name prefix is still outside');
  assert.doesNotMatch(probes.sibling.body, /PRIVATE KEY/);
  assert.equal(probes.badEncoding.status, 400);

  // The server is shut down once conversion finishes.
  await assert.rejects(rawGet(port, '/assets/style.css'), /ECONNREFUSED/);
});

test('local server is shut down when conversion fails', opts, async () => {
  let port;
  const fake = fakeBrowser({
    onGoto: async (url) => { port = Number(new URL(url).port); throw new Error('page crashed'); },
  });
  useBrowser(fake);

  await assert.rejects(
    convert(deckHtml, path.join(work, 'crash.pptx'), { quiet: true, fallback: false }),
    /page crashed/,
  );
  assert.equal(fake.log.closed, 1);
  await assert.rejects(rawGet(port, '/assets/style.css'), /ECONNREFUSED/);
});

// ---------------------------------------------------------------------------
// 4. Editable output: bytes on disk, slide count, quality warnings
// ---------------------------------------------------------------------------

const PPTX_BYTES = Buffer.from('PK\u0003\u0004 pretend pptx payload');

test('editable mode writes the exported bytes into a new nested folder', opts, async () => {
  const fake = fakeBrowser({
    evaluate: [4, PPTX_BYTES.toString('base64'), { dups: [], fontErrors: [] }],
  });
  useBrowser(fake);
  const out = path.join(work, 'new', 'nested', 'deck.pptx');

  const result = await convert(deckHtml, out, { quiet: true });

  assert.deepEqual(await readFile(out), PPTX_BYTES);
  assert.deepEqual(result, {
    slideCount: 4,
    fileSize: PPTX_BYTES.length,
    outputPath: out,
    mode: 'editable',
    warnings: [],
  });
  assert.equal(fake.log.evaluateArgs[1], true, 'fonts are embedded by default');
});

test('autoEmbedFonts: false reaches the in-page export', opts, async () => {
  const fake = fakeBrowser({
    evaluate: [1, PPTX_BYTES.toString('base64'), { dups: [], fontErrors: [] }],
  });
  useBrowser(fake);
  await convert(deckHtml, path.join(work, 'nofonts.pptx'), { quiet: true, autoEmbedFonts: false });
  assert.equal(fake.log.evaluateArgs[1], false);
});

test('a deck without class="slide" counts as one slide and warns about dropped elements', opts, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const fake = fakeBrowser({
    evaluate: [0, 3, PPTX_BYTES.toString('base64'), { dups: [], fontErrors: [] }],
  });
  useBrowser(fake);

  const result = await convert(deckHtml, path.join(work, 'noslides.pptx'), { quiet: true });

  assert.equal(result.slideCount, 1);
  assert.ok(warn.mock.calls.some((c) => /only the first of 3 top-level elements/.test(c.arguments[0])));
});

test('quality audit turns duplicates and failed fonts into warnings', opts, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {}); // first run is not quiet
  const audit = { dups: [[1, 2], [4, 5]], fontErrors: ['Inter', 'Noto Serif SC', 'Inter'] };
  const fake = fakeBrowser({ evaluate: [5, PPTX_BYTES.toString('base64'), audit] });
  useBrowser(fake);

  const loud = await convert(deckHtml, path.join(work, 'audit.pptx'), {});
  assert.deepEqual(loud.warnings, [
    'Slides 1 and 2 are identical — possible duplicate or missing content.',
    'Slides 4 and 5 are identical — possible duplicate or missing content.',
    'Fonts failed to load (will be substituted): Inter, Noto Serif SC',
  ]);
  const printed = warn.mock.calls.map((c) => c.arguments[0]).join('\n');
  assert.match(printed, /Quality warnings/);
  assert.match(printed, /Slides 4 and 5 are identical/);

  // quiet keeps the warnings in the result but prints nothing.
  warn.mock.resetCalls();
  const fake2 = fakeBrowser({ evaluate: [5, PPTX_BYTES.toString('base64'), audit] });
  useBrowser(fake2);
  const silent = await convert(deckHtml, path.join(work, 'audit-quiet.pptx'), { quiet: true });
  assert.equal(silent.warnings.length, 3);
  assert.equal(warn.mock.callCount(), 0);
});

// ---------------------------------------------------------------------------
// 5. Screenshots output: one full-bleed image slide per .slide
// ---------------------------------------------------------------------------

test('screenshots mode builds one PPTX slide per .slide element', opts, async () => {
  const fake = fakeBrowser({ slides: 3 });
  useBrowser(fake);
  const out = path.join(work, 'shots', 'three.pptx');

  const result = await convert(deckHtml, out, { quiet: true, mode: 'screenshots' });

  const buf = await readFile(out);
  assert.equal(buf.subarray(0, 2).toString('ascii'), 'PK');
  assert.equal(pptxSlideCount(buf), 3);
  assert.equal(fake.log.screenshots, 3);
  assert.equal(result.slideCount, 3);
  assert.equal(result.fileSize, buf.length);
  assert.equal(result.outputPath, out);
});

test('screenshots mode without class="slide" captures the first element and warns', opts, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const fake = fakeBrowser({ slides: 0, topLevel: 2 });
  useBrowser(fake);
  const out = path.join(work, 'shots-noslide.pptx');

  const result = await convert(deckHtml, out, { quiet: true, mode: 'screenshots' });

  assert.equal(result.slideCount, 1);
  assert.equal(pptxSlideCount(await readFile(out)), 1);
  assert.ok(warn.mock.calls.some((c) => /only the first of 2 top-level elements will be captured/.test(c.arguments[0])));
});
