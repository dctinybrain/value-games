/** @file Passables to Cap'n Web expressions and back, checked against Cap'n Web's own serialize and deserialize. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deserialize, serialize } from 'capnweb';
import { Far, getTag, makeTagged, passStyleOf } from '@endo/pass-style';
import { passableAsJustin } from '@endo/marshal';
import { keyEQ, makeCopyMap, makeCopySet } from '@endo/patterns';
import {
  asCapnwebBuilder,
  decodeFromCapnweb,
  justinBuilder,
  makeEncodeToCapnweb,
  makePassableBuilder,
} from '../src/capnweb-passable.js';

/**
 * @import { Passable, CopyTagged } from '@endo/pass-style'
 * @import { CapnwebExpr } from '../src/capnweb-expr.js'
 */

const { isArray } = Array;
const encode = makeEncodeToCapnweb();
const P = asCapnwebBuilder(makePassableBuilder({}));
/** @param {CapnwebExpr} expr */
const decode = expr => decodeFromCapnweb(expr, P);
/** Over the wire, as text. @param {Passable} p */
const wire = p => JSON.stringify(encode(p));
/** The same passable, as Justin says. @param {Passable} a @param {Passable} b */
const assertSame = (a, b) =>
  assert.equal(passableAsJustin(a, false), passableAsJustin(b, false));

/** @type {[string, Passable][]} */
const DATA = [
  ['null', null],
  ['booleans', harden([true, false])],
  ['a string that looks like a tag', harden(['bigint', '1'])],
  ['numbers', harden([1, -2.5, NaN, Infinity, -Infinity])],
  ['undefined', undefined],
  ['bigints', harden([0n, -12345678901234567890n])],
  ['a record', harden({ a: 1, 'not ident': [2], nested: { b: 'c' } })],
  ['an empty list', harden([])],
];

for (const [label, passable] of DATA) {
  test(`${label}: Cap'n Web deserializes it as itself, and it decodes as itself`, () => {
    assert.deepEqual(deserialize(wire(passable)), passable);
    assert.ok(keyEQ(decode(JSON.parse(wire(passable))), passable));
  });
}

test('-0 goes as 0, as in smallcaps', () => {
  assert.equal(encode(-0), 0);
});

/** @type {[string, Passable][]} */
const BY_CONVENTION = [
  ['a copySet', makeCopySet(['a', 'b'])],
  ['a copyMap', makeCopyMap([['k', 1n]])],
  ['some other tagged', makeTagged('fancy', harden({ x: [1] }))],
  ['symbols', harden([Symbol.asyncIterator, Symbol.for('foo')])],
  [
    'names that need escaping',
    harden({ '#tag': 1, '!bang': 2, toString: 3, constructor: 4, toJSON: 5 }),
  ],
  ['a tagged Date whose payload is no number', makeTagged('Date', 'soon')],
];

for (const [label, passable] of BY_CONVENTION) {
  test(`${label}: Cap'n Web keeps it as plain data, and it decodes as itself`, () => {
    const theirs = deserialize(wire(passable));
    assert.equal(typeof theirs, 'object');
    assertSame(decode(JSON.parse(wire(passable))), passable);
  });
}

test('a tagged goes as #tag and payload, names escaped with !', () => {
  assert.deepEqual(encode(makeCopySet(['a'])), {
    '#tag': 'copySet',
    payload: [['a']],
  });
  assert.deepEqual(encode(Symbol.for('foo')), { '#symbol': 'foo' });
  assert.deepEqual(encode(harden({ '#x': 1, '!y': 2, toString: 3, z: 4 })), {
    '!#x': 1,
    '!!y': 2,
    '!toString': 3,
    z: 4,
  });
});

/**
 * Cap'n Web's own types, as its serialize writes them: each decodes as
 * a tagged, and encodes back as it came.
 *
 * @type {[string, unknown, string, (p: Passable) => void][]}
 */
