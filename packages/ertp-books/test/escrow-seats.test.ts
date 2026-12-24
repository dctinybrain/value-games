/**
 * @file Escrow tests: the test plays the books' host; each trader holds
 * only purses it made from the issuers it was given.
 * @see ../src/escrow-seats.ts
 */

import test, { type ExecutionContext } from 'ava';
import Database from 'better-sqlite3';
import { Far } from '@endo/far';
import { makeLiveslots } from '@vattr/toybox/src/vat/liveslots.js';
import { makeMemoryVatstore } from '@vattr/toybox/test/memory-vatstore.js';
import type { MapStore, Zone } from '@vattr/toybox/src/types.js';
import type { Brand, NatAmount, Payment } from '../src/ertp-types.js';
import {
  createIssuerKit,
  initGnuCashSchema,
  makeEscrows,
  openIssuerKit,
  type Side,
  type SqlDatabase,
} from '../src/index.js';
import { mockMakeGuid } from '../src/guids.js';
import { wrapBetterSqlite3Database } from '../src/sqlite-shim.js';
import type { Guid, IssuerKitForCommodity } from '../src/types.js';
import { makeTestClock } from './mock-io.js';

type Kind = 'usdc' | 'stock';
const otherKind = (kind: Kind): Kind => (kind === 'usdc' ? 'stock' : 'usdc');

/** Faults a test can inject into what the escrows are given. */
type Faults = {
  /** called as each refund or payout arrives, after the escrow let go of it; throw to fail it */
  onRelease?: () => void;
  /** called as the escrows prepare each statement; throw to fail it */
  onPrepare?: (sql: string) => void;
};

/** The vat's root zone in one incarnation, over `kv`. */
const startVat = (kv: ReturnType<typeof makeMemoryVatstore>): Zone => {
  const send = () => Promise.reject(Error('no kernel here'));
  const { zone } = makeLiveslots({ send, kv });
  if (!zone) throw Error('liveslots made no zone');
  return zone;
};

/**
 * One incarnation of the books: kits and escrows over `db`, as the
 * ledger in ertp-clerk wires them.
 */
const openBooks = ({
  db,
  transact,
  zone,
  commodities,
  makeGuid,
  nowMs,
  faults,
}: {
  db: SqlDatabase;
  transact: <T>(fn: () => T) => T;
  zone: Zone;
  commodities: Record<Kind, Guid>;
  makeGuid: () => Guid;
  nowMs: () => number;
  faults: Faults;
}) => {
  // the kits and the escrows each get a zone no other code holds
  const booksZone = zone.subZone('books');
  const kitsByGuid = new Map<Guid, IssuerKitForCommodity>();
  const provideKit = (commodityGuid: Guid) => {
    let kit = kitsByGuid.get(commodityGuid);
    if (!kit) {
      kit = openIssuerKit({
        db,
        commodityGuid,
        makeGuid,
        nowMs,
        zone: booksZone,
      });
      kitsByGuid.set(commodityGuid, kit);
    }
    return kit;
  };
  const kits = {
    usdc: provideKit(commodities.usdc),
    stock: provideKit(commodities.stock),
  };
  const commodityOfBrand = (brand: Brand<'nat'>) => {
    for (const [guid, { kit }] of kitsByGuid) {
      if (kit.brand === brand) return guid;
    }
    throw Error('not a brand of these books');
  };
  const openPurse = (commodityGuid: Guid, accountGuid: Guid) =>
    provideKit(commodityGuid).accounts.openAccountPurse(accountGuid);
  const escrowDb: SqlDatabase = harden({
    exec: db.exec,
    prepare: <P extends unknown[], R>(sql: string) => {
      faults.onPrepare?.(sql);
      return db.prepare<P, R>(sql);
    },
  });
  const escrows = makeEscrows({
    db: escrowDb,
    transact,
    zone: zone.subZone('escrows'),
    makeGuid,
    commodityOfBrand,
    issuerOf: commodityGuid => {
      const { issuer, brand } = provideKit(commodityGuid).kit;
      return { issuer, brand };
    },
    makeHolding: commodityGuid => {
      const accountGuid = makeGuid();
      provideKit(commodityGuid).accounts.makeAccountPurse(accountGuid);
      return accountGuid;
    },
    openHolding: openPurse,
    depositFacetOf: (commodityGuid, accountGuid) => {
      const facet = openPurse(commodityGuid, accountGuid).getDepositFacet();
      return harden({
        receive: (payment: object) => {
          faults.onRelease?.();
          return facet.receive(payment);
        },
      });
    },
    accountOfDepositFacet: (depositFacet, commodityGuid) => {
      const accountGuid =
        provideKit(commodityGuid).depositFacetGuidOf(depositFacet);
      if (!accountGuid) throw Error('not a deposit facet of that brand');
      return accountGuid;
    },
  });
  const issuers = { usdc: kits.usdc.kit.issuer, stock: kits.stock.kit.issuer };
  const amount = (kind: Kind, value: bigint): NatAmount =>
    harden({ brand: kits[kind].kit.brand, value });
  /** what all the escrows' holdings of `kind` add up to */
  const held = (kind: Kind) => {
    const rows = db
      .prepare<[], { commodity: Guid; holding: Guid }>(
        `SELECT a_commodity AS commodity, a_holding AS holding FROM books_escrows
         UNION ALL
         SELECT b_commodity, b_holding FROM books_escrows`,
      )
      .all();
    let total = 0n;
    for (const { commodity, holding } of rows) {
      if (commodity !== commodities[kind]) continue;
      total += kits[kind].accounts
        .openAccountPurse(holding)
        .getCurrentAmount().value;
    }
    return total;
  };
  return { kits, escrows, issuers, amount, held };
};
type Books = ReturnType<typeof openBooks>;
type Issuers = Books['issuers'];
type Seat = ReturnType<Books['escrows']['makeEscrow']>['a'];

