// Tests for how bin/cli.mjs turns arguments into a convert() call and how it
// reports the result.
//
// The CLI runs as a real child process, but `../lib/converter.mjs` is swapped
// for a stub (via a module resolve hook loaded with --import) that prints the
// arguments it received and returns a scripted result. That way the tests see
// exactly which input, output path and options the CLI would convert with,
// without needing a browser.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import module from 'node:module';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.mjs');

const STUB_CONVERTER = `
export async function convert(input, output, options) {
  process.stdout.write('@@CALL ' + JSON.stringify({ input, output, options }) + '\\n');
  const scripted = process.env.SLIDESMITH_STUB_RESULT ? JSON.parse(process.env.SLIDESMITH_STUB_RESULT) : null;
  if (scripted && scripted.error) throw new Error(scripted.error);
  return scripted ?? { slideCount: 1, mode: options.mode, fellBack: false };
}
`;
const STUB_URL = 'data:text/javascript,' + encodeURIComponent(STUB_CONVERTER);

const PRELOAD = `
import module from 'node:module';
const STUB_URL = ${JSON.stringify(STUB_URL)};
const isConverter = (specifier, parentURL) =>
  specifier === '../lib/converter.mjs' && String(parentURL).endsWith('/bin/cli.mjs');
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isConverter(specifier, context.parentURL)) return { url: STUB_URL, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
} else {
  const hooks = 'export async function resolve(s, c, n) {' +
    ' if (s === "../lib/converter.mjs" && String(c.parentURL).endsWith("/bin/cli.mjs"))' +
    ' return { url: ' + JSON.stringify(STUB_URL) + ', shortCircuit: true };' +
    ' return n(s, c); }';
  module.register('data:text/javascript,' + encodeURIComponent(hooks));
}
`;

const canHook = typeof module.registerHooks === 'function' || typeof module.register === 'function';
const opts = { skip: !canHook && 'module hooks need Node 20.6+' };

let work;
let preloadUrl;

before(async () => {
  work = await realpath(await mkdtemp(path.join(tmpdir(), 'slidesmith-cli-')));  // macOS: /var -> /private/var
  const preloadPath = path.join(work, 'stub-converter-preload.mjs');
  await writeFile(preloadPath, PRELOAD);
  preloadUrl = pathToFileURL(preloadPath).href;
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

function run(args, { result, cwd = work } = {}) {
  const env = { ...process.env };
  delete env.SLIDESMITH_STUB_RESULT;
  if (result) env.SLIDESMITH_STUB_RESULT = JSON.stringify(result);
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', preloadUrl, CLI, ...args], { cwd, env }, (error, stdout, stderr) => {
      const callLine = stdout.split('\n').find((l) => l.startsWith('@@CALL '));
      resolve({
        code: error ? (error.code ?? 1) : 0,
        stdout,
        stderr,
        call: callLine ? JSON.parse(callLine.slice('@@CALL '.length)) : null,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Output path resolution
// ---------------------------------------------------------------------------

test('default output is <input name>.pptx in the current directory, not next to the input', opts, async () => {
  const r = await run(['decks/talk.final.html']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.call.input, 'decks/talk.final.html');
  assert.equal(r.call.output, path.join(work, 'talk.final.pptx'));
});

test('second positional argument is the output path', opts, async () => {
  const r = await run(['in.html', 'out/custom.pptx']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.call.output, 'out/custom.pptx');
});

test('-o / --output sets the output path, and only one positional is then allowed', opts, async () => {
  const short = await run(['in.html', '-o', 'a.pptx']);
  assert.equal(short.call.output, 'a.pptx');
  const long = await run(['--output', 'b.pptx', 'in.html']);
  assert.equal(long.call.output, 'b.pptx');
  assert.equal(long.call.input, 'in.html');

  const extra = await run(['in.html', 'second.pptx', '-o', 'c.pptx']);
  assert.equal(extra.code, 1);
  assert.match(extra.stderr, /unexpected extra arguments: second\.pptx/);
  assert.equal(extra.call, null, 'nothing is converted');
});

test('giving the output flag twice is an error', opts, async () => {
  const r = await run(['in.html', '-o', 'a.pptx', '--output', 'b.pptx']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /output option specified more than once/);
  assert.equal(r.call, null);
});

test('-v and -h after "--" are file names, not the version or help flags', opts, async () => {
  for (const name of ['-v', '-h']) {
    const r = await run(['-q', '--', name]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.call, `convert was not called for ${name}: ${r.stdout}`);
    assert.equal(r.call.input, name);
  }
});

test('"--" ends option parsing so file names may start with a dash', opts, async () => {
  const r = await run(['-q', '--', '-draft.html', '-final.pptx']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.call.input, '-draft.html');
  assert.equal(r.call.output, '-final.pptx');
});

test('missing input file name is an error', opts, async () => {
  const r = await run(['-q']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No input file specified/);
});

// ---------------------------------------------------------------------------
// Options passed to convert()
// ---------------------------------------------------------------------------

test('defaults: editable mode, fonts embedded, fallback on, not quiet', opts, async () => {
  const r = await run(['in.html']);
  assert.deepEqual(r.call.options, { quiet: false, autoEmbedFonts: true, mode: 'editable', fallback: true });
});

test('--no-fonts, --no-fallback and --quiet map to convert options', opts, async () => {
  const r = await run(['in.html', '--no-fonts', '--no-fallback', '--quiet']);
  assert.deepEqual(r.call.options, { quiet: true, autoEmbedFonts: false, mode: 'editable', fallback: false });
});

test('--screenshots selects screenshots mode; an explicit --mode wins over it', opts, async () => {
  const shorthand = await run(['in.html', '--screenshots']);
  assert.equal(shorthand.call.options.mode, 'screenshots');

  const explicit = await run(['in.html', '--screenshots', '--mode', 'editable']);
  assert.equal(explicit.call.options.mode, 'editable');

  const explicitFirst = await run(['in.html', '--mode', 'editable', '--screenshots']);
  assert.equal(explicitFirst.call.options.mode, 'editable');
});

test('--mode without a value is an error, even when a flag follows', opts, async () => {
  for (const args of [['in.html', '--mode'], ['in.html', '--mode', '--quiet']]) {
    const r = await run(args);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--mode needs a value/);
    assert.equal(r.call, null);
  }
});

// ---------------------------------------------------------------------------
// Result summary
// ---------------------------------------------------------------------------

test('summary says when the deck fell back to screenshots', opts, async () => {
  const fellBack = await run(['in.html'], { result: { slideCount: 3, mode: 'screenshots', fellBack: true } });
  assert.match(fellBack.stdout, /3 slides — screenshots \(editable failed, fell back; not editable\)/);

  const chosen = await run(['in.html', '--screenshots'], { result: { slideCount: 2, mode: 'screenshots', fellBack: false } });
  assert.match(chosen.stdout, /2 slides — screenshots \(not editable\)/);
  assert.doesNotMatch(chosen.stdout, /fell back/);

  const editable = await run(['in.html'], { result: { slideCount: 1, mode: 'editable' } });
  const doneLine = editable.stdout.split('\n').find((l) => l.includes('Done in'));
  assert.match(doneLine, /— 1 slide$/, 'singular, and no mode note for editable output');
});

test('a conversion error exits 1 with the message on stderr', opts, async () => {
  const r = await run(['in.html', '-q'], { result: { error: 'File not found: /x/in.html' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Error: File not found: \/x\/in\.html/);
});
