# Plugins

A plugin is a directory with `plugin.json` and a host file. Atrium loads the host, calls `activate`, and the host registers whatever UI it needs. Unload calls `deactivate`, then throws away what `activate` registered.

The overlay has a plugin list (name, version, on/off). Turning one on loads it now. Turning it off unloads it now. You do not have to restart.

## Layout

```
my-plugin/
  plugin.json
  host.js
  ui/index.html      optional
  package.json       optional, only if you have npm deps
```

`plugin.json`:

```json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "0.1.0",
  "host": "host.js",
  "repository": "owner/repo",
  "permissions": ["ui:dock"],
  "data_policy": {
    "egress": "none",
    "persistence": "none",
    "local_derived_signals": "none"
  }
}
```

`id` must match `[a-z0-9-]+`. `host` is the file Atrium requires. `version` is required. `repository` (`owner/repo` or GitHub URL) enables in-app GitHub Release update checks.

### Permissions & `data_policy`

Every plugin must declare both `permissions` and a complete `data_policy` block (omitting `data_policy` or any of its three keys fails validation with a `Manifest Error`):

- `data_policy.egress`: `"none"` or a non-empty array of allowed hostnames/IPs (e.g. `["discord.com", "127.0.0.1"]`).
- `data_policy.persistence`: `"none"`, `"profile"`, or `"filesystem"`.
- `data_policy.local_derived_signals`: `"none"` or a non-empty array of derived local signals (required when using `telemetry:game-activity`).

**Standard permissions**: `ui:dock`, `ui:overlay`, `ui:action`, `ui:notifications`, `telemetry:frame-stats`, `storage`.

**Protected permissions** (require explicit user consent on install/first enable and on permission escalation during updates):
- `telemetry:game-activity`: downscaled 18×36 game screen activity/brightness telemetry. Combining this with non-`"none"` `egress` triggers a **Critical Air-Gap Warning** requiring explicit secondary acknowledgment.
- `process:external-app`: spawning external processes or daemons (`createExternalPane` / external dock contributions).
- `secrets:keyring`: Atrium secret files and `libsecret` keyring lookups.
- `shell:control`: controlling overlay mode, OSK, upscaling, pacing, or ScreenCast.
- `input:game-touch`: receiving passive touchscreen taps on a visible surface in Game Mode via an isolated virtual seat.
- `webview:persistent-session`: loading web origins in a persistent cookie/storage profile (requires `persistence: "filesystem"` and non-`"none"` `egress`).
- `surface:background-alive`: keeping a surface active for background media while hidden.