/**
 * The books in a vat whose zone is durable over `kv`: `restart` starts
 * the vat's next incarnation, over the same ledger and the same `kv`.
 */
const makeScenario = (t: ExecutionContext, faults: Faults = {}) => {
  const rawDb = new Database(':memory:');
  t.teardown(() => rawDb.close());
  const db = wrapBetterSqlite3Database(rawDb);
  const transact = <T>(fn: () => T): T => rawDb.transaction(fn)();
  initGnuCashSchema(db);
  const kv = makeMemoryVatstore();
  const makeGuid = mockMakeGuid();
  const nowMs = makeTestClock();
  const commodities = (() => {
    const zone = startVat(kv);
    const createCommodity = (mnemonic: string) =>
      createIssuerKit({
        db,
        commodity: { namespace: 'COMMODITY', mnemonic },
        makeGuid,
        nowMs,
        zone: zone.subZone('books'),
      }).commodityGuid;
    return { usdc: createCommodity('USDC'), stock: createCommodity('STOCK') };
  })();
  const restart = () => {
    const zone = startVat(kv);
    const books = openBooks({
      db,
      transact,
      zone,
      commodities,
      makeGuid,
      nowMs,
      faults,
    });
    return { zone, books };
  };
  const countAccounts = () =>
    db.prepare<[], { n: number }>('SELECT count(*) AS n FROM accounts').get()
      ?.n;
  return { ...restart(), restart, countAccounts, db };
};

/**
 * A party to escrows who gives `kind` for the other kind, from purses
 * it makes itself. Refunds and payouts reach it only through its
 * deposit facets. A refused offer goes back into its purse.
 *
 * @param endowment - what it starts with, of `kind`
 */
const makeTrader = (
  zone: Zone,
  kind: Kind,
  issuers: Issuers,
  endowment: Payment<'nat'>,
) => {
  const purses = {
    usdc: issuers.usdc.makeEmptyPurse(),
    stock: issuers.stock.makeEmptyPurse(),
  };
  purses[kind].deposit(endowment);
  const payout = purses[otherKind(kind)].getDepositFacet();
  return zone.exo('Trader', undefined, {
    /** @param shortBy - how much less than the terms it gives; a cheat */
    async trade(seat: Seat, shortBy = 0n) {
      const { give } = seat.getTerms();
      const payment = purses[kind].withdraw(
        harden({ ...give, value: give.value - shortBy }),
      );
      try {
        return await seat.offer(
          payment,
          purses[kind].getDepositFacet(),
          payout,
        );
      } catch (err) {
        // take back a payment the escrow refused
        // (ERTP's isLive type wants an ERef the books' payments aren't)
        if (await issuers[kind].isLive(payment as never)) {
          purses[kind].deposit(payment);
        }
        throw err;
      }
    },
    /** a purse where a deposit facet belongs */
    async offerPurseAsRefund(seat: Seat) {
      const payment = purses[kind].withdraw(seat.getTerms().give);
      try {
        // @ts-expect-error a purse where a deposit facet belongs
        return await seat.offer(payment, purses[kind], payout);
      } catch (err) {
        purses[kind].deposit(payment);
        throw err;
      }
    },
    getPayout() {
      return payout;
    },
    getBalances() {
      return harden(
        [purses.usdc, purses.stock].map(p => p.getCurrentAmount().value),
      );
    },
  });
};

