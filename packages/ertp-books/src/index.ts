/**
 * @file ERTP facade backed by a GnuCash sqlite database.
 *
 * Table of contents (entry points):
 * @see initGnuCashSchema
 * @see createIssuerKit
 * @see openIssuerKit
 */

import type { SqlDatabase } from './sql-db.js';
import { gcEmptySql } from './sql/gc_empty.js';
import type { MapStore, Zone } from '@vattr/toybox/src/types.js';
import { Nat } from './jessie-tools.js';
import { makeDeterministicGuid } from './guids.js';
import type {
  AccountPurse,
  AmountLike,
  CreateIssuerConfig,
  Guid,
  NatIssuerKit,
  IssuerKitForCommodity,
  IssuerKitWithPurseGuids,
  OpenIssuerConfig,
} from './types.js';
import { makeChartFacet } from './chart.js';
import {
  createCommodityRow,
  ensureAccountRow,
  getAccountBalance,
  getCommodityAllegedName,
  makeTransferRecorder,
} from './db-helpers.js';
import { makePurseFactory } from './purse.js';
// import { makeEscrow } from './escrow.js'; // This is the old, "all over the floor" escrow
import { makeErtpEscrow } from './escrow-ertp.js';
import type { Sealed } from './sealer.js';

export type { Sealed, Sealer, Unsealer } from './sealer.js';

export type {
  CommoditySpec,
  IssuerKitForCommodity,
  IssuerKitWithGuid,
  IssuerKitWithPurseGuids,
  NatIssuerKit,
} from './types.js';
export { asGuid } from './guids.js';
export { makeChartFacet } from './chart.js';
export { makeErtpEscrow } from './escrow-ertp.js';
export { makeEscrows } from './escrow-seats.js';
export type { Side } from './escrow-seats.js';
export { makeSettlementFacet } from './settlement.js';
export type { SettlementFacet, SettlementResult } from './settlement.js';
export { wrapBetterSqlite3Database } from './sqlite-shim.js';
export type { SqlDatabase, SqlStatement } from './sql-db.js';
export type { Zone } from '@vattr/toybox/src/types.js';
export type { SlotRow } from './gnucash-schema.js';
export { SLOT_TYPE_GUID, SLOT_TYPE_STRING } from './gnucash-schema.js';

/**
 * Initialize an empty sqlite database with the GnuCash schema.
 * @see ./sql/gc_empty.sql
 */
export const initGnuCashSchema = (
  db: SqlDatabase,
  options: { allowTransactionStatements?: boolean } = {},
): void => {
  const { allowTransactionStatements = true } = options;
  if (allowTransactionStatements) {
    db.exec(gcEmptySql);
    return;
  }
  const sanitized = gcEmptySql
    .replace(/\bBEGIN TRANSACTION;\s*/gi, '')
    .replace(/\bCOMMIT;\s*/gi, '');
  db.exec(sanitized);
};

export const ensureGnuCashSchema = (
  db: SqlDatabase,
  options: { allowTransactionStatements?: boolean } = {},
): void => {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get('accounts');
  if (!row) {
    initGnuCashSchema(db, options);
  }
};

/** A payment's hold: the transaction and split that hold its value until it's deposited or burned. */
type HoldRecord = {
  amount: bigint;
  sourceAccountGuid: Guid;
  txGuid: Guid;
  holdingSplitGuid: Guid;
  checkNumber: string;
};

/** the account that holds a commodity's payments; the books made the commodity if it's there */
const balanceAccountGuidOf = (commodityGuid: Guid) =>
  makeDeterministicGuid(`ertp-books-balance:${commodityGuid}`);

/**
 * The issuer kit of one commodity, its kinds defined in the commodity's own
 * sub-zone of `zone`.
 */
