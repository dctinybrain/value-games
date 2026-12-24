/** @file The mirror's ops on a real temp dir, patches applied by endo's applyEditPatch. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

await import('@endo/init/debug.js');
const { applyEditPatch } = await import('#hashline');
const { makeTree, makeMirror, Refused } = await import('../src/mirror.js');
const { diffOp, textSha256 } = await import('../src/patch.js');

/** @param {Uint8Array} b */
const sha256Hex = b => createHash('sha256').update(b).digest('hex');

const setup = async () => {
  const parent = await fs.mkdtemp(join(tmpdir(), 'vault-mirror-'));
  const root = join(parent, 'vault');
  await fs.mkdir(root);
  const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);
  return { parent, root, mirror };
};

test('put, edit, rename, delete, and manifest', async () => {
  const { root, mirror } = await setup();
  const v1 = '# Note\n\nfirst\n';
  await mirror.handle({ op: 'put', path: 'dir/n.md', text: v1 });
  const v2 = '# Note\n\nfirst\nsecond\n';
  const patch = {
    expectedFileHash: await textSha256(v1),
    ops: [diffOp(v1, v2)],
  };
  const result = await mirror.handle({ op: 'edit', path: 'dir/n.md', patch });
  assert.equal(result.success, true);
  assert.equal(await fs.readFile(join(root, 'dir/n.md'), 'utf8'), v2);
  // the same patch again: the file moved on
  const again = await mirror.handle({ op: 'edit', path: 'dir/n.md', patch });
  assert.equal(again.failure.reason, 'file-rev-mismatch');
  await mirror.handle({ op: 'put', path: 'a.png', base64: 'AAEC' });
  await mirror.handle({ op: 'rename', from: 'dir/n.md', to: 'm.md' });
  assert.deepEqual(await mirror.handle({ op: 'manifest' }), {
    'a.png': sha256Hex(new Uint8Array([0, 1, 2])),
    'm.md': await textSha256(v2),
  });
  await mirror.handle({ op: 'delete', path: 'a.png' });
  assert.deepEqual(Object.keys(await mirror.handle({ op: 'manifest' })), [
    'm.md',
  ]);
  const gone = await mirror.handle({ op: 'edit', path: 'nope.md', patch });
  assert.equal(gone.failure.reason, 'path-not-found');
  await assert.rejects(
    mirror.handle({ op: 'rename', from: 'nope.md', to: 'x.md' }),
    Refused,
  );
  await fs.writeFile(join(root, 'bin.md'), new Uint8Array([0xff, 0xfe]));
  const binary = await mirror.handle({ op: 'edit', path: 'bin.md', patch });
  assert.equal(binary.failure.reason, 'not-utf-8');
});

test('paths stay in the vault, and out of .git', async () => {
  const { root, mirror } = await setup();
  await fs.mkdir(join(root, '.git'));
  await fs.writeFile(join(root, '.git', 'HEAD'), 'ref');
  const bad = ['../x', '/etc/passwd', '.git/HEAD', 'a/../../x', ''];
  const hidden = [
    'notes/HEAD',
    'HEAD',
    'notes/HEAD/',
    'n/HEAD/x.md',
    'n/head/x.md',
    'notes/head',
    'Head',
    'notes/.git/config',
    'a/.obsidian/x',
    '.env',
    'a/b/../.git/HEAD',
  ];
  for (const path of [...bad, ...hidden])
    await assert.rejects(
      mirror.handle({ op: 'put', path, text: 'x' }),
      Refused,
    );
  await fs.writeFile(join(root, 'a.md'), 'a');
  await assert.rejects(
    mirror.handle({ op: 'rename', from: 'a.md', to: 'n/.git/HEAD' }),
  );
  await assert.rejects(
    mirror.handle({ op: 'rename', from: 'a.md', to: 'notes/HEAD/' }),
    Refused,
  );
  await fs.rm(join(root, 'a.md'));
  assert.deepEqual(await fs.readdir(root), ['.git']);
  await assert.rejects(mirror.handle({ op: 'chmod' }), /no such op/);
  await assert.rejects(mirror.handle({ op: 'hasOwnProperty' }), /no such op/);
  assert.deepEqual(await mirror.handle({ op: 'manifest' }), {});
});

test('writes land strictly inside the vault, and leave nothing when they fail', async () => {
  const { parent, root, mirror } = await setup();
  for (const path of ['.', 'a/..', './'])
    await assert.rejects(mirror.handle({ op: 'put', path, text: 'x' }));
  assert.deepEqual(await fs.readdir(parent), ['vault']);
  await mirror.handle({ op: 'put', path: 'd/x.md', text: 'x' });
  // a directory is in the way: the rename fails, and the temp file goes
  await assert.rejects(mirror.handle({ op: 'put', path: 'd', text: 'y' }));
  assert.deepEqual(await fs.readdir(root), ['d']);
  assert.deepEqual(await fs.readdir(join(root, 'd')), ['x.md']);
  assert.deepEqual(await fs.readdir(parent), ['vault']);
});

test('deleting a folder takes all in it; emptied folders go', async () => {
  const { root, mirror } = await setup();
  await mirror.handle({ op: 'put', path: 'f/g/a.md', text: 'a' });
  await mirror.handle({ op: 'put', path: 'f/b.md', text: 'b' });
  await mirror.handle({ op: 'put', path: 'h/i/c.md', text: 'c' });
  await mirror.handle({ op: 'put', path: 'k/d.md', text: 'd' });
  await mirror.handle({ op: 'delete', path: 'f' });
  await mirror.handle({ op: 'delete', path: 'h/i/c.md' });
  await mirror.handle({ op: 'rename', from: 'k/d.md', to: 'd.md' });
  assert.deepEqual(await fs.readdir(root), ['d.md']);
});

test('writes do not follow links out of the vault', async () => {
  const { parent, root, mirror } = await setup();
  const out = join(parent, 'out');
  await fs.mkdir(out);
  await fs.writeFile(join(out, 'x.md'), 'outside\n');
  await fs.symlink(out, join(root, 'dir'));
  await fs.symlink(join(out, 'x.md'), join(root, 'ln.md'));
  await mirror.handle({ op: 'put', path: 'a.md', text: 'a' });
  for (const req of [
    { op: 'put', path: 'dir/y.md', text: 'y' },
    { op: 'put', path: 'dir/new/y.md', text: 'y' },
    { op: 'delete', path: 'dir/x.md' },
    { op: 'rename', from: 'a.md', to: 'dir/a.md' },
    { op: 'rename', from: 'dir/x.md', to: 'x.md' },
    { op: 'edit', path: 'ln.md', patch: { ops: [] } },
  ])
    await assert.rejects(mirror.handle(req), Refused);
  assert.deepEqual(await fs.readdir(out), ['x.md']);
  // a put replaces the link, not what it points to
  await mirror.handle({ op: 'put', path: 'ln.md', text: 'mine\n' });
  assert.equal(await fs.readFile(join(out, 'x.md'), 'utf8'), 'outside\n');
  assert.equal(await fs.readFile(join(root, 'ln.md'), 'utf8'), 'mine\n');
});
