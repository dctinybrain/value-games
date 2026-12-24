/** @file Kernel objects as Cap'n Web stubs, over a MessageChannel, with a stand-in for the kernel's send. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { RpcTarget, newMessagePortRpcSession } from 'capnweb';
import { makeMarshal } from '@endo/marshal';
import { Far, getTag, makeTagged, passStyleOf } from '@endo/pass-style';
import { makeCopySet } from '@endo/patterns';
import { REVEAL, makeCapnwebStubs } from '../src/capnweb-stubs.js';

/**
 * @import { CopyTagged, Passable } from '@endo/pass-style';
 * @import { CapData, Vref } from '../src/vat/types.js';
 */

/**
 * A kernel as a session sees it: objects by vref, and a send that takes
 * and answers CapData in those vrefs.
 *
 * @param {Record<Vref, Record<string, (...args: any[]) => Passable>>} objects
 */
const makeFakeKernel = objects => {
  /** @type {Map<object, Vref>} */
  const vrefOf = new Map();
  /** @type {Map<Vref, object>} */
  const byVref = new Map();
  for (const [name, methods] of Object.entries(objects)) {
    const vref = /** @type {Vref} the keys of `objects` */ (name);
    const obj = Far(vref, methods);
    vrefOf.set(obj, vref);
    byVref.set(vref, obj);
  }
  const { toCapData, fromCapData } = makeMarshal(
    v => /** @type {Vref} */ (vrefOf.get(v)),
    vref => byVref.get(/** @type {Vref} */ (vref)),
    { serializeBodyFormat: 'smallcaps', errorTagging: 'off' },
  );
  /** @type {(vref: Vref, method: string, capdata: CapData) => Promise<CapData>} */
  const send = async (vref, method, capdata) => {
    const target = /** @type {any} */ (byVref.get(vref));
    const args = /** @type {Passable[]} */ (fromCapData(capdata));
    if (typeof target[method] !== 'function')
      throw Error(`no method ${method}`);
    return toCapData(harden(await target[method](...args)));
  };
  return { send, byVref };
};

/** Nonces a test can guess: n1, n2, .... */
const counter = () => {
  let n = 0;
  return () => `n${(n += 1)}`;
};

/**
 * A plain Cap'n Web client of a session whose main object answers
 * `stub(vref)`, closed when the test is done.
 *
 * @param {import('node:test').TestContext} t
 * @param {ReturnType<typeof makeCapnwebStubs>} stubs
 */
const connect = (t, stubs) => {
  class Main extends RpcTarget {
    /** @param {Vref} vref */
    stub(vref) {
      return stubs.stubFor(vref);
    }
  }
  const { port1, port2 } = new MessageChannel();
  t.after(() => (port1.close(), port2.close()));
  newMessagePortRpcSession(
    /** @type {any} node's MessagePort */ (port1),
    new Main(),
  );
  return /** @type {any} the client knows the server's methods only at run time */ (
    newMessagePortRpcSession(/** @type {any} node's MessagePort */ (port2))
  );
};

test("a plain Cap'n Web client calls a kernel object, with passables both ways", async t => {
  /** @type {Passable[]} */
  const seen = [];
  const kernel = makeFakeKernel({
    'o-1': {
      echo: (...args) => {
        seen.push(harden(args));
        return harden(args);
      },
      when: () => makeTagged('Date', 86400000),
      set: () => makeCopySet(['a', 'b']),
    },
  });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const obj = client.stub('o-1');

  const when = new Date(0);
  const answer = await obj.echo(1n, when, { a: [1, 'x'], '!toString': 'kept' });
  assert.equal(answer[0], 1n);
  assert.ok(answer[1] instanceof Date);
  assert.equal(answer[1].getTime(), 0);
  assert.deepEqual(answer[2], { a: [1, 'x'], '!toString': 'kept' });

  const [args] = seen;
  const [, date, record] =
    /** @type {[bigint, CopyTagged, Record<string, Passable>]} */ (args);
  assert.equal(getTag(date), 'Date');
  assert.equal(date.payload, 0);
  assert.equal(
    record.toString,
    'kept',
    'the vat saw the name the client meant',
  );

  assert.equal((await obj.when()).getTime(), 86400000);
  assert.deepEqual(await obj.set(), { '#tag': 'copySet', payload: ['b', 'a'] });
});