const makeIssuerKitForCommodity = ({
  db,
  commodityGuid,
  makeGuid,
  nowMs,
  zone: parentZone,
}: {
  db: SqlDatabase;
  commodityGuid: Guid;
  makeGuid: () => Guid;
  nowMs: () => number;
  zone: Zone;
}): IssuerKitForCommodity &
  Pick<IssuerKitWithPurseGuids, 'purses' | 'sealer'> => {
  // The commodity's guid keeps its kinds apart from other commodities',
  // so their tags are fixed: a tag is a storage key, and a name taken from
  // the commodity would change when the bookkeeper renames it.
  const zone = parentZone.subZone(commodityGuid);
  // TODO: consider validation of DB capability and schema.
  const displayInfo = harden({ assetKind: 'nat' as const });
  const amountShape = harden({});
  const holds: MapStore<object, HoldRecord> = zone.mapStore('holds');
  const assertAmount = (amount: AmountLike) => {
    if (amount.brand !== brand) {
      throw new Error('amount brand mismatch');
    }
    return Nat(amount.value);
  };
  const makeAmount = (value: bigint) => harden({ brand, value: Nat(value) });
  const getAllegedName = () => getCommodityAllegedName(db, commodityGuid);
  const commodityLabel = getAllegedName();
  const balanceAccountGuid = balanceAccountGuidOf(commodityGuid);
  /** Whether `payment`'s hold is still in the holding account, not yet deposited or burned. */
  const isLive = (payment: object) => {
    if (!holds.has(payment)) return false;
    const { holdingSplitGuid } = holds.get(payment);
    const row = db
      .prepare<[string, string], { reconcile_state: string }>(
        'SELECT reconcile_state FROM splits WHERE guid = ? AND account_guid = ?',
      )
      .get(holdingSplitGuid, balanceAccountGuid);
    return row?.reconcile_state === 'n';
  };
  const makePaymentObject = zone.exoClass('Payment', undefined, () => ({}), {});
  const makePayment = (
    amount: AmountLike,
    sourceAccountGuid: Guid,
    txGuid: Guid,
    holdingSplitGuid: Guid,
    checkNumber: string,
  ) => {
    const amountValue = assertAmount(amount);
    const payment = makePaymentObject();
    holds.init(
      payment,
      harden({
        amount: amountValue,
        sourceAccountGuid,
        txGuid,
        holdingSplitGuid,
        checkNumber,
      }),
    );
    return payment;
  };
  ensureAccountRow({
    db,
    accountGuid: balanceAccountGuid,
    name: `${commodityLabel} Mint Holding`,
    commodityGuid,
    // GnuCash requires non-currency commodities to live under STOCK/MUTUAL/related accounts.
    accountType: 'STOCK',
  });
  const transferRecorder = makeTransferRecorder({
    db,
    commodityGuid,
    holdingAccountGuid: balanceAccountGuid,
    makeGuid,
    nowMs,
  });
  const consumePayment = (payment: object, toAccountGuid: Guid) => {
    if (!isLive(payment)) throw new Error('payment not live');
    const { amount, txGuid, holdingSplitGuid } = holds.get(payment);
    transferRecorder.finalizeHold({ txGuid, holdingSplitGuid, toAccountGuid });
    return amount;
  };
  const { makeNewPurse, openPurse, purseGuidOf, depositFacetGuidOf } =
    makePurseFactory({
      zone,
      db,
      commodityGuid,
      makeAmount,
      makePayment,
      consumePayment,
      transferRecorder,
      getBrand: () => brand,
    });
  const brand = zone.exo('Brand', undefined, {
    isMyIssuer: async (allegedIssuer: object) => allegedIssuer === issuer,
    getAllegedName: () => getAllegedName(),
    getDisplayInfo: () => displayInfo,
    getAmountShape: () => amountShape,
  });
  const issuer = zone.exo('Issuer', undefined, {
    getBrand: () => brand,
    getAllegedName: () => getAllegedName(),
    getAssetKind: () => 'nat' as const,
    getDisplayInfo: () => displayInfo,
    makeEmptyPurse: () => {
      const accountGuid = makeGuid();
      return makeNewPurse(accountGuid, accountGuid);
    },
    isLive: async (payment: object) => isLive(payment),
    getAmountOf: async (payment: object) =>
      makeAmount(isLive(payment) ? holds.get(payment).amount : 0n),
    burn: async (payment: object) =>
      makeAmount(consumePayment(payment, balanceAccountGuid)),
  });
  const mintRecoveryGuid = makeDeterministicGuid(
    `ertp-books:recovery:${commodityGuid}`,
  );
  ensureAccountRow({
    db,
    accountGuid: mintRecoveryGuid,
    name: `${commodityLabel} Mint Recovery`,
    commodityGuid,
    accountType: 'STOCK',
  });
  const mint = zone.exo('Mint', undefined, {
    getIssuer: () => issuer,
    mintPayment: (amount: AmountLike) => {
      const amountValue = assertAmount(amount);
      const { txGuid, holdingSplitGuid, checkNumber } =
        transferRecorder.createHold({
          fromAccountGuid: mintRecoveryGuid,
          amount: amountValue,
        });
      return makePayment(
        amount,
        mintRecoveryGuid,
        txGuid,
        holdingSplitGuid,
        checkNumber,
      );
    },
  });
  const mintRecoveryPurse = openPurse(mintRecoveryGuid);
  const kit = harden({
    brand,
    issuer,
    mint,
    mintRecoveryPurse,
    displayInfo,
  }) as unknown as NatIssuerKit;
  const mintInfo = zone.exo('MintInfoAccess', undefined, {
    getMintInfo: () =>
      harden({
        holdingAccountGuid: balanceAccountGuid,
        recoveryPurseGuid: mintRecoveryGuid,
      }),
  });
  const payments = zone.exo('PaymentAccess', undefined, {
    getCheckNumber: (payment: object) => {
      if (!holds.has(payment)) throw new Error('unknown payment');
      return holds.get(payment).checkNumber;
    },
    openPayment: (checkNumber: string) => {
      const rows = db
        .prepare<[string], { guid: string }>(
          'SELECT guid FROM transactions WHERE num = ?',
        )
        .all(checkNumber);
      if (rows.length !== 1) {
        throw new Error('payment check number not unique');
      }
      const txGuid = rows[0]?.guid as Guid | undefined;
      if (!txGuid) {
        throw new Error('payment not found');
      }
      const holdingSplit = db
        .prepare<
          [string, string],
          {
            guid: string;
            account_guid: string;
            quantity_num: string;
            reconcile_state: string;
          }
        >(
          `
          SELECT guid, account_guid, quantity_num, reconcile_state
          FROM splits
          WHERE tx_guid = ? AND account_guid = ?
        `,
        )
        .get(txGuid, balanceAccountGuid);
      if (!holdingSplit) {
        throw new Error('payment not live');
      }
      if (holdingSplit.reconcile_state !== 'n') {
        throw new Error('payment not live');
      }
      const sourceSplit = db
        .prepare<[string, string], { account_guid: string }>(
          `
          SELECT account_guid
          FROM splits
          WHERE tx_guid = ? AND account_guid != ?
        `,
        )
        .get(txGuid, balanceAccountGuid);
      if (!sourceSplit) {
        throw new Error('payment missing source split');
      }
      const amountValue = BigInt(holdingSplit.quantity_num);
      const amount = makeAmount(amountValue);
      return makePayment(
        amount,
        sourceSplit.account_guid as Guid,
        txGuid,
        holdingSplit.guid as Guid,
        checkNumber,
      );
    },
  });
  const accounts = zone.exo('AccountAccess', undefined, {
    makeAccountPurse: (accountGuid: Guid) => {
      if (accountGuid === balanceAccountGuid) {
        throw new Error('holding account is not externally accessible');
      }
      return makeNewPurse(accountGuid, accountGuid);
    },
    openAccountPurse: (accountGuid: Guid) => {
      if (accountGuid === balanceAccountGuid) {
        throw new Error('holding account is not externally accessible');
      }
      return openPurse(accountGuid);
    },
  });
  // Sealed purses are durable, so a token outlives a restart, as does the
  // sealer to whoever kept it.
  const sealedPurses: MapStore<object, AccountPurse> =
    zone.mapStore('sealedPurses');
  const tokenOfPurse: MapStore<object, object> = zone.mapStore('tokenOfPurse');
  const makeSealedPurse = zone.exoClass(
    'SealedPurse',
    undefined,
    () => ({}),
    {},
  );
  const sealer = zone.exo('PurseSealer', undefined, {
    /** an inert token for one of this kit's purses: the same one each time */
    seal: (purse: object): Sealed<object> => {
      if (tokenOfPurse.has(purse)) return tokenOfPurse.get(purse);
      if (!purseGuidOf(purse)) throw new Error('unknown purse');
      const token = makeSealedPurse();
      sealedPurses.init(token, purse as AccountPurse);
      tokenOfPurse.init(purse, token);
      return token;
    },
  });
  const unseal = (token: unknown) => {
    if (!sealedPurses.has(token as object)) {
      throw new Error("That's not my sealed object!");
    }
    return sealedPurses.get(token as object);
  };
  // only createIssuerKit hands these out, but every incarnation defines them
  const purses = zone.exo('PurseGuids', undefined, {
    getGuid: (purse: object) => {
      const guid = purseGuidOf(purse);
      if (!guid) throw new Error('unknown purse');
      return guid;
    },
    getGuidFromSealed: (sealedPurse: unknown) => {
      const guid = purseGuidOf(unseal(sealedPurse));
      if (!guid) throw new Error('unknown sealed purse');
      return guid;
    },
  });
  return harden({
    kit,
    accounts,
    purseGuidOf,
    depositFacetGuidOf,
    purses,
    sealer,
    payments,
    mintInfo,
  });
};