const NATIVE = [
  ['a Date', new Date(86400000), 'Date', p => assert.equal(p, 86400000)],
  ['an invalid Date', new Date(NaN), 'Date', p => assert.ok(Number.isNaN(p))],
  [
    'a URL',
    new URL('https://example.com/a?b'),
    'URL',
    p => assert.equal(p, 'https://example.com/a?b'),
  ],
  [
    'Headers',
    new Headers({ accept: 'text/plain' }),
    'Headers',
    p => assert.deepEqual(p, [['accept', 'text/plain']]),
  ],
  [
    'a GET Request',
    new Request('https://example.com/', { redirect: 'manual' }),
    'Request',
    p =>
      assert.deepEqual(p, { url: 'https://example.com/', redirect: 'manual' }),
  ],
  [
    'a Response with no body',
    new Response(null, { status: 204, headers: { 'x-a': '1' } }),
    'Response',
    p =>
      assert.deepEqual(p, { body: null, status: 204, headers: [['x-a', '1']] }),
  ],
  [
    'an error with props of its own',
    Object.assign(new TypeError('bad'), { code: 'E_BAD' }),
    'Error',
    p =>
      assert.deepEqual(p, { name: 'TypeError', message: 'bad', code: 'E_BAD' }),
  ],
];

for (const [label, value, tag, checkPayload] of NATIVE) {
  test(`${label}: decodes as a tagged ${tag}, and encodes back as it came`, () => {
    const theirs = JSON.parse(serialize(value));
    if (theirs[0] === 'error') theirs[3] = null; // a stack isn't sent
    const back = /** @type {CopyTagged} */ (decode(theirs));
    assert.equal(passStyleOf(back), 'tagged');
    assert.equal(getTag(back), tag);
    checkPayload(back.payload);
    assert.deepEqual(encode(back), theirs);
  });
}

/**
 * Payloads for each tag with a form of Cap'n Web's own, edge cases
 * included: some of them come back the same from Cap'n Web, and some
 * don't.
 *
 * @type {[string, Passable[]][]}
 */
const NATIVE_PAYLOADS = [
  ['Date', [0, 86400000, NaN, -0, 1.5, 1e20, Infinity, -Infinity, 8.64e15]],
  ['URL', ['https://example.com/a?b', 'http://a/', 'HTTP://A', 'nope', '']],
  [
    'Headers',
    [
      [],
      [['accept', 'text/plain']],
      [['X-A', '1']],
      [
        ['b', '1'],
        ['a', '2'],
      ],
      [
        ['a', '1'],
        ['a', '2'],
      ],
      [['a', ' 1 ']],
      [[1n]],
      [['bad name', '1']],
      ['nope'],
      'nope',
    ],
  ],
  [
    'Request',
    [
      { url: 'https://example.com/' },
      { url: 'https://example.com/', redirect: 'manual' },
      { url: 'https://example.com/', method: 'POST' },
      { url: 'https://example.com/', method: 'post' },
      { url: 'https://example.com/', method: undefined },
      { url: 'https://example.com/', method: 'POST', body: 'x' },
      { url: 'https://example.com/', headers: [['x-a', '1']] },
      { url: 'https://example.com/', headers: [['X-A', '1']] },
      { url: 'relative' },
      { url: 'https://example.com/', toString: 'x' },
      { url: 1 },
    ],
  ],
  [
    'Response',
    [
      { body: null },
      { body: null, status: 204, headers: [['x-a', '1']] },
      { body: null, status: 999 },
      { body: null, status: 200 },
      { body: 'text' },
      { body: null, headers: [[1n, '1']] },
      { status: 204 },
    ],
  ],
  [
    'Blob',
    [
      { type: 'text/plain', content: 'x' },
      { type: 'text/plain', content: 'x', extra: 1 },
      { type: 'text/plain' },
    ],
  ],
  [
    'Error',
    [
      { name: 'TypeError', message: 'm', code: 'E' },
      { name: 'Foo', message: 'm', code: 'E' },
      { name: 'TypeError', message: 'm' },
      { name: 'Foo', message: 'm' },
      { name: 'TypeError', message: 'm', cause: 'why' },
      { name: 'Error', message: 'm', errors: [] },
      { name: 'AggregateError', message: 'm' },
      { name: 'AggregateError', message: 'm', code: 1 },
      { name: 'Error', message: 'm', toString: 'x' },
      { name: 'Error', message: 'm', stack: 's', code: 1 },
      { name: 'Error', message: 'm', name2: 1, cause: 'why' },
      { name: 'Error', message: 1, code: 1 },
    ],
  ],
];

for (const [tag, payloads] of NATIVE_PAYLOADS) {
  test(`a tagged ${tag}: native only if Cap'n Web keeps it; either way, back as itself`, () => {
    for (const payload of payloads) {
      const tagged = makeTagged(tag, harden(payload));
      const text = wire(tagged);
      const expr = JSON.parse(text);
      assertSame(decode(expr), tagged);
      if (isArray(expr)) {
        assert.equal(serialize(deserialize(text)), text, `kept: ${text}`);
      } else {
        assert.equal(expr['#tag'], tag, text);
      }
    }
  });
}