const mintFor =
  ({ kits }: Books) =>
  (kind: Kind, value: bigint) =>
    kits[kind].kit.mint.mintPayment(
      harden({ brand: kits[kind].kit.brand, value }),
    );

const startTraders = (zone: Zone, books: Books) => {
  const mint = mintFor(books);
  const { issuers } = books;
  return {
    alice: makeTrader(
      zone.subZone('alice'),
      'usdc',
      issuers,
      mint('usdc', 1000n),
    ),
    bob: makeTrader(zone.subZone('bob'), 'stock', issuers, mint('stock', 10n)),
  };
};
type Trader = ReturnType<typeof makeTrader>;

/** Neither commodity is made or lost: the traders' and the escrows' add up to what was minted. */
const assertConserved = (
  t: ExecutionContext,
  books: Books,
  traders: Trader[],
) => {
  const sums = [0n, 0n];
  for (const trader of traders) {
    trader.getBalances().forEach((v, i) => (sums[i] += v));
  }
  t.deepEqual(
    [sums[0] + books.held('usdc'), sums[1] + books.held('stock')],
    [1000n, 10n],
    'conserved',
  );
};

test('escrow swaps USDC for stock', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  t.is(await alice.trade(a), 'open');
  t.is(await bob.trade(b), 'settled');
  t.is(a.getState(), 'settled');
  t.deepEqual(alice.getBalances(), [700n, 3n]);
  t.deepEqual(bob.getBalances(), [300n, 7n]);
});

test('a short offer is refused and the escrow stays open', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await t.throwsAsync(() => alice.trade(a, 1n), {
    message: 'offer must give exactly 300',
  });
  t.deepEqual(alice.getBalances(), [1000n, 0n]);
  t.is(await bob.trade(b), 'open');
  t.is(await alice.trade(a), 'settled');
});

test('cancel refunds what was offered; later offers are refused', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await alice.trade(a);
  t.deepEqual(alice.getBalances(), [700n, 0n]);
  t.is(a.cancel(), 'cancelled');
  t.deepEqual(alice.getBalances(), [1000n, 0n]);
  await t.throwsAsync(() => bob.trade(b), { message: 'escrow cancelled' });
  t.deepEqual(bob.getBalances(), [0n, 10n]);
});

test('a settled escrow refuses offers and cancels', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await alice.trade(a);
  await bob.trade(b);
  await t.throwsAsync(() => alice.trade(a), { message: 'escrow settled' });
  t.throws(() => b.cancel(), { message: 'escrow settled' });
});

test('a purse in place of a deposit facet is refused', async t => {
  const { zone, books } = makeScenario(t);
  const { alice } = startTraders(zone, books);
  const { a } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await t.throwsAsync(() => alice.offerPurseAsRefund(a), {
    message: 'not a deposit facet of that brand',
  });
  t.deepEqual(alice.getBalances(), [1000n, 0n]);
  t.is(a.getState(), 'open');
});

test('an escrow seat outlives a restart between the two offers', async t => {
  const { zone, books: one, restart } = makeScenario(t);
  const { alice } = startTraders(zone, one);
  const { a, b } = one.escrows.makeEscrow(
    one.amount('usdc', 300n),
    one.amount('stock', 3n),
  );
  await alice.trade(a);
  const kept: MapStore<string, Seat> = zone.mapStore('kept');
  kept.init('b', b);
  const seatB = one.escrows.describeSeat(b);
  const alicePayout = one.kits.stock.depositFacetGuidOf(alice.getPayout());
  if (!seatB || !alicePayout) throw Error('the books lost the seat or facet');

  const { zone: zone2, books: two } = restart();
  const b2: Seat = zone2.mapStore<string, Seat>('kept').get('b');
  t.is(two.escrows.provideSeat(seatB.escrowGuid, seatB.side), b2);
  t.is(b2.getState(), 'open');
  const { bob } = startTraders(zone2, two);
  t.is(await bob.trade(b2), 'settled');
  t.deepEqual(bob.getBalances(), [300n, 7n]);
  const aliceStock = two.kits.stock.accounts.openAccountPurse(alicePayout);
  t.is(aliceStock.getCurrentAmount().value, 3n);
});