/**
 * Create a new GnuCash commodity entry and return an ERTP kit bound to it.
 *
 * ## Facet Separation (POLA)
 *
 * The returned kit provides separate facets rather than expanding Issuer/Purse interfaces:
 *
 * - `issuer`, `brand`, `mint` - Standard ERTP interfaces (portable, no DB coupling)
 * - `purses.getGuid(purse)` - Maps purse → account GUID (requires DB knowledge)
 * - `purses.getGuidFromSealed(token)` - Unseal + map (for escrow identification)
 * - `sealer` - Create inert tokens from purses (for secure sharing)
 * - `payments` - Reify payments by check number (DB-specific recovery)
 *
 * This separation keeps ERTP interfaces clean and portable. DB-specific operations
 * live in separate facets that can be withheld from code that doesn't need them.
 * A caller with only `issuer` cannot learn account GUIDs or reify payments.
 */
export const createIssuerKit = (
  config: CreateIssuerConfig,
): IssuerKitWithPurseGuids => {
  const { db, commodity, makeGuid, nowMs } = config;
  const { zone } = config;
  // TODO: consider validation of DB capability and schema.
  const commodityGuid = makeGuid();
  createCommodityRow({ db, guid: commodityGuid, commodity });
  const { kit, purses, sealer, payments, mintInfo } = makeIssuerKitForCommodity(
    { db, commodityGuid, makeGuid, nowMs, zone },
  );
  return harden({
    ...kit,
    commodityGuid,
    purses,
    payments,
    mintInfo,
    sealer,
  }) as IssuerKitWithPurseGuids;
};

