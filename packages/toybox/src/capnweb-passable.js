/**
 * @file Passables in Cap'n Web's serialization, and back, with nothing
 * lost either way.
 *
 * Cap'n Web sorts a value by its prototype. A `Far` object's prototype
 * holds its `Symbol.toStringTag`, so Cap'n Web's own `serialize` refuses
 * it as "unsupported". Its types are a closed set, with no way to add
 * one: its deserializer throws on any tag it doesn't know. So each side's
 * types without a counterpart are mapped by convention:
 *
 * | Passable | Cap'n Web |
 * | :--- | :--- |
 * | `null`, boolean, string, finite number | itself (`-0` as `0`) |
 * | `NaN`, `Infinity`, `-Infinity` | `["nan"]`, `["inf"]`, `["-inf"]` |
 * | `undefined` | `["undefined"]` |
 * | bigint | `["bigint", digits]` |
 * | copyArray | `[[...items]]` |
 * | copyRecord | an object, some names escaped (below) |
 * | byteArray | `["bytes", base64]` |
 * | error | `["error", name, message]`, with `cause` and `errors` as props |
 * | tagged `Date`, `URL`, `Headers` | `["date", ms]`, `["url", href]`, `["headers", pairs]` |
 * | tagged `Int16Array` etc., of a byteArray | `["bytes", base64, "Int16Array"]` |
 * | tagged `Request`, `Response` | `["request", url, init]`, `["response", body, init]` |
 * | tagged `Error`, for an error with other props | `["error", name, message, null, props]` |
 * | any other tagged | `{"#tag": tag, "payload": payload}` |
 * | symbol | `{"#symbol": name}`, its passable name |
 * | remotable, promise | `["export", id]`, `["promise", id]`, ...: the session's to choose |
 *
 * A record's name is escaped with `!` if it starts with `!` or `#`, or
 * if Cap'n Web's deserializer would drop it (`toString`, `toJSON`, and
 * the rest of `Object.prototype`'s). A stack is not sent, and a received
 * one is dropped, as marshal does.
 *
 * A tagged goes in Cap'n Web's own form only if it comes back as the same
 * tagged: if Cap'n Web, deserializing that form and serializing what it
 * got, writes it again, and it doesn't decode as some other passable (a
 * tagged `Error` named `TypeError` with only a `cause` would come back a
 * real TypeError). Else it goes as `{"#tag"}`: a tagged `Date` of 1.5, a
 * `URL` of `"nope"`, a `Blob` (Cap'n Web wants a stream for its content).
 * A `["blob", type, content]` from a Cap'n Web peer decodes as a tagged
 * `Blob` all the same.
 *
 * The decoder takes one encoding of each passable: the encoder's. It
 * refuses a `{"#tag"}` that has Cap'n Web's own form, a special value
 * other than as Cap'n Web writes it (`["date", 1.5]`, `["nan", 0]`,
 * `["bigint", "007"]`, an error named `Foo`, which Cap'n Web makes an
 * `Error`), and a needless or missing `!`. Two exceptions: a
 * stack, which it drops; and a special value with a reference in it, which
 * Cap'n Web can't write back without a session.
 *
 * Cap'n Web's far side has limits of its own: a bigint of at most 16384
 * digits, and nesting at most 256 deep.
 *
 * Decoding follows the builder pattern of "Safe Serialization Under
 * Mutual Suspicion": a recognizer walks the encoding and calls a
 * builder, which decides what to make. {@link asCapnwebBuilder} maps
 * Cap'n Web's kinds onto a {@link PassableBuilder}'s, as the table says;
 * {@link makePassableBuilder} makes passables, and {@link justinBuilder}
 * Justin source.
 *
 * @see https://github.com/cloudflare/capnweb/blob/main/protocol.md
 * @see http://www.erights.org/data/serial/jhu-paper/modeling.html
 */
import { deserialize, serialize } from 'capnweb';
import { encodeBase64 } from '@endo/base64';
import { Fail, q } from '@endo/errors';
import {
  getErrorConstructor,
  getTag,
  makeTagged,
  nameForPassableSymbol,
  passableSymbolForName,
  passStyleOf,
} from '@endo/pass-style';