test('an error and a tagged Error never encode alike', () => {
  const tagged = makeTagged(
    'Error',
    harden({ name: 'TypeError', message: 'm', cause: harden(Error('why')) }),
  );
  assert.equal(passStyleOf(decode(encode(tagged))), 'tagged');

  const err = new TypeError('m');
  Object.defineProperty(err, 'errors', { value: harden([Error('e')]) });
  harden(err);
  assert.equal(passStyleOf(err), 'error');
  const back = /** @type {Error & { errors: Error[] }} */ (decode(encode(err)));
  assert.equal(passStyleOf(back), 'error');
  assert.ok(back instanceof TypeError);
  assert.equal(back.errors[0].message, 'e');
});

test("a cause that isn't an error is refused, not made a malformed error", () => {
  assert.throws(
    () => decode(['error', 'TypeError', 'm', null, { cause: 'why' }]),
    /Error expected/,
  );
  assert.throws(
    () => encode(harden(Error('m', { cause: 'why' }))),
    /Error expected/,
  );
});

test("a Far object is unsupported by Cap'n Web, but the encoder's to export", () => {
  const counter = Far('Counter', { incr: () => 1 });
  assert.throws(() => serialize(counter), /Cannot serialize value/);

  /** @type {Map<unknown, number>} */
  const exports = new Map();
  const encodeWithExports = makeEncodeToCapnweb({
    encodeRemotable: r => {
      if (!exports.has(r)) exports.set(r, exports.size + 1);
      return ['export', /** @type {number} */ (exports.get(r))];
    },
  });
  assert.deepEqual(encodeWithExports(harden({ counter, again: [counter] })), {
    counter: ['export', 1],
    again: [[['export', 1]]],
  });
  assert.throws(() => encode(counter), /no way to encode remotable/);
});

test('references, streams and pipelines decode as the session says', () => {
  const stub = Far('Stub', {});
  const stream = Far('Readable', {});
  const withSession = asCapnwebBuilder(
    makePassableBuilder({
      makeExport: id => (id === 7 ? stub : assert.fail(`export ${id}`)),
      makeReadable: id => (id === 3 ? stream : assert.fail(`readable ${id}`)),
    }),
  );
  const back = decodeFromCapnweb(
    { who: ['export', 7], blob: ['blob', 'text/plain', ['readable', 3]] },
    withSession,
  );
  const { who, blob } = /** @type {Record<string, CopyTagged>} */ (back);
  assert.equal(who, stub);
  assert.equal(getTag(blob), 'Blob');
  assert.deepEqual(blob.payload, { type: 'text/plain', content: stream });
  assert.throws(
    () => decode(['pipeline', 1, ['get'], [[]]]),
    /no session to make "pipeline" 1/,
  );
});

test(
  'bytes go as base64, unpadded; typed arrays as tagged',
  {
    todo: 'pass-style 1.8.2 wants an immutable ArrayBuffer to inherit from ArrayBuffer.prototype, and ses 2.2.0 shims one with a prototype of its own',
  },
  () => {
    const bytes = harden(
      /** @type {ArrayBuffer & { sliceToImmutable(): ArrayBuffer }} the shim's */ (
        new Uint8Array([1, 2, 3, 4]).buffer
      ).sliceToImmutable(),
    );
    assert.deepEqual(encode(bytes), ['bytes', 'AQIDBA']);
    const back = decode(['bytes', 'AQIDBA', 'Int16Array']);
    assert.equal(getTag(/** @type {CopyTagged} */ (back)), 'Int16Array');
    assert.deepEqual(encode(back), ['bytes', 'AQIDBA', 'Int16Array']);
  },
);

test('errors go by name and message, with cause; no stack', () => {
  const err = harden(
    new RangeError('too big', { cause: harden(new Error('why')) }),
  );
  const expr = encode(err);
  assert.deepEqual(expr, [
    'error',
    'RangeError',
    'too big',
    null,
    { cause: ['error', 'Error', 'why'] },
  ]);
  const theirs = deserialize(JSON.stringify(expr));
  assert.ok(theirs instanceof RangeError);
  assert.equal(/** @type {Error} */ (theirs.cause).message, 'why');

  const back = /** @type {Error} */ (decode(expr));
  assert.equal(passStyleOf(back), 'error');
  assert.ok(back instanceof RangeError);
  assert.equal(/** @type {Error} */ (back.cause).message, 'why');
});

