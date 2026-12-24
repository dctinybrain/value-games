import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accepting,
  answer,
  dropSteps,
  cookiesFor,
  originsFreed,
  originsOf,
  parseProposal,
  proposalId,
  refusal,
  report,
  review,
  revokeRequest,
  setRequest,
  siteName,
  withProposal,
} from './proposal.js';

const KEY = '0123456789abcdef0123456789abcdef';
const link = (
  fragment = `key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=Example&cookie=sid&cookie=csrf`,
) => `http://127.0.0.1:8788/api/session#${fragment}`;

const p = parseProposal(` ${link()}\n`);

test('a proposal link names the endpoint, key, site, cookies, and label', () => {
  assert.deepEqual(p, {
    endpoint: 'http://127.0.0.1:8788/api/session',
    key: KEY,
    site: 'https://www.example/',
    cookies: ['sid', 'csrf'],
    label: 'Example',
  });
});

test('refuses a link it cannot use, naming parts but not the key', () => {
  const bad = [
    ['{', /^Error: link: not a URL$/],
    [
      `http://evil.example/api#key=${KEY}`,
      /^Error: link: https, or http on loopback$/,
    ],
    [
      `http://[::1]:8788/api#key=${KEY}`,
      /^Error: link: https, or http on loopback$/,
    ],
    [
      link('site=https%3A%2F%2Fwww.example%2F&label=E&cookie=sid'),
      /^Error: key: missing or malformed$/,
    ],
    [
      link(`key=${KEY}&site=http%3A%2F%2Fwww.example%2F&label=E&cookie=sid`),
      /^Error: site: https, or http on loopback$/,
    ],
    [
      link(`key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=E`),
      /^Error: cookie: name one at least$/,
    ],
    [
      link(`key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=E&cookie=a%3Bb`),
      /^Error: cookie: each must be a cookie name$/,
    ],
    [
      link(
        `key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=E&cookie=a&cookie=a`,
      ),
      /^Error: cookie: a name is repeated$/,
    ],
    [
      link(`key=${KEY}&site=https%3A%2F%2Fwww.example%2F&cookie=a`),
      /^Error: label:/,
    ],
    ...[
      'a%0Ab',
      'a%E2%80%AEb',
      'a%E2%80%8Bb',
      'a%07b',
      'a%E2%80%A8b',
      'a%E2%80%A9b',
      'a%C2%A0b',
      'a%EE%80%80b',
    ].map(label => [
      link(
        `key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=${label}&cookie=a`,
      ),
      /^Error: label: 64 characters at most; no control, format, private-use, or separator characters but space$/,
    ]),
  ];
  for (const [text, why] of bad) {
    assert.throws(
      () => parseProposal(/** @type {string} */ (text)),
      /** @type {RegExp} */ (why),
    );
    try {
      parseProposal(/** @type {string} */ (text));
    } catch (err) {
      assert.doesNotMatch(String(err), new RegExp(KEY));
    }
  }
});

test('asks for the site and the app, by host', () => {
  assert.deepEqual(originsOf(p), [
    'https://www.example/*',
    'http://127.0.0.1/*',
  ]);
});

test("names the cookies' domain, if it's a parent of the site's host", () => {
  const link = (/** @type {string} */ more) =>
    `http://127.0.0.1:8788/api/session#key=${'k'.repeat(32)}&site=https%3A%2F%2Fwww.diigo.com%2F&label=diigo&cookie=sid${more}`;
  const q = parseProposal(link('&domain=diigo.com'));
  assert.equal(q.domain, 'diigo.com');
  assert.deepEqual(originsOf(q), [
    'https://*.diigo.com/*',
    'http://127.0.0.1/*',
  ]);
  assert.equal(parseProposal(link('')).domain, undefined);
  for (const domain of ['com', 'other.com', 'igo.com'])
    assert.throws(
      () => parseProposal(link(`&domain=${domain}`)),
      /domain:/,
      domain,
    );
});

test('names a site by its host, ahead of the label the app chose', () => {
  assert.equal(siteName(p), 'www.example (Example)');
  assert.equal(
    siteName({ ...p, site: 'http://localhost:8080/', label: 'A b' }),
    'localhost:8080 (A b)',
  );
});

