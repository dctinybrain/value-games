import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { proposalIcon, proposalText } from './hashicon.js';
import { parseProposal } from './proposal.js';

/** A document whose elements are plain records, to compare pictures. */
const doc = {
  /** @param {string} _ns @param {string} name */
  createElementNS: (_ns, name) => {
    /** @type {{ name: string, attrs: Record<string, string>, kids: unknown[] }} */
    const node = { name, attrs: {}, kids: [] };
    return {
      node,
      /** @param {string} k @param {string} v */
      setAttribute: (k, v) => {
        node.attrs[k] = v;
      },
      /** @param {...{ node: unknown }} kids */
      append: (...kids) => node.kids.push(...kids.map(k => k.node)),
    };
  },
};

/** @param {import('./proposal.js').Proposal} p */
const picture = async p => (await proposalIcon(doc, webcrypto.subtle, p)).node;

const KEY = '0123456789abcdef0123456789abcdef';
const p = parseProposal(
  `http://127.0.0.1:8788/api/session#key=${KEY}&site=https%3A%2F%2Fwww.diigo.com%2F&label=diigo&domain=diigo.com&cookie=sid&cookie=csrf`,
);

test('the picture is of the whole proposal: another endpoint draws another', async () => {
  const same = await picture({ ...p, cookies: ['csrf', 'sid'] });
  assert.deepEqual(same, await picture(p));
  for (const other of [
    { endpoint: 'https://attacker.example/api/session' },
    { site: 'https://diigo.com/' },
    { domain: 'www.diigo.com' },
    { cookies: ['sid'] },
    { label: 'Diigo' },
    { key: 'k'.repeat(32) },
  ])
    assert.notEqual(
      proposalText({ ...p, ...other }),
      proposalText(p),
      Object.keys(other)[0],
    );
  assert.notDeepEqual(
    await picture({ ...p, endpoint: 'https://attacker.example/api/session' }),
    await picture(p),
  );
});