test('malformed expressions are refused', () => {
  assert.throws(() => decode(['frob', 1]), /unknown special value/);
  assert.throws(() => decode({ '#tag': 1, payload: 2 }), /malformed #tag/);
  assert.throws(() => decode({ '#nope': 1 }), /malformed/);
  assert.throws(
    () => decode(['bytes', 'AQ', 'Nope']),
    /not as Cap'n Web writes it/,
  );
  assert.throws(() => decode({ '#symbol': '@@nope' }), /well known symbol/);
});

/** Encodings of a passable other than the encoder's. @type {[string, CapnwebExpr][]} */
const ALTERNATES = [
  ['a name escaped twice over', { a: 1, '!a': 2 }],
  ['a needless !', { '!a': 1 }],
  ["a name Cap'n Web would drop, unescaped", { toString: 1 }],
  ['a tagged Date as #tag', { '#tag': 'Date', payload: 5 }],
  ['a tagged URL as #tag', { '#tag': 'URL', payload: 'https://example.com/' }],
  [
    'a tagged Error as #tag',
    { '#tag': 'Error', payload: { name: 'TypeError', message: 'm', code: 1 } },
  ],
  ['nan, with more', ['nan', 0]],
  ['inf, with more', ['inf', null]],
  ['undefined, with more', ['undefined', 1]],
  ['bigint digits with a leading zero', ['bigint', '007']],
  ['bigint -0', ['bigint', '-0']],
  ['a fractional date', ['date', 1.5]],
  ['a URL not as URL writes it', ['url', 'HTTP://A']],
  ['headers not as Headers lists them', ['headers', [['X-A', '1']]]],
  ['headers with a reference-shaped pair', ['headers', [['export', 0]]]],
  ['padded base64', ['bytes', 'AQ==']],
  ['base64 with stray bits', ['bytes', 'AR']],
  ['an error with empty props', ['error', 'TypeError', 'm', null, {}]],
  ['an error with a null stack only', ['error', 'TypeError', 'm', null]],
  ["an error with a name Cap'n Web makes Error", ['error', 'Foo', 'm']],
  ['a blob with no stream', ['blob', 'text/plain', 'x']],
];

for (const [label, expr] of ALTERNATES) {
  test(`${label}: refused, so each passable has one encoding`, () => {
    assert.throws(() => decode(expr), /not as/);
  });
}

test("a stack is dropped, and a tagged with no form of Cap'n Web's own goes as #tag", () => {
  const err = /** @type {Error} */ (
    decode(['error', 'TypeError', 'm', 'at x'])
  );
  assert.ok(err instanceof TypeError);
  assert.doesNotMatch(String(err.stack), /at x/);
  for (const payload of [1.5, 'soon']) {
    assertSame(
      decode({ '#tag': 'Date', payload }),
      makeTagged('Date', payload),
    );
  }
});

test('the same decoding, built as Justin', () => {
  const J = asCapnwebBuilder(justinBuilder);
  const expr = JSON.parse(
    serialize({
      n: 1n,
      list: [undefined, NaN],
      'a b': new TypeError('no'),
      when: new Date(0),
    }),
  );
  assert.equal(
    decodeFromCapnweb(expr, J),
    '{n:1n,list:[undefined,NaN],"a b":TypeError("no"),when:makeTagged("Date",0)}',
  );
  assert.equal(
    decodeFromCapnweb(
      [
        [
          ['export', 1],
          ['promise', 2],
          ['import', 3],
          { '#symbol': '@@asyncIterator' },
        ],
      ],
      J,
    ),
    '[capnweb.export(1),capnweb.promise(2),capnweb.import(3),Symbol.asyncIterator]',
  );
});

test('Justin from untrusted names is still just data', () => {
  const J = asCapnwebBuilder(justinBuilder);
  assert.throws(
    () =>
      decodeFromCapnweb(
        { '#symbol': '@@iterator, globalThis.pwned = 1, Symbol.iterator' },
        J,
      ),
    /well known symbol/,
  );
  assert.equal(
    decodeFromCapnweb(encode(Symbol.for('@@x')), J),
    'Symbol.for("@@x")',
  );
  const proto = decodeFromCapnweb({ '!__proto__': 1, 'a b': 2 }, J);
  assert.equal(proto, '{["__proto__"]:1,"a b":2}');
  const made = (0, eval)(`(${proto})`);
  assert.equal(Object.getPrototypeOf(made), Object.prototype);
  assert.equal(made.__proto__, 1, 'its own __proto__');
  assert.ok(Object.hasOwn(made, '__proto__'));
});
