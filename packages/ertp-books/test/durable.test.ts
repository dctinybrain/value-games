/**
 * @file Purses and payments in a durable zone: the vat restarts, and what
 * it kept is the same purse, the same payment, over the same ledger.
 * @see ../src/index.ts
 */

import test from 'ava';
import { Far } from '@endo/far';
import Database from 'better-sqlite3';
import { makeLiveslots } from '@vattr/toybox/src/vat/liveslots.js';
import { makeHeapZone } from '@vattr/toybox/src/vat/heap-zone.js';
import { makeMemoryVatstore } from '@vattr/toybox/test/memory-vatstore.js';
import type { MapStore, Zone } from '@vattr/toybox/src/types.js';
import type { StorePrefix, Vatstore } from '@vattr/toybox/src/vat/types.js';
import type { NatAmount, Payment, Purse } from '../src/ertp-types.js';
import type { CommoditySpec, Guid } from '../src/types.js';
import {
  createIssuerKit,
  initGnuCashSchema,
  openIssuerKit,
  openIssuerKits,
  wrapBetterSqlite3Database,
} from '../src/index.js';
import { createCommodityRow } from '../src/db-helpers.js';
import { mockMakeGuid } from '../src/guids.js';
import { makeTestClock } from './mock-io.js';

/** The vat's root zone in one incarnation, over `kv`. */
const startVat = (kv: Vatstore): Zone => {
  const send = () => Promise.reject(Error('no kernel here'));
  const { zone } = makeLiveslots({ send, kv });
  if (!zone) throw Error('liveslots made no zone');
  return zone;
};

const makeLedger = () => {
  const rawDb = new Database(':memory:');
  const db = wrapBetterSqlite3Database(rawDb);
  initGnuCashSchema(db);
  return { db, close: () => rawDb.close() };
};

