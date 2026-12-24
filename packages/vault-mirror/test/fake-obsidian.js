/** @file Just enough of Obsidian's API for the plugin, over a vault in memory. */
export class TFile {
  /** @param {string} path */
  constructor(path) {
    this.path = path;
    this.extension = path.split('.').pop();
  }

  /** As Obsidian renames: the same TFile, at a new path. @param {string} to */
  moveTo(to) {
    this.path = to;
    this.extension = to.split('.').pop();
  }
}
export class Plugin {
  /** @param {any} app */
  constructor(app) {
    this.app = app;
  }
  loadData = async () => structuredClone(this.app.data);
  /** @param {unknown} data */
  saveData = async data => {
    this.app.data = structuredClone(data);
  };
  addSettingTab() {}
  addCommand() {}
  registerEvent() {}
  registerDomEvent() {}
}
export class PluginSettingTab {}
export class Setting {}
/** @type {string[]} */
export const notices = [];
export class Notice {
  /** @param {string} text */
  constructor(text) {
    notices.push(text);
  }
}
/** @type {{ handle: (req: any) => Promise<any> } | undefined} */
let server;
/** @param {typeof server} s */
export const answerWith = s => {
  server = s;
};
/** @type {any[]} */
export const requests = [];
let down = false;
/** As if the phone were offline, or tailscale off. @param {boolean} d */
export const setDown = d => {
  down = d;
};
/**
 * A status other than 200 for some requests, as the mirror would answer.
 *
 * @type {(req: any) => { status: number, text: string } | undefined}
 */
let reply = () => undefined;
/** @param {typeof reply} r */
export const replyWith = r => {
  reply = r;
};
/** @param {{ body: string, headers?: Record<string, string> }} req */
export const requestUrl = async ({ body, headers }) => {
  const req = JSON.parse(body);
  if (down) throw Error('net::ERR_CONNECTION_REFUSED');
  requests.push(req);
  // the key in makeApp's url, in the header, as the mirror checks it
  if (headers?.authorization !== 'Bearer k' || 'key' in req)
    return { status: 403, text: '{"error":"wrong key"}', json: undefined };
  const odd = reply(req);
  if (odd) return { ...odd, json: undefined };
  const json = await server?.handle(req);
  return { status: 200, json, text: JSON.stringify(json) };
};
/** @param {ArrayBuffer} b */
export const arrayBufferToBase64 = b => Buffer.from(b).toString('base64');

/** @param {Record<string, string | Uint8Array>} files */
export const makeApp = files => {
  /** @type {Record<string, Function[]>} */
  const handlers = {};
  /** @type {Map<string, { file: TFile, data: string | Uint8Array }>} */
  const contents = new Map(
    Object.entries(files).map(([p, data]) => [p, { file: new TFile(p), data }]),
  );
  /** @param {TFile} f */
  const get = f => {
    const c = contents.get(f.path);
    if (!c) throw Error(`ENOENT: ${f.path}`);
    return c.data;
  };
  const vault = {
    /** @param {string} name @param {Function} cb */
    on: (name, cb) => (handlers[name] ??= []).push(cb),
    getFiles: () => [...contents.values()].map(c => c.file),
    /** @param {TFile} f */
    read: async f => String(get(f)),
    /** @param {TFile} f */
    readBinary: async f => {
      const c = get(f);
      return typeof c === 'string'
        ? new TextEncoder().encode(c).buffer
        : c.buffer;
    },
  };
  /** @param {string} name @param {...any} args */
  const fire = (name, ...args) => handlers[name]?.forEach(h => h(...args));
  const app = {
    data: { url: 'http://mirror.example/#k' },
    vault,
    workspace: { onLayoutReady: (/** @type {Function} */ cb) => cb() },
  };
  return {
    app,
    /** The app stopped: its plugins no longer hear events. */
    forget: () => {
      for (const name of Object.keys(handlers)) delete handlers[name];
    },
    /** @param {string} path @param {string} text */
    modify: (path, text) => {
      const c = contents.get(path);
      const file = c?.file ?? new TFile(path);
      contents.set(path, { file, data: text });
      fire(c ? 'modify' : 'create', file);
    },
    /** @param {string} from @param {string} to */
    rename: (from, to) => {
      const c = /** @type {{ file: TFile, data: string }} */ (
        contents.get(from)
      );
      contents.delete(from);
      c.file.moveTo(to);
      contents.set(to, c);
      fire('rename', c.file, from);
    },
    /** @param {string} path */
    remove: path => {
      const c = contents.get(path);
      contents.delete(path);
      fire('delete', c?.file ?? new TFile(path));
    },
  };
};
