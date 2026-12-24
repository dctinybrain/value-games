/**
 * The box side of the mirror: a tree of files, narrowed to one directory,
 * and the requests a phone's plugin sends to change it.
 */
import { join, normalize, isAbsolute, dirname, relative, sep } from 'node:path';

/**
 * @typedef {object} FsPowers
 * @property {typeof import('node:fs/promises').readFile} readFile
 * @property {typeof import('node:fs/promises').open} open
 * @property {typeof import('node:fs/promises').rename} rename
 * @property {typeof import('node:fs/promises').rm} rm
 * @property {typeof import('node:fs/promises').mkdir} mkdir
 * @property {typeof import('node:fs/promises').readdir} readdir
 * @property {typeof import('node:fs/promises').rmdir} rmdir
 * @property {typeof import('node:fs/promises').realpath} realpath
 */

/** @param {unknown} e */
const missing = e =>
  !!e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT';

/** A request the mirror won't do as asked: sending it again won't help. */
export class Refused extends Error {}

/**
 * Files under `root`, named by vault paths. A path that leaves `root`, or
 * has a segment starting with `.` (`.git`, `.obsidian`, `..`), is
 * refused: Obsidian never reports those, and a `.git` anywhere would give
 * git commands to whoever holds the key. So is a file or folder named `HEAD`,
 * in any case: as a file it would make its folder a bare repository.
 *
 * @param {string} root
 * @param {FsPowers} fs
 */
export const makeTree = (root, fs) => {
  /** @param {unknown} path */
  const at = path => {
    if (typeof path !== 'string' || !path || path.includes('\0'))
      throw new Refused('not a vault path');
    const rel = normalize(path);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
      throw new Refused(`${path}: not within the vault`);
    const segs = rel.split(sep);
    if (segs.some(seg => seg.startsWith('.')))
      throw new Refused(`${path}: a hidden name`);
    // a file HEAD, with config, objects/ and refs/ beside it, makes git
    // take its folder for a bare repository; refused as a folder name too,
    // and in any case, for disks that ignore it
    if (segs.some(seg => seg.toLowerCase() === 'head'))
      throw new Refused(`${path}: git's name`);
    return join(root, rel);
  };
  /** @type {Promise<string> | undefined} */
  let realRoot;
  /**
   * `full`, if what it names, through any symlinks already in the replica,
   * is under the root: its folder, or (`self`) itself.
   *
   * @param {string} full
   * @param {boolean} [self]
   */
  const inside = async (full, self = false) => {
    realRoot ??= fs.realpath(root);
    const top = await realRoot;
    // the nearest folder that exists; mkdir makes the rest within it
    for (let d = self ? full : dirname(full); ; d = dirname(d)) {
      let real;
      try {
        real = await fs.realpath(d);
      } catch (e) {
        if (missing(e) && d !== root && !(self && d === full)) continue;
        throw e;
      }
      if (real !== top && !real.startsWith(top + sep))
        throw new Refused(
          `${relative(root, full)}: through a link out of the vault`,
        );
      return full;
    }
  };
  let tmp = 0;
  /**
   * Write beside `full`, under a dot name the manifest skips, flush it to
   * disk, then rename; on failure, remove what was written.
   *
   * @param {string} full
   * @param {Uint8Array | string} data
   */
  const writeAtomic = async (full, data) => {
    await fs.mkdir(dirname(full), { recursive: true });
    tmp += 1;
    const t = join(dirname(full), `.vault-mirror-${process.pid}-${tmp}`);
    try {
      const h = await fs.open(t, 'wx');
      try {
        await h.writeFile(data);
        await h.sync();
      } finally {
        await h.close();
      }
      await fs.rename(t, full);
    } catch (e) {
      await fs.rm(t, { force: true });
      throw e;
    }
  };
  /** Remove `dir` and its parents up to `root`, while they're empty. @param {string} dir */
  const prune = async dir => {
    for (let d = dir; d !== root && d.startsWith(root + sep); d = dirname(d)) {
      try {
        await fs.rmdir(d);
      } catch {
        return;
      }
    }
  };
  /** @param {string} dir @returns {AsyncGenerator<string>} */
  async function* walk(dir) {
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory()) yield* walk(full);
      else if (ent.isFile()) yield relative(root, full).split(sep).join('/');
    }
  }
  return {
    /** @param {string} path */
    read: async path => fs.readFile(await inside(at(path), true)),
    /** @param {string} path @param {Uint8Array | string} data */
    write: async (path, data) => writeAtomic(await inside(at(path)), data),
    /** A file, or a folder and all in it. @param {string} path */
    remove: async path => {
      const full = await inside(at(path));
      await fs.rm(full, { force: true, recursive: true });
      await prune(dirname(full));
    },
    /** @param {string} from @param {string} to */
    move: async (from, to) => {
      const src = await inside(at(from));
      const dest = await inside(at(to));
      await fs.mkdir(dirname(dest), { recursive: true });
      await fs.rename(src, dest);
      await prune(dirname(src));
    },
    list: () => walk(root),
  };
};

/**
 * Answers to the plugin's requests, one at a time, so each edit applies to
 * the file the previous one left.
 *
 * @param {ReturnType<typeof makeTree>} tree
 * @param {(text: string, patch: unknown, sha256Hex: (b: Uint8Array) => string) => { result: any, newText?: string }} applyEditPatch
 * @param {(bytes: Uint8Array) => string} sha256Hex
 */
export const makeMirror = (tree, applyEditPatch, sha256Hex) => {
  const decoder = new TextDecoder('utf-8', { fatal: true });

  /** @type {Record<string, (req: any) => Promise<unknown>>} */
  const ops = {
    async manifest() {
      /** @type {Record<string, string>} */
      const hashes = {};
      for await (const path of tree.list())
        hashes[path] = sha256Hex(await tree.read(path));
      return hashes;
    },
    async edit({ path, patch }) {
      let text;
      let bytes;
      try {
        bytes = await tree.read(path);
      } catch (e) {
        if (!missing(e)) throw e;
        return { success: false, failure: { reason: 'path-not-found' } };
      }
      try {
        text = decoder.decode(bytes);
      } catch {
        return { success: false, failure: { reason: 'not-utf-8' } };
      }
      const { result, newText } = applyEditPatch(text, patch, sha256Hex, {
        reapply: true,
      });
      if (result.success && newText !== undefined)
        await tree.write(path, newText);
      return result;
    },
    async put({ path, text, base64 }) {
      const data =
        typeof text === 'string' ? text : Buffer.from(String(base64), 'base64');
      await tree.write(path, data);
      return {
        sha256: sha256Hex(typeof data === 'string' ? Buffer.from(data) : data),
      };
    },
    async delete({ path }) {
      await tree.remove(path);
      return {};
    },
    async rename({ from, to }) {
      try {
        await tree.move(from, to);
      } catch (e) {
        // the mirror never had it; a resync sends it under its new name
        if (missing(e)) throw new Refused(`${from}: not in the mirror`);
        throw e;
      }
      return {};
    },
  };

  let turn = Promise.resolve();
  return {
    /** @param {{ op: string }} req */
    handle(req) {
      const op = Object.hasOwn(ops, req.op) ? ops[req.op] : undefined;
      if (!op) return Promise.reject(new Refused(`no such op: ${req.op}`));
      const result = turn.then(() => op(req));
      turn = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
};
