/**
 * @file powerless: no chrome.*, no fetch, no clock. What a proposal says,
 * what to read for it, what to send, and how to say what happened without
 * saying a cookie's value or a key. The edges (popup.js, options.js) hold
 * the authority and pass in what's needed. See vattr97#67.
 *
 * A proposal is a link from a toybox app (toybox's
 * examples/session-keeper.js makes one): the app's session endpoint, then
 * a fragment naming the door's key, the site to read cookies from, the
 * cookies, a label, and, if the site sets its cookies for a parent of its
 * host, that domain.
 *
 *     http://127.0.0.1:8788/api/session#key=...&site=https%3A%2F%2Fwww.example%2F&label=Example&domain=example&cookie=sid
 */

/**
 * @typedef {object} Proposal
 * @property {string} endpoint where to send the session (the link without its fragment)
 * @property {string} key the door's key: whoever holds it can set the session
 * @property {string} site the URL whose cookies to read
 * @property {string[]} cookies their names
 * @property {string} label how to name the site
 * @property {string} [domain] the domain the site sets the cookies for, if
 *   it's a parent of the site's host: a browser hands an extension a
 *   cookie only with access to the cookie's domain
 */

/** A cookie name: an HTTP token. */
const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
/** A door's key: a swiss number. */
const KEY = /^[0-9A-Za-z_-]{16,128}$/;
/** Loopback hosts the manifest's optional_host_permissions name, so only these. */
const LOOPBACK = ['127.0.0.1', 'localhost'];
/**
 * A label: no control, format, private-use, or lone surrogate
 * characters, and no separators but space, so no line breaks and no
 * bidi overrides to disguise what it names.
 */
const LABEL = /^(?:[^\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Z}]| ){1,64}$/u;

/**
 * Can a site at `host` set cookies for `domain`: is the host a name, not
 * an IP address, and the domain that name or a parent of it, more than a
 * top-level name? (Short of the public suffix list: `co.uk` passes.)
 *
 * @param {string} host
 * @param {string} domain
 */
const cookieDomain = (host, domain) =>
  !/^[\d.]+$|^\[/.test(host) &&
  /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) &&
  (host === domain || host.endsWith(`.${domain}`));

/**
 * `text` as a URL, if it's https, or http on loopback; errors name `part`.
 *
 * @param {string} text
 * @param {string} part
 */
const secureURL = (text, part) => {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw Error(`${part}: not a URL`);
  }
  const ok =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && LOOPBACK.includes(url.hostname));
  if (!ok) throw Error(`${part}: https, or http on loopback`);
  if (url.username || url.password)
    throw Error(`${part}: no credentials in it`);
  return url;
};

/**
 * The proposal a pasted link makes. Errors name parts, never the key.
 *
 * @param {string} text
 * @returns {Proposal}
 */
export const parseProposal = text => {
  const link = secureURL(text.trim(), 'link');
  const params = new URLSearchParams(link.hash.slice(1));
  link.hash = '';
  const key = params.get('key') ?? '';
  if (!KEY.test(key)) throw Error('key: missing or malformed');
  const site = secureURL(params.get('site') ?? '', 'site');
  site.hash = '';
  const label = params.get('label') ?? '';
  if (!LABEL.test(label))
    throw Error(
      'label: 64 characters at most; no control, format, private-use, or separator characters but space',
    );
  const cookies = params.getAll('cookie');
  if (cookies.length === 0) throw Error('cookie: name one at least');
  for (const name of cookies)
    if (!COOKIE_NAME.test(name))
      throw Error('cookie: each must be a cookie name');
  if (new Set(cookies).size !== cookies.length)
    throw Error('cookie: a name is repeated');
  const domain = params.get('domain') ?? undefined;
  if (domain !== undefined && !cookieDomain(site.hostname, domain))
    throw Error("domain: the site's host or a parent of it, with a dot");
  return {
    endpoint: link.href,
    key,
    site: site.href,
    cookies,
    label,
    ...(domain === undefined ? {} : { domain }),
  };
};

/**
 * How to name `p`'s site to the user: its host and any port, which the browser vouches
 * for, ahead of the label, which the app chose.
 *
 * @param {Proposal} p
 */
export const siteName = p => `${new URL(p.site).host} (${p.label})`;

/** One proposal per app endpoint and site: a new one replaces it. @param {Proposal} p */
export const proposalId = p => `${p.endpoint} ${p.site}`;

/** The host permissions `p` needs, by use. @param {Proposal} p */
const hostsOf = p => {
  const site = new URL(p.site);
  const app = new URL(p.endpoint);
  return {
    site: `${site.protocol}//${p.domain === undefined ? site.hostname : `*.${p.domain}`}/*`,
    app: `${app.protocol}//${app.hostname}/*`,
  };
};

/**
 * The host permissions a proposal needs: to read the site's cookies, and
 * to post to the app's endpoint. A pattern names a host, not a port. If
 * the proposal names a domain, the site's pattern is that domain and its
 * subdomains; still, only the cookies named are read.
 *
 * @param {Proposal} p
 */
export const originsOf = p => [...new Set(Object.values(hostsOf(p)))];

/**
 * What to show before Accept, line by line: what will be read, where it
 * goes, which hosts the browser will be asked for (or already grants,
 * so it won't ask), and how it differs from what was accepted for the
 * same site.
 *
 * @param {Proposal} p
 * @param {Proposal[]} accepted
 * @param {string[]} granted those of originsOf(p) the browser already grants
 */