**Permission signatures & affected-only reconciliation:** On approval or install, Atrium stores `approvedSignature` (covering the plugin's protected permissions, egress, derived signals, and the Atrium `PERMISSIONS` registry snapshot). If Atrium later adds new capabilities that an existing plugin does not request or touch, those unused capabilities are automatically recorded in `deniedPermissions` and `approvedSignature` advances silently without re-prompting. Re-consent is only triggered when a plugin requests new protected permissions, expands `egress`, introduces a new air-gap risk, or uses a permission whose tier escalated.

Scaffold a new plugin with explicit defaults and a `_reference_capabilities` catalog via:

```bash
npx atrium-dev create plugin my-plugin [--dir /path/to/parent]
```

`host.js` exports `activate` and `deactivate`:

```js
'use strict';

async function activate(ctx) {
  await ctx.registerContribution({
    id: 'main',
    label: 'My Plugin',
    sortKey: 100,
    content: { kind: 'servo', entry: 'ui/index.html' },
  });
}

async function deactivate(ctx) {
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = { activate, deactivate };
```

HTML entries are served as `lotus-resource://localhost/plugins/<id>/...`. Paths in `entry` are relative to the plugin directory.

## What you can register

`registerContribution` adds a dock tab. `content.kind` is `servo` (an HTML entry) or `external` (a command Atrium nests in the pane). The shell places the pane. You do not pass coordinates. The handle has `dispose`, `update`, and `focus`.

`registerGameOverlay` is a surface drawn over the game. You give it an HTML `entry`, an anchor, and a size. `setShown` hides or shows it. `setRestSize` changes the rest size.

`registerAction` pins a button in the corner socket. Keep it small. The socket only shows a few.

`ctx.storage` is the plugin's saved settings. `ctx.ipc` is messages to and from that plugin's pages. `ctx.subscribe` listens for shell events. Pad and controller input is not one of those events. Plugins do not get the gamepad.

If `activate` throws, Atrium drops that plugin's buttons and disposes what it registered.

## Runtime Isolation (Third-Party Plugins)

Third-party plugins never execute on Atrium's main compositor thread and never receive raw references to `shell` or `win`. Instead, Atrium runs them in one of two isolated modes over an RPC Arbitrator bridge:

- **`sandbox` (default when `bwrap` + `node` are available)**: Spawns the plugin inside a `bubblewrap` OS sandbox with a synthetic minimal root (`/usr` + symlinks, no host `/etc` when air-gapped), `--clearenv` (scrubbed `GITHUB_TOKEN`/D-Bus/session env), `--tmpfs /run` (sealing `/run/user/$UID` Wayland/PipeWire/D-Bus/Discord sockets), `--tmpfs /tmp`, read-only plugin directory (`--ro-bind`), `--unshare-net`/`--unshare-pid`/`--unshare-ipc`/`--unshare-uts` when `data_policy.egress === "none"`, and Node `--experimental-permission` blocking `child_process`, `worker`, and native `.node` addons across all bundled `node_modules`. Writable persistence is mounted at `~/.local/share/atrium/plugin-data/<id>` only when `data_policy.persistence === "filesystem"`.
- **`worker` (`worker_threads` fallback)**: Runs off the main thread with a scrubbed `env`, 128 MB V8 heap limit (`maxOldGenerationSizeMb: 128`), `process.dlopen` blocked, `fetch`/`WebSocket` removed when `egress === "none"`, `child_process`/`worker_threads`/`net`/`http` blocked in `Module._load`, and `fs`/`fs/promises` jailed to read-only `pluginDir` (rejecting `/run`, `/tmp`, `/etc`, and host `$HOME`).

Isolated plugins use `ctx.shellControl` (`setMode`, `toggleOsk`, `applyOsk`, `dispatchAction`) when granted `shell:control`, rather than touching `ctx.shell` directly.

## Where plugins live

Bundled plugins ship inside `~/.local/share/atrium/plugins`: `perf-hud`, `scaling-sharpening`, `static-crosshair`, `notifications`, `screencast-picker`, and `atrium-buddy`.

Anything you install goes to `~/.config/lotus-atrium/plugins/<id>` and gets a `.atrium-user-plugin` file. That file is the only reason a user copy wins over a bundled plugin with the same id. A leftover copy in config without that marker is ignored.

## Install and remove

From an installed Atrium (`atrium` on `PATH`):

```bash
atrium --install-plugin /path/to/plugin
atrium --install-plugin /path/to/plugin.zip
atrium --install-plugin owner/repo
atrium --install-plugin https://github.com/owner/repo
atrium --remove-plugin my-plugin
```

A directory is copied as-is (`.git` is skipped). A zip or GitHub release archive is unpacked and validated (`..` and absolute paths inside the zip are rejected). You can also install directly from the in-app **Settings → Plugins** drawer via first-party quick-add buttons or the GitHub URL field without restarting Atrium. The installed tree is what the running shell loads, so if you edit a checkout, install again or you are still running the old copy.

From an Atrium git checkout the same commands exist on the dev CLI:

```bash
npx atrium-dev create plugin <id> [--dir path]
npx atrium-dev install plugin <dir|zip|github-url> [--yes]
npx atrium-dev remove plugin <id>
npx atrium-dev pack plugin <dir> [--out file.zip]
```

`pack plugin` runs `npm install --omit=dev` when there is a `package.json`. If it finds any `.node` file under `node_modules` (including scoped and nested ones), it runs `npm rebuild` and writes `engines.modules` and `engines.node` into `plugin.json`. Atrium checks `engines.modules` against `process.versions.modules` before it loads the host, so a mismatched addon never gets to `dlopen`.

The zip is what you ship. Players should not need npm. Ghostty is not part of that zip. Atrium downloads that AppImage itself when a plugin asks for it.

## Dev CLI

`npx atrium-dev` is for working in the repo. Steam still launches `atrium` / `./bin/atrium`.

```
npx atrium-dev run [-- args]     launch the shell
npx atrium-dev test              node --test test/*.test.js
npx atrium-dev create plugin <id> [--dir path]
npx atrium-dev pack plugin <dir> [--out zip]
npx atrium-dev install plugin <dir|zip|github-url> [--yes]
npx atrium-dev remove plugin <id>
npx atrium-dev build             SEA directory (atrium-host + .node)
npx atrium-dev installer         self-extracting installer
```