test("a kernel object comes back as itself, and the client's own is refused", async t => {
  /** @type {Passable[]} */
  const seen = [];
  const kernel = makeFakeKernel({
    'o-1': { take: x => (seen.push(x), 'ok') },
    'o-2': { name: () => 'two' },
  });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const one = client.stub('o-1');
  const two = client.stub('o-2');

  assert.equal(await one.take(two), 'ok');
  assert.equal(seen[0], kernel.byVref.get('o-2'), 'the vat got o-2 itself');
  assert.equal(passStyleOf(seen[0]), 'remotable');

  class Mine extends RpcTarget {
    name() {
      return 'mine';
    }
  }
  await assert.rejects(
    async () => one.take(new Mine()),
    /a session exports nothing/,
  );
});

test('a kernel object in an answer is a stub the client can call', async t => {
  const kernel = makeFakeKernel({
    'o-1': { other: () => /** @type {any} */ (kernel.byVref.get('o-2')) },
    'o-2': { name: () => 'two' },
  });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const other = await client.stub('o-1').other();
  assert.equal(await other.name(), 'two');
});

test("a nonce recorded ahead of time doesn't pass the client's own object as a kernel stub", async t => {
  /** @type {Passable[]} */
  const seen = [];
  const kernel = makeFakeKernel({
    'o-1': { take: x => (seen.push(x), 'ok') },
  });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const one = client.stub('o-1');

  for (const nonce of ['n1', 'n2', 'n3']) await one[REVEAL](nonce);
  class Mine extends RpcTarget {}
  await assert.rejects(
    async () => one.take(new Mine()),
    /a session exports nothing/,
  );
  assert.deepEqual(seen, []);

  assert.equal(await one.take(one), 'ok', 'a later reveal still works');
  assert.equal(seen[0], kernel.byVref.get('o-1'));
});

test('a rejection reaches the client as an answer does: a passable, mapped', async t => {
  const kernel = makeFakeKernel({
    'o-1': {
      fail: () => {
        throw Object.assign(RangeError('too big'), {
          secret: 'kept in the kernel',
        });
      },
      odd: () => {
        throw harden({ notAnError: () => {} });
      },
    },
  });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const obj = client.stub('o-1');

  const err = await obj.fail().catch((/** @type {any} */ e) => e);
  assert.ok(err instanceof RangeError);
  assert.equal(err.message, 'too big');
  assert.ok(!Object.hasOwn(err, 'secret'), 'no props of its own');

  await assert.rejects(async () => obj.odd(), /no passable reason/);
  await assert.rejects(async () => obj.nope(), /no method nope/);
});

test('a property get is a method, as the kernel sends it', async t => {
  const kernel = makeFakeKernel({ 'o-1': { name: () => 'one' } });
  const client = connect(t, makeCapnwebStubs(kernel.send, counter()));
  const name = await client.stub('o-1').name;
  assert.equal(await name(), 'one');
});

test('a disconnect mid-reveal ends the call', async t => {
  /** @type {Passable[]} */
  const seen = [];
  const kernel = makeFakeKernel({
    'o-1': { take: x => (seen.push(x), 'ok') },
  });
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  class Main extends RpcTarget {
    /** @param {Vref} vref */
    stub(vref) {
      return stubs.stubFor(vref);
    }
  }
  const stubs = makeCapnwebStubs(kernel.send, counter());
  newMessagePortRpcSession(/** @type {any} */ (port1), new Main());
  const client = /** @type {any} */ (
    newMessagePortRpcSession(/** @type {any} */ (port2))
  );
  /** @type {() => void} */
  let asked = () => {};
  const revealing = new Promise(resolve => (asked = () => resolve(undefined)));
  class Stalls extends RpcTarget {
    [REVEAL]() {
      asked();
      return new Promise(() => {});
    }
  }
  const call = client.stub('o-1').take(new Stalls());
  await revealing;
  port2.postMessage(null); // as Cap'n Web says its peer is gone
  await assert.rejects(async () => call, /closed/);
  assert.deepEqual(seen, []);
});