test('a failure between the two payouts takes neither offer', async t => {
  const faults: Faults = {};
  const { zone, books } = makeScenario(t, faults);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await alice.trade(a);
  let releases = 0;
  faults.onRelease = () => {
    releases += 1;
    if (releases === 2) throw Error('injected');
  };
  await t.throwsAsync(() => bob.trade(b), { message: 'injected' });
  t.is(a.getState(), 'open');
  t.deepEqual(alice.getBalances(), [700n, 0n], 'no payout to alice');
  t.deepEqual(bob.getBalances(), [0n, 10n], 'bob kept his payment');
  assertConserved(t, books, [alice, bob]);

  delete faults.onRelease;
  t.is(await bob.trade(b), 'settled', 'a retry is taken');
  t.deepEqual(alice.getBalances(), [700n, 3n]);
  t.deepEqual(bob.getBalances(), [300n, 7n]);
  assertConserved(t, books, [alice, bob]);
});

test('a failed cancel leaves the escrow to settle', async t => {
  const faults: Faults = {};
  const { zone, books } = makeScenario(t, faults);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  await alice.trade(a);
  faults.onRelease = () => {
    throw Error('injected');
  };
  t.throws(() => b.cancel(), { message: 'injected' });
  t.is(a.getState(), 'open');
  delete faults.onRelease;
  t.is(await bob.trade(b), 'settled');
  t.deepEqual(alice.getBalances(), [700n, 3n]);
  t.deepEqual(bob.getBalances(), [300n, 7n]);
});

test('a payment or payout of the wrong brand is refused', async t => {
  const { books } = makeScenario(t);
  const mint = mintFor(books);
  const { a } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  const usdc = books.issuers.usdc.makeEmptyPurse();
  const stock = books.issuers.stock.makeEmptyPurse();
  const wrongPayment = mint('stock', 300n);
  await t.throwsAsync(
    () =>
      a.offer(wrongPayment, usdc.getDepositFacet(), stock.getDepositFacet()),
    { message: 'not a live payment of that brand' },
  );
  t.true(await books.issuers.stock.isLive(wrongPayment as never));
  const payment = mint('usdc', 300n);
  await t.throwsAsync(
    () => a.offer(payment, usdc.getDepositFacet(), usdc.getDepositFacet()),
    { message: 'not a deposit facet of that brand' },
  );
  t.true(await books.issuers.usdc.isLive(payment as never));
  t.is(a.getState(), 'open');
  t.is(books.held('usdc') + books.held('stock'), 0n);
});

test('of two offers from one side at once, one is taken', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  const results = await Promise.allSettled([alice.trade(a), alice.trade(a)]);
  t.deepEqual(
    results.map(r => (r.status === 'fulfilled' ? r.value : r.reason.message)),
    ['open', 'already offered'],
  );
  t.deepEqual(alice.getBalances(), [700n, 0n]);
  assertConserved(t, books, [alice, bob]);
  t.is(await bob.trade(b), 'settled');
  t.deepEqual(alice.getBalances(), [700n, 3n]);
  assertConserved(t, books, [alice, bob]);
});

test('a cancel while an offer awaits its payment wins', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  const offered = alice.trade(a);
  t.is(b.cancel(), 'cancelled');
  await t.throwsAsync(() => offered, { message: 'escrow cancelled' });
  t.deepEqual(alice.getBalances(), [1000n, 0n]);
  assertConserved(t, books, [alice, bob]);
});

test('either side may cancel, whoever has offered', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const amounts = [books.amount('usdc', 300n), books.amount('stock', 3n)];

  const nobody = books.escrows.makeEscrow(amounts[0], amounts[1]);
  t.is(nobody.b.cancel(), 'cancelled');
  assertConserved(t, books, [alice, bob]);

  const onlyAlice = books.escrows.makeEscrow(amounts[0], amounts[1]);
  await alice.trade(onlyAlice.a);
  t.deepEqual(alice.getBalances(), [700n, 0n]);
  assertConserved(t, books, [alice, bob]);
  t.is(onlyAlice.b.cancel(), 'cancelled');
  t.deepEqual(alice.getBalances(), [1000n, 0n]);
  t.deepEqual(bob.getBalances(), [0n, 10n]);
  assertConserved(t, books, [alice, bob]);
});

