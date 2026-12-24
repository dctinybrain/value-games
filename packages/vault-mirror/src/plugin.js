/**
 * Vault mirror, the phone's side: sends each change to the vault to a
 * mirror, as a hashline patch where it can and the whole file where it
 * can't.
 */
import {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  TFile,
  requestUrl,
  arrayBufferToBase64,
} from 'obsidian';
import { diffOp, sha256Hex, textSha256 } from './patch.js';

const TEXT = new Set(['md', 'txt', 'canvas', 'json', 'css', 'js', 'csv']);
const DEBOUNCE_MS = 1500;
const RETRY_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
/**
 * A delete or rename that keeps getting a 5xx is dropped after this long,
 * and this many of them, so one 5xx after a long gap doesn't drop it.
 */
const GIVE_UP_MS = 24 * 60 * 60_000;
const GIVE_UP_FAILS = 3;

/** @param {TFile} f */
const isText = f => TEXT.has(f.extension);

/** The mirror refused the request (a 4xx): retrying won't change it. */
class Refused extends Error {}
/** The mirror answered but couldn't do it now (a 5xx): worth retrying. */
class NotNow extends Error {}
/**
 * No URL, or the mirror doesn't know its key (a 401 or 403): nothing to
 * retry until the URL in settings changes.
 */
class BadKey extends Error {
  /** @param {string} message @param {number} setting which URL setting it was sent with */
  constructor(message, setting) {
    super(message);
    this.setting = setting;
  }
}
/** @param {number} status */
const retryable = status => status >= 500 || [408, 429].includes(status);

/**
 * Sends each change to the mirror, one request at a time. While the mirror
 * is unreachable (the phone is offline, or tailscale is off), it keeps
 * deletes and renames in a backlog, and retries with backoff, sooner when
 * the app comes back to the foreground: the backlog first, then every file
 * whose hash the mirror lacks.
 */
export default class VaultMirror extends Plugin {
  /** what the mirror has, as last sent: text for text files, else a hash */
  sent = new Map();
  /** @type {Map<string, number>} */
  timers = new Map();
  /** one request at a time, in order; never left rejected */
  turn = Promise.resolve();
  /**
   * deletes and renames not yet acknowledged, kept with the settings so
   * they outlive the app
   *
   * @type {Record<string, unknown>[]}
   */
  backlog = [];
  /** paths a rename in the backlog will fill, so a resync leaves them be */
  get renamedTo() {
    return this.backlog.flatMap(r => (r.op === 'rename' ? [String(r.to)] : []));
  }
  /** saves of the settings and backlog, in order; never left rejected */
  saving = Promise.resolve();
  /** whether the last request failed to reach the mirror */
  down = false;
  /** whether something awaits a retry; cleared by a resync that ends clean */
  failing = false;
  /** whether the URL or its key is wrong; cleared when the URL changes */
  badKey = false;
  unloaded = false;
  /** how many times the URL was set; a request remembers it */
  urlSetting = 0;
  retryMs = RETRY_MS;
  /** the clock, for how long a backlog item has failed */
  now = () => Date.now();
  delay = RETRY_MS;
  /** @type {number | undefined} */
  retryTimer;
  /** @type {Promise<void> | undefined} the resync under way */
  syncing;
  /** whether another resync was asked for while one ran */
  syncAgain = false;

