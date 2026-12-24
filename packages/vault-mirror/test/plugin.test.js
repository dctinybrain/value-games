/** @file The plugin, bundled as for Obsidian but over a fake Obsidian, against a mirror on a temp dir. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const fakeUrl = new URL('./fake-obsidian.js', import.meta.url).href;
const dir = await fs.mkdtemp(join(tmpdir(), 'vault-mirror-plugin-'));
const bundle = join(dir, 'main.mjs');
await build({
  entryPoints: ['src/plugin.js'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: bundle,
  logLevel: 'error',
  plugins: [
    {
      name: 'fake-obsidian',
      setup: b =>
        b.onResolve({ filter: /^obsidian$/ }, () => ({
          path: fakeUrl,
          external: true,
        })),
    },
  ],
});

await import('@endo/init/debug.js');
const { applyEditPatch } = await import('#hashline');
const { makeTree, makeMirror } = await import('../src/mirror.js');
const fake = await import(fakeUrl);
const { default: VaultMirror } = await import(pathToFileURL(bundle).href);
Object.assign(globalThis, { window: { setTimeout, clearTimeout } });

/** @param {Uint8Array} b */
const sha256Hex = b => createHash('sha256').update(b).digest('hex');

/** @param {() => Promise<boolean> | boolean} cond */
const until = async cond => {
  for (let i = 0; i < 100; i += 1) {
    if (await cond()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail('timed out');
};

test('the plugin mirrors a vault: whole at first, then edit by edit', async () => {
  const root = join(dir, 'vault');
  await fs.mkdir(root);
  const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);
  fake.answerWith(mirror);
  const vault = fake.makeApp({
    'a.md': '# A\n\none\n',
    'img.png': new Uint8Array([1, 2, 3]),
  });
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('a.md')) === '# A\n\none\n');
  assert.deepEqual([...(await fs.readFile(join(root, 'img.png')))], [1, 2, 3]);
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['manifest', 'put', 'put'],
  );

  fake.requests.length = 0;
  vault.modify('a.md', '# A\n\none\ntwo\n');
  await until(async () => (await there('a.md')) === '# A\n\none\ntwo\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit'],
  );
  assert.deepEqual(fake.requests[0].patch.ops, [
    {
      op: 'insert-after',
      anchor: fake.requests[0].patch.ops[0].anchor,
      payload: ['two'],
    },
  ]);

  // the mirror drifts; the next patch is refused, and the whole file goes
  await fs.writeFile(join(root, 'a.md'), 'drifted\n');
  fake.requests.length = 0;
  vault.modify('a.md', '# A\n\nONE\ntwo\n');
  await until(async () => (await there('a.md')) === '# A\n\nONE\ntwo\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit', 'put'],
  );

  fake.requests.length = 0;
  vault.rename('a.md', 'notes/b.md');
  vault.remove('img.png');
  await until(async () => (await there('notes/b.md')) !== undefined);
  await until(async () => (await fs.readdir(root)).sort().join() === 'notes');
  assert.deepEqual(
    fake.requests.map(r => [r.op, r.path ?? r.from]),
    [
      ['rename', 'a.md'],
      ['delete', 'img.png'],
    ],
  );
  assert.deepEqual(fake.notices.slice(-1), [
    'vault-mirror: in sync; sent 2 file(s)',
  ]);
});

test('while the mirror is unreachable, the plugin keeps changes and sends them when it is back', async () => {
  const root = join(dir, 'vault2');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'one\n', 'b.md': 'bee\n' });
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 100;
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('b.md')) === 'bee\n');

  fake.setDown(true);
  vault.modify('a.md', 'one\ntwo\n');
  vault.rename('b.md', 'c.md');
  vault.modify('d.md', 'new\n');
  await until(() => plugin.down);
  assert.match(fake.notices.at(-1), /unreachable; will retry/);
  // a few retries fail quietly, backing off
  await new Promise(r => setTimeout(r, 400));
  assert.equal(fake.notices.filter(n => /unreachable/.test(n)).length, 1);

  fake.setDown(false);
  await until(async () => (await there('d.md')) === 'new\n');
  await until(async () => (await there('a.md')) === 'one\ntwo\n');
  assert.equal(await there('b.md'), undefined);
  assert.equal(await there('c.md'), 'bee\n');
  await until(() => !plugin.down);

  // and patches flow again
  fake.requests.length = 0;
  vault.modify('a.md', 'one\ntwo\nthree\n');
  await until(async () => (await there('a.md')) === 'one\ntwo\nthree\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit'],
  );
  plugin.onunload();
});

