#!/usr/bin/env node
/**
 * Serve a vault mirror: `server.js DIR [--host H] [--port P]`.
 *
 * Writes into DIR only. Prints a webkey URL, whose #fragment is the key;
 * the plugin sends the key in each request's Authorization header. The key is kept in
 * DIR/../.vault-mirror-key so it survives restarts.
 */
import '@endo/init/debug.js';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve, dirname, basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeTree, makeMirror, Refused } from './mirror.js';

const { applyEditPatch } = await import('#hashline');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8857' },
  },
});
if (positionals.length !== 1) {
  console.error('usage: server.js DIR [--host H] [--port P]');
  process.exit(2);
}
const root = resolve(positionals[0]);
await fs.mkdir(root, { recursive: true });

const keyFile = join(dirname(root), `.${basename(root)}.vault-mirror-key`);
const key = await fs.readFile(keyFile, 'utf8').catch(async e => {
  if (e.code !== 'ENOENT') throw e;
  const k = randomBytes(24).toString('base64url');
  await fs.writeFile(keyFile, k, { mode: 0o600 });
  return k;
});
const keyBytes = Buffer.from(key);
/** @param {unknown} k */
const keyOk = k =>
  typeof k === 'string' &&
  Buffer.byteLength(k) === keyBytes.length &&
  timingSafeEqual(Buffer.from(k), keyBytes);

/** @param {Uint8Array} bytes */
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);

/** @param {string} rel */
const here = rel => fileURLToPath(new URL(rel, import.meta.url));
/** What anyone who reaches the mirror may GET: the plugin, and how to install it. */
const files = new Map([
  [
    '/vault-mirror/main.js',
    ['../dist/vault-mirror/main.js', 'text/javascript'],
  ],
  [
    '/vault-mirror/manifest.json',
    ['../dist/vault-mirror/manifest.json', 'application/json'],
  ],
  ['/Makefile', ['../termux.mk', 'text/plain']],
]);
/**
 * The Makefile, told where this mirror is: its URL, as the phone reached
 * it, and where its key is, by ssh.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} body
 */
const preamble = (req, body) => {
  const host = req.headers.host ?? '';
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) throw Error('odd Host');
  const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `MIRROR = ${proto}://${host}\nSSH = ${userInfo().username}@${host.replace(/:.*/, '')}\nKEYFILE = ${keyFile}\n\n${body}`;
};
/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
const serveFile = async (req, res) => {
  const entry = files.get(req.url ?? '');
  if (!entry) return res.writeHead(404).end();
  try {
    const text = await fs.readFile(here(entry[0]), 'utf8');
    const body = req.url === '/Makefile' ? preamble(req, text) : text;
    res.writeHead(200, { 'content-type': entry[1] }).end(body);
  } catch (e) {
    console.error('GET', req.url, e);
    res.writeHead(500).end();
  }
};

const MAX_BODY = 64 * 1024 * 1024;
/** What the disk says that retrying won't change: a 409, not a 500. */
const STUCK = new Set([
  'EISDIR',
  'ENOTDIR',
  'ENOTEMPTY',
  'EEXIST',
  'ENAMETOOLONG',
  'EACCES',
  'EPERM',
  'EROFS',
]);
/** @param {unknown} e */
const codeOf = e =>
  e && typeof e === 'object' && 'code' in e ? String(e.code) : undefined;
const server = createServer(async (req, res) => {
  /** @param {number} status @param {unknown} body */
  const answer = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET') return serveFile(req, res);
  if (req.method !== 'POST') return answer(405, { error: 'GET or POST' });
  // before reading the body, so only a key holder can make us buffer it
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer ') || !keyOk(auth.slice('Bearer '.length))) {
    res.setHeader('connection', 'close');
    return answer(403, { error: 'wrong key' });
  }
  if (Number(req.headers['content-length']) > MAX_BODY)
    return answer(413, { error: 'too big' });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return answer(413, { error: 'too big' });
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return answer(400, { error: 'not JSON' });
  }
  try {
    const result = await mirror.handle(body);
    console.log(body.op, body.path ?? body.from ?? '', result?.success ?? '');
    return answer(200, result);
  } catch (e) {
    if (e instanceof Refused) return answer(400, { error: e.message });
    // the whole error, with its server paths, goes to the log only
    console.error(body.op, body.path ?? body.from ?? '', e);
    const code = codeOf(e);
    if (code && STUCK.has(code)) return answer(409, { error: code });
    return answer(500, { error: code ?? 'internal error' });
  }
});
server.listen(Number(values.port), values.host, () =>
  console.log(
    `mirroring into ${root} on ${values.host}:${values.port}; key in ${keyFile}`,
  ),
);