test('escrows conserve each commodity', async t => {
  const { zone, books } = makeScenario(t);
  const { alice, bob } = startTraders(zone, books);
  const traders = [alice, bob];
  const make = () =>
    books.escrows.makeEscrow(
      books.amount('usdc', 300n),
      books.amount('stock', 3n),
    );
  const settled = make();
  const cancelled = make();
  const pending = make();
  await alice.trade(settled.a);
  await bob.trade(cancelled.b);
  await alice.trade(pending.a);
  assertConserved(t, books, traders);
  await t.throwsAsync(() => bob.trade(settled.b, 1n));
  await bob.trade(settled.b);
  cancelled.a.cancel();
  assertConserved(t, books, traders);
  t.deepEqual(alice.getBalances(), [400n, 3n]);
  t.deepEqual(bob.getBalances(), [300n, 7n]);
  t.is(books.held('usdc'), 300n);
});

test('a seat is only a or b', t => {
  const { books } = makeScenario(t);
  const { a } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  const seat = books.escrows.describeSeat(a);
  if (!seat) throw Error('not a seat');
  t.throws(() => books.escrows.provideSeat(seat.escrowGuid, 'c' as Side), {
    message: 'no side c',
  });
});

test('describeSeat answers no for a stranger', t => {
  const { books } = makeScenario(t);
  t.is(books.escrows.describeSeat(Far('Stranger', {})), undefined);
  t.is(books.escrows.describeSeat(harden({})), undefined);
});

test('an escrow with a foreign brand makes no holdings', t => {
  const { books, countAccounts } = makeScenario(t);
  const before = countAccounts();
  const foreign = harden({ brand: harden({}) as Brand<'nat'>, value: 3n });
  t.throws(
    () => books.escrows.makeEscrow(books.amount('usdc', 300n), foreign),
    { message: 'not a brand of these books' },
  );
  t.is(countAccounts(), before);
});

test('an offer whose row update fails keeps its payment live', async t => {
  const faults: Faults = {};
  const { zone, books } = makeScenario(t, faults);
  const { alice, bob } = startTraders(zone, books);
  const { a } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  faults.onPrepare = sql => {
    if (sql.includes('SET a_refund')) throw Error('injected');
  };
  await t.throwsAsync(() => alice.trade(a), { message: 'injected' });
  t.deepEqual(alice.getBalances(), [1000n, 0n], 'the payment came back');
  assertConserved(t, books, [alice, bob]);
  delete faults.onPrepare;
  t.is(await alice.trade(a), 'open');
  t.deepEqual(alice.getBalances(), [700n, 0n]);
  assertConserved(t, books, [alice, bob]);
});

test('resume settles an open escrow that both sides are in', async t => {
  const faults: Faults = {};
  const { zone, books, db } = makeScenario(t, faults);
  const { alice } = startTraders(zone, books);
  const { a, b } = books.escrows.makeEscrow(
    books.amount('usdc', 300n),
    books.amount('stock', 3n),
  );
  const seatB = books.escrows.describeSeat(b);
  if (!seatB) throw Error('not a seat');
  const { escrowGuid } = seatB;
  await alice.trade(a);

  // b's offer taken without settling, as offers no longer are
  const { usdc, stock } = books.kits;
  const bobUsdc = books.issuers.usdc.makeEmptyPurse();
  const bobStock = books.issuers.stock.makeEmptyPurse();
  const row = db
    .prepare<[Guid], { holding: Guid }>(
      'SELECT b_holding AS holding FROM books_escrows WHERE guid = ?',
    )
    .get(escrowGuid);
  if (!row) throw Error('no such escrow');
  stock.accounts
    .openAccountPurse(row.holding)
    .deposit(stock.kit.mint.mintPayment(books.amount('stock', 3n)));
  db.prepare(
    'UPDATE books_escrows SET b_refund = ?, b_payout = ? WHERE guid = ?',
  ).run(stock.purseGuidOf(bobStock), usdc.purseGuidOf(bobUsdc), escrowGuid);

  faults.onRelease = () => {
    throw Error('injected');
  };
  const failed = t.throws(() => books.escrows.resume(), {
    instanceOf: AggregateError,
    message: 'escrows not settled',
  });
  t.deepEqual(
    failed.errors.map((e: Error) => [e.message, (e.cause as Error).message]),
    [[`escrow ${escrowGuid}`, 'injected']],
  );
  t.is(a.getState(), 'open');

  delete faults.onRelease;
  t.deepEqual(books.escrows.resume(), [escrowGuid]);
  t.is(a.getState(), 'settled');
  t.deepEqual(alice.getBalances(), [700n, 3n]);
  t.is(bobUsdc.getCurrentAmount().value, 300n);
  t.is(books.held('usdc') + books.held('stock'), 0n);
  t.deepEqual(books.escrows.resume(), [], 'nothing left to settle');
});