test('deletes and renames made offline outlive the app', async () => {
  const root = join(dir, 'vault3');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n', 'b.md': 'bee\n' });
  const first = new VaultMirror(vault.app);
  await first.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('b.md')) === 'bee\n');

  fake.setDown(true);
  vault.remove('a.md');
  vault.rename('b.md', 'c.md');
  await until(() => first.down);
  await first.saving;
  // Android kills the app
  first.onunload();
  vault.forget();

  fake.setDown(false);
  const second = new VaultMirror(vault.app);
  await second.onload();
  await until(async () => (await there('c.md')) === 'bee\n');
  await until(async () => (await fs.readdir(root)).join() === 'c.md');
  await until(() => !second.backlog.length);
  await second.saving;
  assert.deepEqual(vault.app.data.backlog, []);
  second.onunload();
});

test('a file the mirror refuses holds up nothing else', async () => {
  const root = join(dir, 'vault4');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  fake.replyWith(req =>
    req.op === 'put' && req.path === 'big.md'
      ? { status: 413, text: '{"error":"too big"}' }
      : undefined,
  );
  const vault = fake.makeApp({
    'a.md': 'a\n',
    'big.md': 'big\n',
    'c.md': 'c\n',
  });
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(
    () =>
      fake.notices.at(-1) ===
      'vault-mirror: sent 2 file(s); the mirror refused 1: big.md',
  );
  assert.equal(await there('c.md'), 'c\n');
  assert.equal(plugin.down, false);
  assert.equal(plugin.failing, false);
  // and a delete goes at once
  vault.remove('a.md');
  await until(async () => (await there('a.md')) === undefined);
  fake.replyWith(() => undefined);
  plugin.onunload();
});

test('a rename the mirror could not do now (5xx) is retried, not dropped', async () => {
  const root = join(dir, 'vault5');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n' });
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 100;
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('a.md')) === 'a\n');

  let fails = 2;
  fake.replyWith(req =>
    req.op === 'rename' && fails-- > 0
      ? { status: 500, text: '{"error":"ENOSPC"}' }
      : undefined,
  );
  vault.rename('a.md', 'b.md');
  await until(async () => (await there('b.md')) === 'a\n');
  assert.equal(await there('a.md'), undefined);
  assert.equal(
    fake.notices.filter(n => /500 on rename a.md.*will retry/.test(n)).length,
    1,
  );
  await until(() => !plugin.failing && !plugin.backlog.length);
  fake.replyWith(() => undefined);
  plugin.onunload();
});

test('an edit pending when its file goes is dropped or follows it, quietly', async () => {
  const root = join(dir, 'vault6');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n', 'b.md': 'b\n' });
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('b.md')) === 'b\n');
  const before = fake.notices.length;

  vault.modify('a.md', 'a\nedited\n');
  vault.remove('a.md');
  vault.modify('b.md', 'b\nedited\n');
  vault.rename('b.md', 'c.md');
  await until(async () => (await there('c.md')) === 'b\nedited\n');
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual((await fs.readdir(root)).sort(), ['c.md']);
  assert.deepEqual(fake.notices.slice(before), []);
  assert.equal(plugin.failing, false);
  plugin.onunload();
});

test('resyncs asked for at once run one at a time', async () => {
  const root = join(dir, 'vault7');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n' });
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  await plugin.resync();
  fake.requests.length = 0;
  await Promise.all([plugin.resync(), plugin.resync(), plugin.resync()]);
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['manifest', 'manifest'],
  );
  plugin.onunload();
});