/**
 * @import { CopyTagged, Passable, RemotableObject } from '@endo/pass-style';
 * @import { CapnwebBuilder, CapnwebExpr, JsonValue, PassableBuilder, SessionBuilder } from './capnweb-expr.js';
 */

const {
  defineProperty,
  entries,
  fromEntries,
  getOwnPropertyNames,
  hasOwn,
  is,
  prototype,
  values,
} = Object;
const { isArray } = Array;
const { stringify } = JSON;

/** Cap'n Web's names for byte containers other than a plain Uint8Array. */
const CONTAINERS = harden([
  'ArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'BigInt64Array',
  'BigUint64Array',
  'Float32Array',
  'Float64Array',
]);

/** In a request's or response's init, what Cap'n Web evaluates; the rest is JSON as is. */
const EVALUATED = harden(['body', 'signal']);

/** Special values that stand for a reference, which only a session makes. */
const REFERENCES = harden([
  'export',
  'promise',
  'import',
  'pipeline',
  'remap',
  'readable',
  'writable',
]);

/** Special values Cap'n Web writes in one way only, as the decoder takes them. */
const KEPT = harden([
  'undefined',
  'nan',
  'inf',
  '-inf',
  'bigint',
  'bytes',
  'date',
  'url',
  'headers',
  'request',
  'response',
  'blob',
  'error',
]);

/** Tags with a form of Cap'n Web's own, for some payloads. */
const NATIVE_TAGS = harden([
  'Date',
  'URL',
  'Headers',
  'Request',
  'Response',
  'Error',
  ...CONTAINERS,
]);

/** Names Cap'n Web's deserializer drops from an object. @param {string} name */
const dropped = name => name in prototype || name === 'toJSON';

/**
 * A record's name as it goes over Cap'n Web: with `!` in front if it
 * starts with `!` or `#`, or if Cap'n Web would drop it.
 *
 * @param {string} name
 */