test('a purse and a payment kept in a durable zone work after a restart', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const kv = makeMemoryVatstore();
  const makeGuid = mockMakeGuid();
  const commodity: CommoditySpec = harden({
    namespace: 'COMMODITY',
    mnemonic: 'BUCKS',
  });

  let commodityGuid: Guid;
  {
    const zone = startVat(kv);
    const kit = createIssuerKit(
      harden({
        db,
        commodity,
        makeGuid,
        nowMs: makeTestClock(),
        zone: zone.subZone('books'),
      }),
    );
    ({ commodityGuid } = kit);
    const bucks = (value: bigint): NatAmount =>
      harden({ brand: kit.brand, value });
    const purse = kit.issuer.makeEmptyPurse();
    purse.deposit(kit.mint.mintPayment(bucks(10n)));
    const kept: MapStore<string, Purse<'nat'> | Payment<'nat'>> =
      zone.mapStore('kept');
    kept.init('purse', purse);
    kept.init('payment', purse.withdraw(bucks(3n)));
  }

  const zone = startVat(kv);
  const { kit } = openIssuerKit(
    harden({
      db,
      commodityGuid,
      makeGuid,
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  const kept: MapStore<string, any> = zone.mapStore('kept');
  const purse: Purse<'nat'> = kept.get('purse');
  const payment: Payment<'nat'> = kept.get('payment');
  t.is(String(purse), '[object Alleged: Purse purse]');
  t.is(purse.getCurrentAmount().value, 7n);
  t.is(purse.getCurrentAmount().brand, kit.brand, 'the same brand');
  t.is(purse.deposit(payment).value, 3n);
  t.is(purse.getCurrentAmount().value, 10n);
});

test('a renamed commodity keeps its purses and brand after a restart', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const kv = makeMemoryVatstore();
  const makeGuid = mockMakeGuid();

  let commodityGuid: Guid;
  {
    const zone = startVat(kv);
    const kit = createIssuerKit(
      harden({
        db,
        commodity: harden({ namespace: 'COMMODITY', mnemonic: 'BUCKS' }),
        makeGuid,
        nowMs: makeTestClock(),
        zone: zone.subZone('books'),
      }),
    );
    ({ commodityGuid } = kit);
    const purse = kit.issuer.makeEmptyPurse();
    purse.deposit(
      kit.mint.mintPayment(harden({ brand: kit.brand, value: 10n })),
    );
    const kept: MapStore<string, object> = zone.mapStore('kept');
    kept.init('purse', purse);
    kept.init('brand', kit.brand);
  }

  // the bookkeeper renames it in GnuCash
  db.prepare(
    'UPDATE commodities SET mnemonic = ?, fullname = ? WHERE guid = ?',
  ).run('BUX', 'Bucks, renamed', commodityGuid);

  const zone = startVat(kv);
  const { kit } = openIssuerKit(
    harden({
      db,
      commodityGuid,
      makeGuid,
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  const kept: MapStore<string, any> = zone.mapStore('kept');
  t.is(kept.get('brand'), kit.brand, 'the same brand');
  const purse: Purse<'nat'> = kept.get('purse');
  t.is(purse.getCurrentAmount().value, 10n);
  t.is(kit.brand.getAllegedName(), 'Bucks, renamed');
});

test('an account has one purse, across opens and restarts', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const kv = makeMemoryVatstore();
  // every key: the empty prefix, which keys() takes though its type doesn't
  const countKeys = () => kv.keys('' as StorePrefix).length;
  const makeGuid = mockMakeGuid();

  let commodityGuid: Guid;
  let accountGuid: Guid;
  {
    const zone = startVat(kv);
    const kit = createIssuerKit(
      harden({
        db,
        commodity: harden({ namespace: 'COMMODITY', mnemonic: 'BUCKS' }),
        makeGuid,
        nowMs: makeTestClock(),
        zone: zone.subZone('books'),
      }),
    );
    ({ commodityGuid } = kit);
    const purse = kit.issuer.makeEmptyPurse();
    accountGuid = kit.purses.getGuid(purse);
    zone.mapStore<string, object>('kept').init('purse', purse);
  }

  const zone = startVat(kv);
  const before = countKeys();
  const { accounts, purseGuidOf } = openIssuerKit(
    harden({
      db,
      commodityGuid,
      makeGuid,
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  t.is(countKeys(), before, 'opening the kit again stores nothing new');
  const kept = zone.mapStore<string, object>('kept').get('purse');
  const opened = accounts.openAccountPurse(accountGuid);
  t.true(opened === kept, 'the purse kept before the restart');
  t.is(purseGuidOf(opened), accountGuid);
  for (let i = 0; i < 100; i += 1) accounts.openAccountPurse(accountGuid);
  t.is(countKeys(), before, 'opening it again stores nothing new');
});

test("the kit answers no for objects it never made, and doesn't export them", async t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const send = () => Promise.reject(Error('no kernel here'));
  const { zone, slotToVal } = makeLiveslots({ send, kv: makeMemoryVatstore() });
  if (!zone) throw Error('liveslots made no zone');
  const kit = createIssuerKit(
    harden({
      db,
      commodity: harden({ namespace: 'COMMODITY', mnemonic: 'BUCKS' }),
      makeGuid: mockMakeGuid(),
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  const { purseGuidOf, depositFacetGuidOf } = openIssuerKit(
    harden({
      db,
      commodityGuid: kit.commodityGuid,
      makeGuid: mockMakeGuid(),
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  const stranger = Far('Stranger', {});
  t.false(await kit.issuer.isLive(stranger as never));
  t.is((await kit.issuer.getAmountOf(stranger as never)).value, 0n);
  t.is(purseGuidOf(stranger), undefined);
  t.is(depositFacetGuidOf(stranger), undefined);
  t.throws(() => kit.purses.getGuid(stranger), { message: 'unknown purse' });
  t.throws(() => kit.payments.getCheckNumber(stranger), {
    message: 'unknown payment',
  });
  t.throws(() => slotToVal('o+e1'), { message: /gone/ }, 'none exported');
});

test('openIssuerKits opens every commodity the books made, and no other', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const kv = makeMemoryVatstore();
  const makeGuid = mockMakeGuid();
  const nowMs = makeTestClock();

  const made: Guid[] = [];
  {
    const zone = startVat(kv);
    const kept: MapStore<string, Purse<'nat'>> = zone.mapStore('kept');
    for (const mnemonic of ['BUCKS', 'CREDITS']) {
      const kit = createIssuerKit(
        harden({
          db,
          commodity: harden({ namespace: 'COMMODITY', mnemonic }),
          makeGuid,
          nowMs,
          zone: zone.subZone('books'),
        }),
      );
      made.push(kit.commodityGuid);
      const purse = kit.issuer.makeEmptyPurse();
      purse.deposit(
        kit.mint.mintPayment(harden({ brand: kit.brand, value: 4n })),
      );
      kept.init(mnemonic, purse);
    }
  }
  const foreign = makeGuid();
  createCommodityRow({
    db,
    guid: foreign,
    commodity: harden({ namespace: 'CURRENCY', mnemonic: 'USD' }),
  });
  const countAccounts = () =>
    db.prepare<[], { n: number }>('SELECT count(*) AS n FROM accounts').get()
      ?.n;
  const accountsBefore = countAccounts();

  const zone = startVat(kv);
  const kits = openIssuerKits(
    harden({ db, makeGuid, nowMs, zone: zone.subZone('books') }),
  );
  t.deepEqual([...kits.keys()].sort(), [...made].sort());
  t.is(countAccounts(), accountsBefore, 'nothing made for USD');
  const kept: MapStore<string, Purse<'nat'>> = zone.mapStore('kept');
  t.is(kept.get('BUCKS').getCurrentAmount().value, 4n);
  t.is(kept.get('CREDITS').getCurrentAmount().value, 4n);
});

test('a sealed purse, and the sealer, work after a restart', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const kv = makeMemoryVatstore();
  const makeGuid = mockMakeGuid();

  let commodityGuid: Guid;
  let accountGuid: Guid;
  {
    const zone = startVat(kv);
    const kit = createIssuerKit(
      harden({
        db,
        commodity: harden({ namespace: 'COMMODITY', mnemonic: 'BUCKS' }),
        makeGuid,
        nowMs: makeTestClock(),
        zone: zone.subZone('books'),
      }),
    );
    ({ commodityGuid } = kit);
    const purse = kit.issuer.makeEmptyPurse();
    accountGuid = kit.purses.getGuid(purse);
    const kept: MapStore<string, object> = zone.mapStore('kept');
    kept.init('purse', purse);
    kept.init('token', kit.sealer.seal(purse));
    kept.init('sealer', kit.sealer);
    kept.init('purses', kit.purses);
  }

  const zone = startVat(kv);
  openIssuerKit(
    harden({
      db,
      commodityGuid,
      makeGuid,
      nowMs: makeTestClock(),
      zone: zone.subZone('books'),
    }),
  );
  const kept: MapStore<string, any> = zone.mapStore('kept');
  const token = kept.get('token');
  t.is(kept.get('purses').getGuidFromSealed(token), accountGuid);
  t.is(kept.get('sealer').seal(kept.get('purse')), token, 'the same token');
  t.throws(() => kept.get('purses').getGuidFromSealed(harden({})), {
    message: "That's not my sealed object!",
  });
});

test('two payments reified from one check can deposit only once', t => {
  const { db, close } = makeLedger();
  t.teardown(close);
  const zone = makeHeapZone();
  const kit = createIssuerKit(
    harden({
      db,
      commodity: harden({ namespace: 'COMMODITY', mnemonic: 'BUCKS' } as const),
      makeGuid: mockMakeGuid(),
      nowMs: makeTestClock(),
      zone,
    }),
  );
  const payment = kit.mint.mintPayment(harden({ brand: kit.brand, value: 5n }));
  const checkNumber = kit.payments.getCheckNumber(payment);
  // PaymentAccess answers a bare object; it's one of this kit's payments
  const copy = kit.payments.openPayment(checkNumber) as Payment<'nat'>;
  const purse = kit.issuer.makeEmptyPurse();
  purse.deposit(copy);
  t.throws(() => purse.deposit(payment), { message: /not live/ });
  t.is(purse.getCurrentAmount().value, 5n);
});