test('the review says what is read and where it goes, and what a replacement adds', () => {
  assert.deepEqual(review(p, []), [
    'www.example (Example): after you log in, read the cookies sid, csrf for https://www.example/',
    'and send them to http://127.0.0.1:8788/api/session',
    'read cookies at https://www.example/*: Accept asks the browser',
    'post to http://127.0.0.1/*: Accept asks the browser',
  ]);
  assert.equal(
    review({ ...p, domain: 'example' }, [])[2],
    'read cookies at https://*.example/*: Accept asks the browser',
  );
  assert.deepEqual(review(p, [], ['http://127.0.0.1/*']).slice(2), [
    'read cookies at https://www.example/*: Accept asks the browser',
    "post to http://127.0.0.1/*: already granted, so the browser won't ask",
  ]);
  const one = { ...p, cookies: ['sid'] };
  assert.deepEqual(
    review(p, [one]).at(-1),
    'replaces the accepted proposal, and adds csrf',
  );
  assert.deepEqual(review(one, [p]).at(-1), 'replaces the accepted proposal');
});

test('one proposal per endpoint and site; dropping one frees only the hosts no other needs', () => {
  const other = { ...p, site: 'https://other.example/', key: 'k'.repeat(32) };
  const both = withProposal(withProposal([], p), other);
  assert.deepEqual(both.map(proposalId), [proposalId(p), proposalId(other)]);
  const again = withProposal(both, { ...p, key: 'n'.repeat(32) });
  assert.equal(again.length, 2);
  assert.equal(again.at(-1)?.key, 'n'.repeat(32));
  assert.deepEqual(originsFreed(p, [other]), ['https://www.example/*']);
  assert.deepEqual(originsFreed(p, []), [
    'https://www.example/*',
    'http://127.0.0.1/*',
  ]);
});

test("dropping gives up the site's hosts before telling the app, and the app's host after", () => {
  const other = { ...p, site: 'https://other.example/', key: 'k'.repeat(32) };
  assert.deepEqual(dropSteps(p, []), {
    before: ['https://www.example/*'],
    after: ['http://127.0.0.1/*'],
  });
  assert.deepEqual(dropSteps(p, [other]), {
    before: ['https://www.example/*'],
    after: [],
  });
  const same = parseProposal(
    `https://www.example/api/session#key=${KEY}&site=https%3A%2F%2Fwww.example%2F&label=E&cookie=sid`,
  );
  assert.deepEqual(dropSteps(same, []), {
    before: [],
    after: ['https://www.example/*'],
  });
});

test('a replacement gives up the hosts only the old proposal needed, and closes its door', () => {
  const other = { ...p, site: 'https://other.example/', key: 'k'.repeat(32) };
  assert.deepEqual(accepting([other], p), { next: [other, p], freed: [] });
  const wider = { ...p, domain: 'example', key: 'n'.repeat(32) };
  assert.deepEqual(accepting([other, p], wider), {
    next: [other, wider],
    freed: ['https://www.example/*'],
    orphan: p,
  });
  assert.deepEqual(accepting([p], { ...p, cookies: ['sid'] }), {
    next: [{ ...p, cookies: ['sid'] }],
    freed: [],
  });
});

test('reads only the cookies named, and refuses to send without each', () => {
  const found = [
    { name: 'sid', value: 's1' },
    { name: 'tracking', value: 't' },
    { name: 'csrf', value: '' },
  ];
  const got = cookiesFor(p, found);
  assert.deepEqual(got, { sid: 's1' });
  assert.equal(refusal(p, got), 'no csrf cookie: log in to Example first');
  assert.equal(refusal(p, { sid: 's', csrf: 'c' }), undefined);
});

test('the hand-off is a POST of key, cookies, and time; dropping posts a revoke', () => {
  assert.deepEqual(
    setRequest(p, { sid: 's', csrf: 'c' }, '2026-11-17T15:00:00.000Z'),
    {
      url: 'http://127.0.0.1:8788/api/session',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          key: KEY,
          op: 'set',
          cookies: { sid: 's', csrf: 'c' },
          at: '2026-11-17T15:00:00.000Z',
        }),
      },
    },
  );
  assert.equal(JSON.parse(revokeRequest(p).init.body).op, 'revoke');
});

test("reports the app's summary, or why it failed", () => {
  assert.equal(
    report(p, 200, { ok: true, summary: 'Example session stored; 3 new' }),
    'Example session stored; 3 new',
  );
  assert.equal(
    report(p, 502, { ok: false, stored: true, error: '403 on x' }),
    'Example: sent the session, but then: 403 on x',
  );
  assert.equal(
    report(p, 403, { ok: false, error: 'not an open session key' }),
    'Example: failed (HTTP 403): not an open session key',
  );
  for (const body of [null, undefined, 3, ['x']])
    assert.equal(
      report(p, 200, answer(body)),
      'Example: failed (HTTP 200): not a JSON object',
    );
});
