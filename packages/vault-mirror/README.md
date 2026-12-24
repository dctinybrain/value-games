# vault-mirror

Mirror an Obsidian vault, from a phone, into a file tree on another machine, edit by edit. Each edit goes as a patch in endo's [hashline](https://github.com/endojs/endo-but-for-bots/blob/llm/designs/cli-edit-verb.md) format: every line carries a hash, so a patch applies only to the lines it was made against. A patch the mirror refuses (it drifted, or the plugin just started) is followed by the whole file. Story 1 of [vattr97#87](https://github.com/dckc/vattr97/issues/87).

The mirror applies patches with endo's own `applyEditPatch`, [vendored](vendor/README.md); the plugin makes them without SES or any `@endo` package, as Obsidian runs it.

## The mirror

```sh
yarn build
node src/server.js ~/vault-mirror/vault --host 127.0.0.1 --port 8857
```

Or `make serve`, to run it as a systemd user service, restarted when it stops, and `make tailscale` to serve it to the tailnet over HTTPS. It listens on loopback only, so tailscale going down and up doesn't touch it.

It writes only under that directory, and never a name starting with `.` (such as `.git`, at any depth), or a file or folder named `HEAD`, in any case. Even so, a folder of the replica could still pass for a bare git repository, so on the mirror's machine set `git config --global safe.bareRepository explicit`. Deleting a folder in the vault deletes it on the mirror with all in it, dot-files included. Its key is kept beside the directory, in `.vault.vault-mirror-key`; the plugin URL is `https://HOST:PORT/#` and the key, and the plugin sends the key in each request's `Authorization` header, which the mirror checks before it reads the body. A mirror and plugin from before this change don't understand each other: update both.

## The plugin

```sh
yarn build
```

Copy `dist/vault-mirror/` into the vault's `.obsidian/plugins/`, enable **Vault mirror**, and paste the mirror's URL into its settings. Or, from Termux on the phone, let the mirror's [Makefile](termux.mk) do it, fetching the key over ssh:

```sh
curl -fsSo Makefile https://$host:8857/Makefile
make obsm.key install name=$name
```

On start, it sends each file whose hash the mirror lacks; after that, each change, 1.5 seconds after it stops. It keeps deletes and renames, saved with its settings, until the mirror takes them. While the mirror is unreachable (the phone is offline, or tailscale is off) or can't take a request just now (a 5xx, such as a full disk), it retries with backoff, and soon after the app comes back to the foreground. A delete or rename that still gets a 5xx a day after its first, and has had at least three, is dropped, with a notice, so it can't hold up the rest; files still go while it waits. A request the mirror refuses (a 4xx, such as a file over about 48 MB) is dropped, and named in a notice; the other files still go. A wrong key (a 401 or 403) gets one notice, and no retries until the URL in settings changes. It never deletes from the mirror what the vault lacks, except as the vault deletes or renames. What the mirror has and the vault lacks (left by a delete or rename the mirror never took) is named in the notice at the end of each resync, for you to remove.

## Tests

```sh
yarn test
```

The plugin test runs the bundled plugin over a fake Obsidian against a mirror in a temp dir; endo's own `applyEditPatch` checks every patch.
