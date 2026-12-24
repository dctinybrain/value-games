/**
 * @file the edge for proposals: holds chrome.permissions, chrome.storage,
 * and fetch (to tell an app its door is dropped); proposal.js decides what
 * each means. Keys are kept, never shown: a hashicon of each proposal
 * stands in, to match against the one on the app's page.
 */
import { proposalIcon } from './hashicon.js';
import {
  accepting,
  answer,
  dropSteps,
  originsOf,
  parseProposal,
  proposalId,
  report,
  review,
  revokeRequest,
  siteName,
} from './proposal.js';

/** @typedef {import('./proposal.js').Proposal} Proposal */

const $ = (/** @type {string} */ id) =>
  /** @type {HTMLElement} */ (document.getElementById(id));
const say = (/** @type {string} */ text, failed = false) => {
  $('msg').textContent = text;
  $('msg').className = failed ? 'failed' : 'muted';
};

/** @returns {Promise<Proposal[]>} */
const accepted = async () =>
  (await chrome.storage.local.get('proposals')).proposals ?? [];
const keep = (/** @type {Proposal[]} */ proposals) =>
  chrome.storage.local.set({ proposals });

/** the proposal under review, between Review and Accept */
/** @type {Proposal | undefined} */
let pending;

const show = async () => {
  const list = $('accepted');
  list.replaceChildren();
  const all = await accepted();
  if (all.length === 0)
    list.append(
      Object.assign(document.createElement('li'), {
        textContent: 'none yet',
        className: 'muted',
      }),
    );
  for (const p of all) {
    const li = document.createElement('li');
    const what = document.createElement('div');
    what.textContent = `${siteName(p)}: ${p.cookies.join(', ')} from ${p.site}, to ${p.endpoint}`;
    what.prepend(await proposalIcon(document, crypto.subtle, p));
    const drop = Object.assign(document.createElement('button'), {
      textContent: 'Drop',
    });
    drop.onclick = () => dropIt(p);
    li.append(what, drop);
    list.append(li);
  }
};

/** how long to wait for an app to answer */
const TIMEOUT_MS = 10_000;

/** tell `p`'s app to close its door; what it said, or that it wasn't told */
const revokeAtApp = async (/** @type {Proposal} */ p) => {
  try {
    const { url, init } = revokeRequest(p);
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return report(
      p,
      res.status,
      answer(await res.json().catch(() => undefined)),
    );
  } catch (err) {
    return `${p.label}: dropped here, but the app wasn't told (${err instanceof Error ? err.message : err}); revoke it on the app's page`;
  }
};

/** forget `p`, give up the site's hosts, tell the app to close its door, then give up the app's host, each if nothing else needs it */
const dropIt = async (/** @type {Proposal} */ p) => {
  const remaining = (await accepted()).filter(
    a => proposalId(a) !== proposalId(p),
  );
  await keep(remaining);
  const { before, after } = dropSteps(p, remaining);
  // the site's cookies go before the app answers, which may take long or never come
  if (before.length) await chrome.permissions.remove({ origins: before });
  await show();
  say(`${p.label}: dropped; telling the app…`);
  const told = await revokeAtApp(p);
  if (after.length) await chrome.permissions.remove({ origins: after });
  say(told);
};

$('review').onclick = async () => {
  const field = /** @type {HTMLInputElement} */ ($('link'));
  try {
    pending = parseProposal(field.value);
  } catch (err) {
    pending = undefined;
    $('proposed').hidden = true;
    say(err instanceof Error ? err.message : String(err), true);
    return;
  }
  field.value = '';
  const p = pending;
  const granted = [];
  for (const origin of originsOf(p))
    if (await chrome.permissions.contains({ origins: [origin] }))
      granted.push(origin);
  const lines = $('lines');
  lines.replaceChildren(
    ...review(p, await accepted(), granted).map(textContent =>
      Object.assign(document.createElement('li'), { textContent }),
    ),
  );
  lines.prepend(await proposalIcon(document, crypto.subtle, p));
  $('proposed').hidden = false;
  say("the picture should match the one beside the link on the app's page");
};

$('cancel').onclick = () => {
  pending = undefined;
  $('proposed').hidden = true;
};

$('accept').onclick = () => {
  const p = pending;
  if (!p) return;
  // first thing in the click: the browser's prompt needs the user's gesture, and names the hosts
  chrome.permissions.request({ origins: originsOf(p) }).then(
    async granted => {
      if (!granted)
        return say('not accepted: the browser did not grant access', true);
      const { next, freed, orphan } = accepting(await accepted(), p);
      await keep(next);
      if (freed.length) await chrome.permissions.remove({ origins: freed });
      pending = undefined;
      $('proposed').hidden = true;
      say(`accepted ${siteName(p)}`);
      await show();
      if (orphan)
        say(
          `accepted ${siteName(p)}; the one it replaced: ${await revokeAtApp(orphan)}`,
        );
    },
    err => say(String(err.message ?? err), true),
  );
};

show();