export const review = (p, accepted, granted = []) => {
  const hosts = hostsOf(p);
  /** @param {string} origin */
  const asked = origin =>
    granted.includes(origin)
      ? "already granted, so the browser won't ask"
      : 'Accept asks the browser';
  const lines = [
    `${siteName(p)}: after you log in, read the cookie${p.cookies.length > 1 ? 's' : ''} ${p.cookies.join(', ')} for ${p.site}`,
    `and send ${p.cookies.length > 1 ? 'them' : 'it'} to ${p.endpoint}`,
    `read cookies at ${hosts.site}: ${asked(hosts.site)}`,
    `post to ${hosts.app}: ${asked(hosts.app)}`,
  ];
  const was = accepted.find(a => proposalId(a) === proposalId(p));
  if (was) {
    const added = p.cookies.filter(c => !was.cookies.includes(c));
    lines.push(
      added.length
        ? `replaces the accepted proposal, and adds ${added.join(', ')}`
        : 'replaces the accepted proposal',
    );
  }
  return lines;
};

/**
 * `accepted`, with `p` in place of any proposal for the same endpoint and
 * site.
 *
 * @param {Proposal[]} accepted
 * @param {Proposal} p
 */
export const withProposal = (accepted, p) => [
  ...accepted.filter(a => proposalId(a) !== proposalId(p)),
  p,
];

/**
 * The host permissions to give up when `dropped` goes: those no
 * remaining proposal needs.
 *
 * @param {Proposal} dropped
 * @param {Proposal[]} remaining
 */
export const originsFreed = (dropped, remaining) => {
  const kept = new Set(remaining.flatMap(originsOf));
  return originsOf(dropped).filter(o => !kept.has(o));
};

/**
 * The host permissions to give up when `dropped` goes, in two steps:
 * `before` telling the app, the hosts whose cookies it read; `after`,
 * the app's host, without which the revoke would go out under CORS,
 * whose preflight the app doesn't answer.
 *
 * @param {Proposal} dropped
 * @param {Proposal[]} remaining
 */
export const dropSteps = (dropped, remaining) => {
  const freed = originsFreed(dropped, remaining);
  const { app } = hostsOf(dropped);
  return {
    before: freed.filter(o => o !== app),
    after: freed.filter(o => o === app),
  };
};

/**
 * What accepting `p` changes: the proposals to keep; the hosts only the
 * proposal it replaces needed, to give up; and that proposal, if its
 * door (another key) is to be closed.
 *
 * @param {Proposal[]} accepted
 * @param {Proposal} p
 * @returns {{ next: Proposal[], freed: string[], orphan?: Proposal }}
 */
export const accepting = (accepted, p) => {
  const next = withProposal(accepted, p);
  const was = accepted.find(a => proposalId(a) === proposalId(p));
  if (!was) return { next, freed: [] };
  const freed = originsFreed(was, next);
  return was.key === p.key ? { next, freed } : { next, freed, orphan: was };
};

/**
 * The cookies for `p`, by name, from chrome.cookies.getAll results for
 * each of its names; only those, and only with a value.
 *
 * @param {Proposal} p
 * @param {{ name: string, value: string }[]} found
 * @returns {Record<string, string>}
 */
export const cookiesFor = (p, found) => {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of p.cookies) {
    const value = found.find(c => c.name === name)?.value;
    if (value) out[name] = value;
  }
  return out;
};

/**
 * Why not to send, if so: a cookie is missing, so there's no session.
 *
 * @param {Proposal} p
 * @param {Record<string, string>} cookies
 * @returns {string | undefined}
 */
export const refusal = (p, cookies) => {
  const missing = p.cookies.filter(name => !(name in cookies));
  if (missing.length === 0) return undefined;
  return `no ${missing.join(', ')} cookie: log in to ${p.label} first`;
};

/**
 * The POST that hands the app the session.
 *
 * @param {Proposal} p
 * @param {Record<string, string>} cookies
 * @param {string} at now, ISO 8601: a vat has no clock
 */
export const setRequest = (p, cookies, at) => ({
  url: p.endpoint,
  init: {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: p.key, op: 'set', cookies, at }),
  },
});

/**
 * The POST that closes the door, at the app's end.
 *
 * @param {Proposal} p
 */
export const revokeRequest = p => ({
  url: p.endpoint,
  init: {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: p.key, op: 'revoke' }),
  },
});

/**
 * An app's JSON answer, as report takes it: a record, or else an error
 * saying it wasn't one.
 *
 * @param {unknown} value
 * @returns {{ ok?: boolean, summary?: string, stored?: boolean, error?: string }}
 */
export const answer = value =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : { error: 'not a JSON object' };

/**
 * A one-line report of what the app answered.
 *
 * @param {Proposal} p
 * @param {number} status
 * @param {{ ok?: boolean, summary?: string, stored?: boolean, error?: string }} body
 */
export const report = (p, status, body) => {
  if (body.ok) return body.summary ?? `${p.label}: done`;
  const why = body.error ?? 'no reason given';
  return body.stored
    ? `${p.label}: sent the session, but then: ${why}`
    : `${p.label}: failed (HTTP ${status}): ${why}`;
};