  async onload() {
    const { backlog, ...settings } = { url: '', ...(await this.loadData()) };
    this.settings = settings;
    if (Array.isArray(backlog)) this.backlog = backlog;
    this.addSettingTab(new MirrorSettings(this.app, this));
    this.addCommand({
      id: 'resync',
      name: 'Send every file the mirror lacks',
      callback: () => this.retryNow(),
    });
    this.registerDomEvent(window, 'online', () => this.retryNow());
    if (typeof document !== 'undefined')
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.failing)
          this.retryNow();
      });
    this.app.workspace.onLayoutReady(() => {
      const { vault } = this.app;
      /** @param {unknown} f */
      const changed = f => f instanceof TFile && this.soon(f);
      this.registerEvent(vault.on('modify', changed));
      this.registerEvent(vault.on('create', changed));
      this.registerEvent(
        vault.on('delete', f => {
          // a file, or a folder and all in it
          /** @param {string} p */
          const gone = p => p === f.path || p.startsWith(`${f.path}/`);
          for (const p of [...this.sent.keys()])
            if (gone(p)) this.sent.delete(p);
          for (const [p, t] of [...this.timers])
            if (gone(p)) {
              window.clearTimeout(t);
              this.timers.delete(p);
            }
          this.later({ op: 'delete', path: f.path });
        }),
      );
      this.registerEvent(
        vault.on('rename', (f, from) => {
          const was = this.sent.get(from);
          this.sent.delete(from);
          if (was !== undefined) this.sent.set(f.path, was);
          this.later({ op: 'rename', from, to: f.path });
          // an edit still pending goes under the new name, after the rename
          if (this.timers.has(from)) {
            window.clearTimeout(this.timers.get(from));
            this.timers.delete(from);
            if (f instanceof TFile) this.soon(f);
          }
        }),
      );
      this.resync();
    });
  }

  onunload() {
    this.unloaded = true;
    for (const t of this.timers.values()) window.clearTimeout(t);
    window.clearTimeout(this.retryTimer);
  }

  /**
   * Run `task` after those before it.
   *
   * @template T
   * @param {() => Promise<T>} task
   */
  run(task) {
    const p = this.turn.then(task);
    this.turn = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /** @param {TFile} f */
  soon(f) {
    window.clearTimeout(this.timers.get(f.path));
    this.timers.set(
      f.path,
      window.setTimeout(() => {
        this.timers.delete(f.path);
        this.run(() => this.send(f)).catch(e => this.trouble(e));
      }, DEBOUNCE_MS),
    );
  }

  /** Save the settings and backlog, after the saves before. */
  save() {
    this.saving = this.saving
      .then(() => this.saveData({ ...this.settings, backlog: this.backlog }))
      .catch(e => console.error('vault-mirror: saving', e));
    return this.saving;
  }

  /** @param {Record<string, unknown>} req a delete or rename */
  later(req) {
    this.backlog.push(req);
    this.save();
    if (!this.down) this.run(() => this.flush()).catch(e => this.trouble(e));
  }

  /** Send the backlog, in order; drop what the mirror refuses, keep the rest. */
  async flush() {
    while (this.backlog.length) {
      const item = this.backlog[0];
      // since: when it first got a 5xx; fails: how many; saved with it
      const { since, fails, ...req } = item;
      try {
        await this.post(req);
      } catch (e) {
        if (e instanceof NotNow) {
          const t = this.now();
          const n = (Number(fails) || 0) + 1;
          const first = typeof since === 'number' ? since : t;
          if (t - first <= GIVE_UP_MS || n < GIVE_UP_FAILS) {
            Object.assign(item, { since: first, fails: n });
            this.save();
            throw e;
          }
          new Notice(
            `vault-mirror: gave up on ${req.op} ${req.path ?? req.from} after a day of failures: ${e.message}`,
          );
        } else if (!(e instanceof Refused)) throw e;
        console.warn('vault-mirror: dropping', req, e);
      }
      this.backlog.shift();
      this.save();
    }
  }

  /**
   * A request failed: say so, once until a resync ends clean, and retry
   * unless the mirror refused it.
   *
   * @param {unknown} e
   */
  trouble(e) {
    console.error('vault-mirror', e);
    if (e instanceof Refused) {
      new Notice(`vault-mirror: ${e.message}`);
      return;
    }
    if (e instanceof BadKey) {
      // the URL was set again while it was on its way: the new one gets
      // its turn
      if (e.setting !== this.urlSetting) return;
      if (!this.badKey) new Notice(`vault-mirror: ${e.message}`);
      this.badKey = true;
      return;
    }
    if (!this.failing)
      new Notice(
        e instanceof NotNow
          ? `vault-mirror: ${e.message}; will retry.`
          : `vault-mirror: mirror unreachable; will retry. (${e})`,
      );
    this.failing = true;
    if (this.retryTimer !== undefined || this.unloaded) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      // mid-pass, this asks for one more pass after it: the pass may end
      // clean without retrying what failed outside it
      this.resync();
    }, this.delay);
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
  }

  /** A new mirror URL: save it, and try it. @param {string} url */
  async setUrl(url) {
    this.settings.url = url.trim();
    this.urlSetting += 1;
    this.badKey = false;
    await this.save();
    this.retryNow();
  }

  retryNow() {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.resync();
  }

  /** @param {Record<string, unknown>} req */
  async post(req) {
    const { url } = this.settings;
    const setting = this.urlSetting;
    const hash = url.indexOf('#');
    if (hash < 0)
      throw new BadKey(
        'no mirror URL with a #key in settings; set one',
        setting,
      );
    let res;
    try {
      res = await requestUrl({
        url: url.slice(0, hash),
        method: 'POST',
        contentType: 'application/json',
        headers: { authorization: `Bearer ${url.slice(hash + 1)}` },
        body: JSON.stringify(req),
        throw: false,
      });
    } catch (e) {
      this.down = true;
      throw e;
    }
    this.down = false;
    if (res.status === 200) {
      // the key works after all, as the mirror says
      if (setting === this.urlSetting) this.badKey = false;
      return res.json;
    }
    const what = `${res.status} on ${req.op} ${req.path ?? req.from ?? ''}: ${String(res.text).slice(0, 200)}`;
    if (res.status === 401 || res.status === 403)
      throw new BadKey(
        `the mirror doesn't know this key (${res.status}); check the #key in the mirror URL in settings`,
        setting,
      );
    throw retryable(res.status) ? new NotNow(what) : new Refused(what);
  }

  /**
   * Read `f` from the vault, or undefined if it's gone: a local failure,
   * not the mirror's.
   *
   * @template T
   * @param {TFile} f
   * @param {(f: TFile) => Promise<T>} read
   */
  async local(f, read) {
    try {
      return await read(f);
    } catch (e) {
      console.warn('vault-mirror: cannot read; skipping', f.path, e);
      return undefined;
    }
  }

  /**
   * Send `f` as a patch against what was last sent, or whole; whether
   * anything went.
   *
   * @param {TFile} f
   */
  async send(f) {
    const { vault } = this.app;
    if (!isText(f)) {
      const bytes = await this.local(f, g => vault.readBinary(g));
      if (bytes === undefined) return false;
      const hash = await sha256Hex(bytes);
      if (this.sent.get(f.path) === hash) return false;
      await this.post({
        op: 'put',
        path: f.path,
        base64: arrayBufferToBase64(bytes),
      });
      this.sent.set(f.path, hash);
      return true;
    }
    const text = await this.local(f, g => vault.read(g));
    if (text === undefined) return false;
    const before = this.sent.get(f.path);
    if (typeof before === 'string') {
      const op = diffOp(before, text);
      if (op === undefined) return false;
      if (op) {
        const patch = { expectedFileHash: await textSha256(before), ops: [op] };
        const result = await this.post({ op: 'edit', path: f.path, patch });
        if (result.success) {
          this.sent.set(f.path, text);
          return true;
        }
        console.warn(
          'vault-mirror: patch refused; sending whole',
          f.path,
          result.failure,
        );
      }
    }
    await this.post({ op: 'put', path: f.path, text });
    this.sent.set(f.path, text);
    return true;
  }

  /**
   * Send the backlog, then each file whose hash the mirror doesn't have.
   * A file the mirror refuses is skipped; one it couldn't take now is
   * retried later, after the rest. One at a time: asked again meanwhile,
   * it runs once more after, whether or not this one ended clean.
   */
  resync() {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    const loop = async () => {
      try {
        do {
          this.syncAgain = false;
          await this.syncOnce();
        } while (this.syncAgain && !this.unloaded);
      } finally {
        // at once, so a resync asked for from here on starts anew
        this.syncing = undefined;
      }
    };
    this.syncing = loop();
    return this.syncing;
  }

  /** One resync; whether it ended clean. */
  async syncOnce() {
    try {
      /** @type {unknown} */
      let again;
      try {
        await this.run(() => this.flush());
      } catch (e) {
        // one item the mirror can't take now holds up the rest of the
        // backlog, not the files
        if (!(e instanceof NotNow)) throw e;
        again = e;
      }
      /** @type {Record<string, string>} */
      const theirs = await this.run(() => this.post({ op: 'manifest' }));
      const { vault } = this.app;
      const todo = [];
      const files = vault.getFiles();
      // left by a delete or rename the mirror never took; reported, not removed
      const ours = new Set(files.map(f => f.path));
      const extra = Object.keys(theirs).filter(p => !ours.has(p));
      for (const f of files) {
        let text, hash;
        if (isText(f)) {
          text = await this.local(f, g => vault.read(g));
          if (text === undefined) continue;
          hash = await textSha256(text);
        } else {
          const bytes = await this.local(f, g => vault.readBinary(g));
          if (bytes === undefined) continue;
          hash = await sha256Hex(bytes);
        }
        if (theirs[f.path] === hash) this.sent.set(f.path, text ?? hash);
        else todo.push(f);
      }
      if (todo.length > 1)
        new Notice(`vault-mirror: sending ${todo.length} files…`);
      /** @type {string[]} */
      const refused = [];
      const held = this.renamedTo;
      let sent = 0;
      for (const f of todo) {
        // the mirror gets these by a rename still to go; a put now would
        // be clobbered by it
        if (held.some(p => f.path === p || f.path.startsWith(`${p}/`)))
          continue;
        this.sent.delete(f.path);
        try {
          if (await this.run(() => this.send(f))) sent += 1;
        } catch (e) {
          if (e instanceof Refused) {
            console.warn('vault-mirror: refused', f.path, e);
            refused.push(f.path);
          } else if (e instanceof NotNow) again ??= e;
          else throw e;
        }
      }
      if (again) throw again;
      this.failing = false;
      this.delay = this.retryMs;
      /** @param {string[]} paths */
      const some = paths =>
        paths.slice(0, 3).join(', ') + (paths.length > 3 ? ', …' : '');
      new Notice(
        (refused.length
          ? `vault-mirror: sent ${sent} file(s); the mirror refused ${refused.length}: ${some(refused)}`
          : `vault-mirror: in sync; sent ${sent} file(s)`) +
          (extra.length
            ? `; the mirror also has ${extra.length} file(s) the vault lacks: ${some(extra)}`
            : ''),
      );
      return true;
    } catch (e) {
      this.trouble(e);
      return false;
    }
  }
}

class MirrorSettings extends PluginSettingTab {
  /** @param {any} app @param {VaultMirror} plugin */
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName('Mirror URL')
      .setDesc('As the mirror printed it, with its #key.')
      .addText(t =>
        t
          .setValue(this.plugin.settings.url)
          .onChange(url => this.plugin.setUrl(url)),
      );
  }
}