/**
 * Open an existing commodity by GUID and return the kit plus account access.
 *
 * Like `createIssuerKit`, returns separate facets for POLA. Unlike `createIssuerKit`,
 * this does not return a `sealer` since opening an existing commodity does not grant
 * the authority to create new sealed tokens for its purses.
 *
 * @see createIssuerKit for facet separation rationale
 */
export const openIssuerKit = (
  config: OpenIssuerConfig,
): IssuerKitForCommodity => {
  const { db, commodityGuid, makeGuid, nowMs, zone } = config;
  // TODO: consider validation of DB capability and schema.
  // TODO: verify commodity record matches expected issuer/brand metadata.
  // TODO: add a commodity-vs-currency option (namespace, fraction defaults, and naming rules).
  const {
    purses: _purses,
    sealer: _sealer,
    ...opened
  } = makeIssuerKitForCommodity({ db, commodityGuid, makeGuid, nowMs, zone });
  return harden(opened);
};

/**
 * Open the issuer kit of every commodity these books made, as a host must
 * on start before anything kept in `zone` is used: until its commodity's
 * kit is opened, a kept purse or payment has no methods, and a message
 * to it throws. Commodities the books didn't make are left alone.
 *
 * @returns each kit, by commodity guid
 */
export const openIssuerKits = (
  config: Omit<OpenIssuerConfig, 'commodityGuid'>,
): Map<Guid, IssuerKitForCommodity> => {
  const { db } = config;
  const rows = db
    .prepare<[], { guid: Guid }>('SELECT guid FROM commodities ORDER BY guid')
    .all();
  const madeHere = db.prepare<[Guid], { guid: Guid }>(
    'SELECT guid FROM accounts WHERE guid = ?',
  );
  const kits = new Map<Guid, IssuerKitForCommodity>();
  for (const { guid } of rows) {
    if (!madeHere.get(balanceAccountGuidOf(guid))) continue;
    kits.set(guid, openIssuerKit(harden({ ...config, commodityGuid: guid })));
  }
  return kits;
};