test('a wrong key says so once, and waits for a new URL', async () => {
  const root = join(dir, 'vault8');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n' });
  vault.app.data.url = 'http://mirror.example/#wrong';
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 50;
  const before = fake.notices.length;
  fake.requests.length = 0;
  await plugin.onload();
  vault.remove('a.md');
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(fake.notices.slice(before), [
    "vault-mirror: the mirror doesn't know this key (403); check the #key in the mirror URL in settings",
  ]);
  assert.equal(fake.requests.length, 2);
  assert.equal(plugin.backlog.length, 1);

  vault.modify('b.md', 'b\n');
  await plugin.setUrl(' http://mirror.example/#k ');
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('b.md')) === 'b\n');
  await until(() => !plugin.backlog.length);
  assert.equal(vault.app.data.url, 'http://mirror.example/#k');
  // a key the mirror took again, as when it was restored on the mirror
  plugin.badKey = true;
  vault.modify('b.md', 'b\nbee\n');
  await until(() => !plugin.badKey);
  plugin.onunload();
});

test('a delete the mirror always fails holds up nothing for long, across restarts', async () => {
  const root = join(dir, 'vault9');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n', 'b.md': 'b\n', 'd.md': 'd\n' });
  const first = new VaultMirror(vault.app);
  first.retryMs = first.delay = 50;
  await first.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('d.md')) === 'd\n');

  fake.requests.length = 0;
  fake.replyWith(req =>
    req.op === 'delete' ? { status: 500, text: '{"error":"EIO"}' } : undefined,
  );
  vault.remove('a.md');
  vault.rename('b.md', 'c.md');
  await fs.rm(join(root, 'd.md'));
  // the resync gets past the stuck delete to the files
  first.retryNow();
  await until(async () => (await there('d.md')) === 'd\n');
  await until(() => typeof vault.app.data.backlog?.[0]?.since === 'number');
  const { since } = vault.app.data.backlog[0];
  const failed = () => fake.requests.filter(r => r.op === 'delete').length;
  const n = failed();
  await until(() => failed() > n);
  assert.equal(vault.app.data.backlog[0].since, since, 'kept from the first');
  assert.equal(await there('c.md'), undefined, 'the rename waits its turn');
  first.onunload();
  vault.forget();

  // a day later
  const second = new VaultMirror(vault.app);
  second.retryMs = second.delay = 50;
  second.now = () => since + 24 * 60 * 60_000 + 1;
  await second.onload();
  await until(() => !second.backlog.length);
  await until(async () => (await there('c.md')) === 'b\n');
  assert.equal(await there('b.md'), undefined);
  assert.equal(await there('a.md'), 'a\n');
  assert.ok(
    fake.notices.some(n => /gave up on delete a.md after a day/.test(n)),
  );
  // the mirror keeps a.md, and says so
  await until(() =>
    /in sync; .*the mirror also has 1 file\(s\) the vault lacks: a\.md$/.test(
      String(fake.notices.at(-1)),
    ),
  );
  fake.replyWith(() => undefined);
  second.onunload();
});

test('a short burst of 5xx (the mirror restarting) drops nothing', async () => {
  const root = join(dir, 'vault10');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'k.md': 'k\n', 'n0.md': '0\n', 'n1.md': '1\n' });
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 20;
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('n1.md')) === '1\n');

  const before = fake.notices.length;
  fake.requests.length = 0;
  fake.replyWith(() => ({ status: 502, text: 'Bad Gateway' }));
  vault.rename('k.md', 'kept.md');
  vault.remove('n0.md');
  vault.remove('n1.md');
  await until(() => fake.requests.length > 10);
  fake.replyWith(() => undefined);
  plugin.retryNow();
  await until(async () => (await fs.readdir(root)).join() === 'kept.md');
  assert.ok(!fake.notices.slice(before).some(n => /gave up/.test(n)));
  plugin.onunload();
});

