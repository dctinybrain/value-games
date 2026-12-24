# session-ext

A browser extension that hands a site's session to a toybox app, so the app can read that site on your behalf without your password. A session is revocable, and it expires anyway. It follows [deleg8](https://github.com/dckc/deleg8), but works for many sites. The design and its open issues are in [issue #67: an extension to delegate session access to toybox WebApps](https://github.com/oros-ai/value-games/issues/67).

## How it goes

1. **The app proposes a site.** Its page gives you a _proposal link_: the app's session endpoint, and a fragment naming the site, the cookies to read there, and the key to a door that can only write the session (toybox's [examples/session-keeper.js](../toybox/examples/session-keeper.js)). Beside the link, the page shows a robot's face drawn from the whole proposal.
2. **You accept it.** In the extension's Proposals page, paste the link, check that the face matches the app's, and review what it reads and where it sends it. The review names the two hosts, the site's and the app's, and says for each whether Accept asks the browser for it or the browser already grants it; when it asks, the browser's prompt names them. A site that sets its cookies for a parent of its host (domain=diigo.com, for www.diigo.com) proposes that domain too, since the browser hands an extension a cookie only with access to the cookie's domain; Accept then asks for the domain and its subdomains (`*.diigo.com`), and the review says so. Still, only the cookies the proposal names are read.
3. **You log in to the site, then click Send** in the toolbar popup. The extension reads the named cookies (HttpOnly ones too) and posts them to the app, which stores them where its WebApps send them from, and answers with a summary that leaves out the values.

The extension keeps only the accepted proposals, in `chrome.storage.local`, which is not encrypted. For keys to doors that can only write, that's acceptable. It never stores a session.

## Take it back

Click **Drop** beside the proposal in the Proposals page. The extension gives up access to the site, then tells the app to close its door, then gives up access to the app; it keeps any host another proposal still needs. The app also deletes the session it stored. Revoking on the app's page does the same at the app's end.

If the app can't be reached, the extension says so, and the app still holds the session: log out of the site, which ends that session for whoever holds it.

## Load it

In Chrome or Brave, open `chrome://extensions`, turn on developer mode, click "Load unpacked", and pick this directory. Loaded from a new path, it's a new extension, so you'll need to paste the proposals again.

## Try it

The first app to propose sites, diigo-cache, is on the `dmfin` branch, not this one: nothing here serves a proposal link or draws the app's face. To try the extension alone, listen where a proposal will send the session:

```sh
nc -l 127.0.0.1 8788
```

(Some `nc`s want `nc -l -p 8788`.) Then build a link by hand, with any key of 16 or more letters and digits, and paste it into the Proposals page. This one asks for GitHub's session cookie:

```
http://127.0.0.1:8788/api/session#key=0123456789abcdef0123456789abcdef&site=https%3A%2F%2Fgithub.com%2F&label=GitHub&cookie=user_session
```

Log in to GitHub, and click Send github.com (GitHub) in the popup: `nc` prints the POST, your session in it. Since `nc` doesn't answer, the popup reports a failure after 10 seconds. Log out of GitHub when you're done, to end the session you printed.

## Code

[proposal.js](proposal.js) holds the logic and no authority: it doesn't touch `chrome.*`, `fetch`, or the clock. [popup.js](popup.js) and [options.js](options.js) hold those, and use each for one thing. [hashicon.js](hashicon.js) draws the face, from text that toybox's session keeper makes the same way. From the repository's root:

```sh
yarn workspace @vattr/session-ext test
```