export const escapeName = name =>
  /^[!#]/.test(name) || dropped(name) ? `!${name}` : name;

/**
 * Whether `e` has a reference in it, where Cap'n Web evaluates: not in
 * headers' pairs, a request's or response's init but for
 * {@link EVALUATED}, or a remap's instructions, which are JSON as is.
 *
 * @param {CapnwebExpr} e
 * @returns {boolean}
 */
const hasReference = e => {
  if (e === null || typeof e !== 'object') return false;
  if (!isArray(e)) return values(e).some(hasReference);
  const [tag, ...rest] = e;
  /** @param {CapnwebExpr} x */
  const inInit = x =>
    x !== null &&
    typeof x === 'object' &&
    !isArray(x) &&
    EVALUATED.some(n => hasOwn(x, n) && hasReference(x[n]));
  if (isArray(tag)) return tag.some(hasReference);
  if (typeof tag === 'string' && REFERENCES.includes(tag)) return true;
  switch (tag) {
    case 'request':
      return inInit(rest[1]);
    case 'response':
      return hasReference(rest[0]) || inInit(rest[1]);
    case 'blob':
      return hasReference(rest[1]);
    case 'error':
      return hasReference(rest[3] ?? null);
    default:
      return false;
  }
};

/**
 * Whether Cap'n Web, deserializing `e` and serializing what it got,
 * writes `e` again: whether `e` is a special value as Cap'n Web writes it,
 * and stays the same on the far side.
 *
 * @param {CapnwebExpr} e
 */
const keptByCapnweb = e => {
  const text = stringify(e);
  try {
    return serialize(deserialize(text)) === text;
  } catch {
    return false;
  }
};

/**
 * Whether an error of this name and these props is a passable error;
 * else it's a tagged `Error`. Pass-style allows `errors` on any error, and
 * an AggregateError always has them.
 *
 * @param {string} name
 * @param {string[]} props
 */
const isPassableError = (name, props) => {
  const Ctor = getErrorConstructor(name);
  return (
    Ctor !== undefined &&
    props.every(n => n === 'cause' || n === 'errors') &&
    (Ctor !== AggregateError || props.includes('errors'))
  );
};

/** base64, without the padding Cap'n Web leaves off. @param {ArrayBuffer} buffer */
const base64Of = buffer =>
  encodeBase64(new Uint8Array(buffer.slice(0))).replace(/=+$/, '');

/** `p`, if it's a record. @param {Passable} p */
const recordOf = p =>
  passStyleOf(p) === 'copyRecord'
    ? /** @type {Record<string, Passable>} */ (p)
    : undefined;

/**
 * Plain data as JSON, where Cap'n Web evaluates nothing.
 *
 * @param {Passable} p
 * @returns {JsonValue}
 */
const jsonOf = p => {
  const style = passStyleOf(p);
  switch (style) {
    case 'null':
    case 'boolean':
    case 'string':
      return /** @type {null | boolean | string} */ (p);
    case 'number':
      Number.isFinite(p) || Fail`not JSON: ${p}`;
      return /** @type {number} */ (p);
    case 'copyArray':
      return /** @type {Passable[]} */ (p).map(jsonOf);
    case 'copyRecord': {
      const record = /** @type {Record<string, Passable>} */ (p);
      return fromEntries(
        getOwnPropertyNames(record).map(n => [n, jsonOf(record[n])]),
      );
    }
    default:
      throw Fail`not JSON: a ${q(style)}`;
  }
};

/**
 * A tagged's payload in Cap'n Web's own form, by its tag, if its payload
 * has that form's shape; whether it comes back the same is
 * {@link nativeOf}'s to say.
 *
 * @param {string} tag
 * @param {Passable} payload
 * @param {(p: Passable) => CapnwebExpr} encode
 * @returns {CapnwebExpr | undefined}
 */
const nativeShapeOf = (tag, payload, encode) => {
  const rec = recordOf(payload);
  /** @param {string} skip */
  const init = skip =>
    fromEntries(
      getOwnPropertyNames(rec)
        .filter(n => n !== skip)
        .map(n => {
          const v = /** @type {Record<string, Passable>} */ (rec)[n];
          return [n, EVALUATED.includes(n) ? encode(v) : jsonOf(v)];
        }),
    );
  switch (tag) {
    case 'Date':
      if (typeof payload !== 'number') return undefined;
      if (Number.isNaN(payload)) return ['date', null];
      return Number.isFinite(payload) ? ['date', payload] : undefined;
    case 'URL':
      return typeof payload === 'string' ? ['url', payload] : undefined;
    case 'Headers':
      return passStyleOf(payload) === 'copyArray'
        ? ['headers', jsonOf(payload)]
        : undefined;
    case 'Request':
      return rec && typeof rec.url === 'string'
        ? ['request', rec.url, init('url')]
        : undefined;
    case 'Response':
      return rec && hasOwn(rec, 'body')
        ? ['response', encode(rec.body), init('body')]
        : undefined;
    case 'Error': {
      if (!rec || typeof rec.name !== 'string') return undefined;
      if (typeof rec.message !== 'string') return undefined;
      const names = getOwnPropertyNames(rec).filter(
        n => n !== 'name' && n !== 'message',
      );
      if (isPassableError(rec.name, names)) return undefined;
      const head = ['error', rec.name, rec.message];
      return names.length
        ? [...head, null, fromEntries(names.map(n => [n, encode(rec[n])]))]
        : head;
    }
    default:
      return CONTAINERS.includes(tag) && passStyleOf(payload) === 'byteArray'
        ? ['bytes', base64Of(/** @type {ArrayBuffer} */ (payload)), tag]
        : undefined;
  }
};

/**
 * A tagged in Cap'n Web's own form, if it has one that comes back as the
 * same tagged; else `undefined`, and it goes as `{"#tag"}`.
 *
 * @param {string} tag
 * @param {Passable} payload
 * @returns {CapnwebExpr | undefined}
 */
const nativeOf = (tag, payload) => {
  /** @type {CapnwebExpr | undefined} */
  let expr;
  try {
    // with no session: a payload with a reference in it has no native form
    // that comes back the same, so encodePlain refuses it
    expr = nativeShapeOf(tag, payload, encodePlain);
  } catch {
    return undefined;
  }
  return expr !== undefined && keptByCapnweb(expr) ? expr : undefined;
};

/**
 * @typedef {object} EncodeToCapnwebOptions
 * @property {(r: RemotableObject) => CapnwebExpr} [encodeRemotable] typically `["export", id]` for one of ours, `["import", id]` for one of the peer's, `["readable", id]` for a stream
 * @property {(p: Promise<unknown>) => CapnwebExpr} [encodePromise] typically `["promise", id]`
 */

/**
 * An encoder of passables to Cap'n Web expressions. Remotables and
 * promises are refused unless the options say how to encode them: an
 * export id is the session's to assign.
 *
 * @param {EncodeToCapnwebOptions} [options]
 */
export const makeEncodeToCapnweb = ({
  encodeRemotable = r => Fail`no way to encode remotable ${r}`,
  encodePromise = p => Fail`no way to encode promise ${p}`,
} = {}) => {
  /**
   * @param {Passable} passable
   * @returns {CapnwebExpr}
   */
  const encode = passable => {
    const style = passStyleOf(passable);
    switch (style) {
      case 'null':
      case 'boolean':
      case 'string':
        return /** @type {null | boolean | string} */ (passable);
      case 'undefined':
        return ['undefined'];
      case 'number': {
        const n = /** @type {number} */ (passable);
        if (Number.isNaN(n)) return ['nan'];
        if (n === Infinity) return ['inf'];
        if (n === -Infinity) return ['-inf'];
        return is(n, -0) ? 0 : n;
      }
      case 'bigint':
        return ['bigint', String(passable)];
      case 'copyArray':
        return [/** @type {Passable[]} */ (passable).map(encode)];
      case 'copyRecord': {
        const record = /** @type {Record<string, Passable>} */ (passable);
        return fromEntries(
          getOwnPropertyNames(record).map(n => [
            escapeName(n),
            encode(record[n]),
          ]),
        );
      }
      case 'byteArray':
        return ['bytes', base64Of(/** @type {ArrayBuffer} */ (passable))];
      case 'tagged': {
        const tagged = /** @type {CopyTagged} */ (passable);
        const tag = getTag(tagged);
        return (
          nativeOf(tag, tagged.payload) ?? {
            '#tag': tag,
            payload: encode(tagged.payload),
          }
        );
      }
      case 'symbol':
        return {
          '#symbol': /** @type {string} */ (
            nameForPassableSymbol(/** @type {symbol} */ (passable))
          ),
        };
      case 'error': {
        const err = /** @type {Error & { errors?: Passable[] }} */ (passable);
        // as the decoder checks: an error alone passes even with a
        // malformed cause or errors; in a copyArray it must be well formed
        passStyleOf(harden([err]));
        /** @type {Record<string, CapnwebExpr>} */
        const props = {};
        if (hasOwn(err, 'cause'))
          props.cause = encode(/** @type {Passable} */ (err.cause));
        if (hasOwn(err, 'errors')) props.errors = encode(err.errors);
        const head = ['error', err.name, err.message];
        return entries(props).length ? [...head, null, props] : head;
      }
      case 'remotable':
        return encodeRemotable(/** @type {RemotableObject} */ (passable));
      case 'promise':
        return encodePromise(/** @type {Promise<unknown>} */ (passable));
      default:
        throw Fail`unknown pass style ${q(style)}`;
    }
  };
  return harden(encode);
};

/** An encoder with no session: it refuses references. */
const encodePlain = makeEncodeToCapnweb();

/**
 * A special value with no stack: the decoder drops a stack, so it takes
 * one where Cap'n Web, which sends a stack only if asked to, writes none.
 *
 * @param {CapnwebExpr[]} e
 */
const withoutStack = e => {
  if (e[0] !== 'error' || typeof e[3] !== 'string') return e;
  return e.length > 4 ? [...e.slice(0, 3), null, ...e.slice(4)] : e.slice(0, 3);
};

/**
 * Whether the encoder would send the tagged of `tag` and this payload in
 * Cap'n Web's own form.
 *
 * @param {string} tag
 * @param {CapnwebExpr} payload
 */
const hasNativeForm = (tag, payload) => {
  /** @type {Passable} */
  let p;
  try {
    p = decodeFromCapnweb(payload, plainBuilder);
  } catch {
    // a reference, which no form of Cap'n Web's own brings back the same,
    // or malformed, which decoding it again says
    return false;
  }
  return nativeOf(tag, p) !== undefined;
};

/**
 * Decode `expr` by way of `P`: every kind of Cap'n Web expression has a
 * builder method.
 *
 * @template N
 * @param {CapnwebExpr} expr
 * @param {CapnwebBuilder<N>} P
 * @returns {N}
 */
export const decodeFromCapnweb = (expr, P) => {
  /**
   * JSON where Cap'n Web evaluates nothing, built as plain data.
   *
   * @param {JsonValue} j
   * @returns {N}
   */
  const plain = j => {
    if (j === null || typeof j !== 'object') return P.makePrimitive(j);
    if (isArray(j)) return P.makeList(j.map(plain));
    return P.makeRecord(getOwnPropertyNames(j).map(n => [n, plain(j[n])]));
  };

  /** @param {CapnwebExpr} e @returns {N} */
  const recur = e => {
    if (e === null || typeof e !== 'object') {
      if (typeof e === 'number' && !Number.isFinite(e))
        throw Fail`not JSON: ${e}`;
      return P.makePrimitive(e);
    }
    if (!isArray(e)) return record(e);
    const [tag, ...rest] = e;
    if (isArray(tag) && rest.length === 0) return P.makeList(tag.map(recur));
    /** @param {boolean} ok */
    const check = ok => ok || Fail`malformed ${q(tag)}: ${q(e)}`;
    if (typeof tag === 'string' && KEPT.includes(tag) && !hasReference(e))
      keptByCapnweb(withoutStack(e)) ||
        Fail`not as Cap'n Web writes it: ${q(e)}`;
    /** @param {CapnwebExpr} x @returns {string} */
    const str = x => (check(typeof x === 'string'), /** @type {string} */ (x));
    /** @param {CapnwebExpr} x @returns {number} */
    const id = x => (check(Number.isSafeInteger(x)), /** @type {number} */ (x));
    /** @param {CapnwebExpr} x @returns {(string | number)[]} */
    const path = x => {
      check(isArray(x) && x.every(p => typeof p !== 'object'));
      return /** @type {(string | number)[]} */ (x);
    };
    /** @param {CapnwebExpr} x @returns {[string, N][]} */
    const init = x => {
      check(x !== null && typeof x === 'object' && !isArray(x));
      const named = /** @type {Record<string, CapnwebExpr>} */ (x);
      return getOwnPropertyNames(named).map(n => [
        n,
        EVALUATED.includes(n)
          ? recur(named[n])
          : plain(/** @type {JsonValue} */ (named[n])),
      ]);
    };
    switch (tag) {
      case 'undefined':
        check(rest.length === 0);
        return P.makePrimitive(undefined);
      case 'nan':
        return P.makePrimitive(NaN);
      case 'inf':
        return P.makePrimitive(Infinity);
      case '-inf':
        return P.makePrimitive(-Infinity);
      case 'bigint': {
        const digits = str(rest[0]);
        check(/^-?\d+$/.test(digits));
        return P.makePrimitive(BigInt(digits));
      }
      case 'bytes': {
        const [b64, container] = rest;
        check(container === undefined || CONTAINERS.includes(str(container)));
        return P.makeBytes(
          str(b64),
          /** @type {string | undefined} */ (container),
        );
      }
      case 'date':
        check(rest[0] === null || typeof rest[0] === 'number');
        return P.makeDate(/** @type {number | null} */ (rest[0]));
      case 'url':
        return P.makeUrl(str(rest[0]));
      case 'headers':
        check(isArray(rest[0]));
        return P.makeHeaders(plain(/** @type {JsonValue} */ (rest[0])));
      case 'request':
        return P.makeRequest(str(rest[0]), init(rest[1]));
      case 'response':
        return P.makeResponse(recur(rest[0]), init(rest[1]));
      case 'blob':
        return P.makeBlob(str(rest[0]), recur(rest[1]));
      case 'error': {
        const [name, message, stack, props = {}] = rest;
        check(
          stack === undefined || stack === null || typeof stack === 'string',
        );
        check(props !== null && typeof props === 'object' && !isArray(props));
        const named = /** @type {Record<string, CapnwebExpr>} */ (props);
        return P.makeError(
          str(name),
          str(message),
          /** @type {string | undefined} */ (stack ?? undefined),
          getOwnPropertyNames(named).map(n => [n, recur(named[n])]),
        );
      }
      case 'export':
        return P.makeExport(id(rest[0]));
      case 'promise':
        return P.makePromise(id(rest[0]));
      case 'import':
      case 'pipeline': {
        const [i, p, args] = rest;
        const make = tag === 'import' ? P.makeImport : P.makePipeline;
        return make(
          id(i),
          p === undefined ? undefined : path(p),
          args === undefined ? undefined : recur(args),
        );
      }
      case 'remap': {
        const [i, p, captures, instructions] = rest;
        check(isArray(captures) && isArray(instructions));
        return P.makeRemap(
          id(i),
          path(p),
          /** @type {CapnwebExpr[]} */ (captures).map(recur),
          plain(/** @type {JsonValue} */ (instructions)),
        );
      }
      case 'readable':
        return P.makeReadable(id(rest[0]));
      case 'writable':
        return P.makeWritable(id(rest[0]));
      default:
        throw Fail`unknown special value: ${q(e)}`;
    }
  };

  /** @param {{ [name: string]: CapnwebExpr }} obj @returns {N} */
  const record = obj => {
    const names = getOwnPropertyNames(obj);
    if (names.some(n => n.startsWith('#'))) {
      if (names.length === 2 && hasOwn(obj, '#tag') && hasOwn(obj, 'payload')) {
        const tag = obj['#tag'];
        if (typeof tag !== 'string') throw Fail`malformed #tag: ${q(obj)}`;
        if (NATIVE_TAGS.includes(tag) && hasNativeForm(tag, obj.payload))
          throw Fail`not as #tag, but as Cap'n Web's own: ${q(obj)}`;
        return P.makeTagged(tag, recur(obj.payload));
      }
      const name = obj['#symbol'];
      if (names.length === 1 && typeof name === 'string')
        return P.makeSymbol(name);
      throw Fail`malformed: ${q(obj)}`;
    }
    return P.makeRecord(
      names.map(n => {
        const name = n.startsWith('!') ? n.slice(1) : n;
        escapeName(name) === n || Fail`not as the encoder escapes it: ${q(n)}`;
        return [name, recur(obj[n])];
      }),
    );
  };

  return recur(expr);
};

/**
 * Cap'n Web's kinds, built as passables are: its types without a
 * passable counterpart as tagged, as the table in this file's header
 * says.
 *
 * @template N
 * @param {PassableBuilder<N>} P
 * @returns {CapnwebBuilder<N>}
 */
export const asCapnwebBuilder = P => {
  /** @param {string} tag @param {[string, N][]} pairs */
  const taggedRecord = (tag, pairs) => P.makeTagged(tag, P.makeRecord(pairs));
  const str = P.makePrimitive;
  return harden({
    ...P,
    makeBytes: (base64, container) =>
      container === undefined
        ? P.makeByteArray(base64)
        : P.makeTagged(container, P.makeByteArray(base64)),
    makeDate: ms => P.makeTagged('Date', P.makePrimitive(ms ?? NaN)),
    makeUrl: href => P.makeTagged('URL', str(href)),
    makeHeaders: pairs => P.makeTagged('Headers', pairs),
    makeRequest: (url, init) =>
      taggedRecord('Request', [['url', str(url)], ...init]),
    makeResponse: (body, init) =>
      taggedRecord('Response', [['body', body], ...init]),
    makeBlob: (type, content) =>
      taggedRecord('Blob', [
        ['type', str(type)],
        ['content', content],
      ]),
    makeError: (name, message, _stack, props) =>
      isPassableError(
        name,
        props.map(([n]) => n),
      )
        ? P.makeError(name, message, props)
        : taggedRecord('Error', [
            ['name', str(name)],
            ['message', str(message)],
            ...props,
          ]),
  });
};

/**
 * A builder of passables. The session supplies the references.
 *
 * @param {Partial<SessionBuilder<Passable>>} session
 * @returns {PassableBuilder<Passable>}
 */
export const makePassableBuilder = session => {
  /** @param {string} what @returns {(id: number) => never} */
  const refuse = what => id => Fail`no session to make ${q(what)} ${q(id)}`;
  return harden({
    makeExport: refuse('export'),
    makePromise: refuse('promise'),
    makeImport: refuse('import'),
    makePipeline: refuse('pipeline'),
    makeRemap: refuse('remap'),
    makeReadable: refuse('readable'),
    makeWritable: refuse('writable'),
    ...session,
    makePrimitive: value => value,
    makeList: items => harden(items),
    makeRecord: pairs => harden(fromEntries(pairs)),
    makeTagged: (tag, payload) => makeTagged(tag, payload),
    makeSymbol: name =>
      passableSymbolForName(name) ?? Fail`not a passable symbol: ${q(name)}`,
    makeByteArray: base64 => {
      const bytes = /** @type {ImmutableSlicer} */ (
        Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer
      );
      return harden(bytes.sliceToImmutable());
    },
    makeError: (name, message, props) => {
      const Ctor =
        getErrorConstructor(name) ?? Fail`not a passable error: ${q(name)}`;
      const own = fromEntries(props);
      const options = hasOwn(own, 'cause') ? { cause: own.cause } : {};
      const errors = /** @type {Passable[] | undefined} */ (own.errors);
      const err =
        Ctor === AggregateError
          ? new AggregateError(errors ?? [], message, options)
          : new /** @type {ErrorConstructor} one of the standard ones */ (Ctor)(
              message,
              options,
            );
      if (Ctor !== AggregateError && hasOwn(own, 'errors'))
        defineProperty(err, 'errors', {
          value: errors,
          writable: true,
          configurable: true,
        });
      harden(err);
      // an error alone passes even with a malformed cause or errors; in a
      // copyArray it must be well formed
      passStyleOf(harden([err]));
      return err;
    },
  });
};

/** Passables, with no session: references are refused. */
const plainBuilder = asCapnwebBuilder(makePassableBuilder({}));

/** @typedef {ArrayBuffer & { sliceToImmutable(): ArrayBuffer }} ImmutableSlicer an ArrayBuffer, with the immutable-ArrayBuffer shim's method */

const IDENT = /^[a-zA-Z_$][\w$]*$/;

/**
 * A property name in Justin: `["__proto__"]`, since `__proto__:` and
 * `"__proto__":` would set the prototype.
 *
 * @param {string} name
 */
const justinName = name => {
  if (name === '__proto__') return '["__proto__"]';
  return IDENT.test(name) ? name : stringify(name);
};

/**
 * A builder of Justin source for passables, as `decodeToJustin` makes
 * for smallcaps. References come out as `capnweb.export(id)` and the
 * like.
 *
 * @type {PassableBuilder<string>}
 */
export const justinBuilder = harden({
  makePrimitive: value => {
    switch (typeof value) {
      case 'bigint':
        return `${value}n`;
      case 'undefined':
        return 'undefined';
      case 'number':
        return Number.isFinite(value) ? stringify(value) : String(value);
      default:
        return stringify(value);
    }
  },
  makeList: items => `[${items.join(',')}]`,
  makeRecord: pairs =>
    `{${pairs.map(([k, v]) => `${justinName(k)}:${v}`).join(',')}}`,
  makeTagged: (tag, payload) => `makeTagged(${stringify(tag)},${payload})`,
  makeSymbol: name => {
    const sym =
      passableSymbolForName(name) ?? Fail`not a passable symbol: ${q(name)}`;
    const key = Symbol.keyFor(sym);
    if (key !== undefined) return `Symbol.for(${stringify(key)})`;
    // well known, so passableSymbolForName checked that Symbol has it
    const wellKnown = name.slice(2);
    IDENT.test(wellKnown) || Fail`not a well known symbol: ${q(name)}`;
    return `Symbol.${wellKnown}`;
  },
  makeByteArray: base64 => `capnweb.bytes(${stringify(base64)})`,
  makeError: (name, message, props) => {
    getErrorConstructor(name) ?? Fail`not a passable error: ${q(name)}`;
    return props.length
      ? `${name}(${stringify(message)},{${props.map(([k, v]) => `${justinName(k)}:${v}`).join(',')}})`
      : `${name}(${stringify(message)})`;
  },
  makeExport: id => `capnweb.export(${id})`,
  makePromise: id => `capnweb.promise(${id})`,
  makeImport: (id, path, args) =>
    `capnweb.import(${[id, path && stringify(path), args].filter(x => x !== undefined).join(',')})`,
  makePipeline: (id, path, args) =>
    `capnweb.pipeline(${[id, path && stringify(path), args].filter(x => x !== undefined).join(',')})`,
  makeRemap: (id, path, captures, instructions) =>
    `capnweb.remap(${id},${stringify(path)},[${captures.join(',')}],${instructions})`,
  makeReadable: id => `capnweb.readable(${id})`,
  makeWritable: id => `capnweb.writable(${id})`,
});