test('a URL changed while a request was on its way: the old answer blames nothing', async () => {
  const root = join(dir, 'vault11');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n' });
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 50;
  const before = fake.notices.length;
  let first = true;
  // the new URL is pasted while the request made with the old one is out
  fake.replyWith(req => {
    if (req.op !== 'manifest' || !first) return undefined;
    first = false;
    plugin.setUrl('http://mirror.example/#k');
    return { status: 403, text: '{"error":"wrong key"}' };
  });
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('a.md')) === 'a\n');
  assert.equal(plugin.badKey, false);
  assert.ok(!fake.notices.slice(before).some(n => /know this key/.test(n)));
  fake.replyWith(() => undefined);
  plugin.onunload();
});

test('"sent N" counts only files that went', async () => {
  const root = join(dir, 'vault12');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'a\n', 'x.md': 'x\n' });
  // x.md reads for the hash, then is gone when its turn to send comes
  const { read } = vault.app.vault;
  let reads = 0;
  vault.app.vault.read = async (/** @type {any} */ f) => {
    if (f.path === 'x.md' && (reads += 1) > 1) throw Error('ENOENT');
    return read(f);
  };
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  await until(
    () => fake.notices.at(-1) === 'vault-mirror: in sync; sent 1 file(s)',
  );
  plugin.onunload();
});

test('an edit that got a 5xx during a resync that ended clean is still retried', async () => {
  const root = join(dir, 'vault13');
  await fs.mkdir(root);
  const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);
  // puts of the f files are slow, so the resync outlasts the edit's debounce
  fake.answerWith({
    handle: async req => {
      if (req.op === 'put' && req.path.startsWith('f'))
        await new Promise(r => setTimeout(r, 60));
      return mirror.handle(req);
    },
  });
  /** @type {Record<string, string>} */
  const files = { 'a.md': 'a\n' };
  for (let i = 0; i < 40; i += 1) files[`f${i}.md`] = `${i}\n`;
  const vault = fake.makeApp(files);
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 50;
  await plugin.onload();
  await plugin.syncing;
  for (let i = 0; i < 40; i += 1) await fs.rm(join(root, `f${i}.md`));
  let once = true;
  fake.replyWith(req => {
    if (req.path !== 'a.md' || !once) return undefined;
    once = false;
    return { status: 500, text: '{"error":"EIO"}' };
  });
  plugin.retryNow();
  await new Promise(r => setTimeout(r, 200));
  // its send goes mid-pass, and gets the one 500
  vault.modify('a.md', 'a\nedited\n');
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('a.md')) === 'a\nedited\n');
  assert.equal(once, false);
  fake.replyWith(() => undefined);
  plugin.onunload();
});

test('one 5xx after a long gap does not drop a backlog item', async () => {
  const root = join(dir, 'vault14');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({});
  // one 5xx two days ago, then Obsidian was closed
  const since = Date.now() - 2 * 24 * 60 * 60_000;
  vault.app.data.backlog = [{ op: 'delete', path: 'a.md', since, fails: 1 }];
  fake.requests.length = 0;
  const before = fake.notices.length;
  fake.replyWith(req =>
    req.op === 'delete' ? { status: 500, text: '{"error":"EIO"}' } : undefined,
  );
  const plugin = new VaultMirror(vault.app);
  // retries slow enough to look between them
  plugin.retryMs = plugin.delay = 400;
  await plugin.onload();
  const deletes = () => fake.requests.filter(r => r.op === 'delete').length;
  await until(() => deletes() >= 1);
  await plugin.saving;
  assert.equal(plugin.backlog.length, 1, 'kept after its 2nd 5xx');
  assert.deepEqual(vault.app.data.backlog, [
    { op: 'delete', path: 'a.md', since, fails: 2 },
  ]);
  await until(() => !plugin.backlog.length);
  assert.equal(deletes(), 2, 'dropped at its 3rd');
  assert.ok(
    fake.notices.slice(before).some(n => /gave up on delete a.md/.test(n)),
  );
  fake.replyWith(() => undefined);
  plugin.onunload();
});
