# Atrium

Nested Wayland/Xwayland compositor and Steam launch wrapper built with Lotus ([@lotus-gui/core](https://github.com/1Jamie/project-lotus)). The shell, plugins, profile, and Steam/Game Mode wrapper are in this repo. Nest primitives (`createExternalAppPane`, `setGameMode`, host hotkeys) are in Lotus.

most of this project work is currently in the https://github.com/1Jamie/project-lotus/tree/v0.5.0-devel branch as i work towards 0.5.0 of lotus and 0.5.0 of atrium, will be based on release of lotus once the next version of lotus is released. The idea is we seperate the architectural pieces so atrium can be modified and built on top of without having to mess with the rust internals. the presentation, design and UX are all inside atrium while the primatives live inside of lotus like the wayland server. The goal is to leave the compositor composable from node and plugins to be authorable without having to dig into rust.

This is the `0.5.0-devel` prerelease, same line as Lotus `0.5.0-devel`. It is not a stable release.

## Install

Download `atrium-installer-0.5.0-devel-x86_64.AppImage` from the [prerelease](https://github.com/1Jamie/Atrium/releases/tag/v0.5.0-devel). The file is a bash header plus a `tar.xz`. It is not a FUSE AppImage — you run it only to install or uninstall Atrium.

```bash
chmod +x atrium-installer-0.5.0-devel-x86_64.AppImage
./atrium-installer-0.5.0-devel-x86_64.AppImage
```

That extracts into `~/.local/share/atrium`. If `~/.local/bin/atrium` is missing, or it already points at an Atrium install, the installer links it there. If that path is some other program, the installer leaves it alone and prints a note. No root. No `.desktop` file.

```bash
./atrium-installer-0.5.0-devel-x86_64.AppImage --prefix ~/.local/share/atrium
./atrium-installer-0.5.0-devel-x86_64.AppImage --uninstall
./atrium-installer-0.5.0-devel-x86_64.AppImage --uninstall --purge
```

`--purge` also deletes `~/.config/lotus-atrium` and `~/.cache/lotus-atrium`.

### What lands where

| Path | What |
| --- | --- |
| `~/.local/share/atrium/` | The app: `atrium-host`, `lotus.linux-x64-gnu.node`, `bin/atrium`, `ui/`, `lib/`, bundled `plugins/`, `scripts/install-plugin.js` |
| `~/.local/bin/atrium` | Symlink to `~/.local/share/atrium/bin/atrium` |
| `~/.config/lotus-atrium/` | Profile and user plugins (`plugins/<id>/`) |
| `~/.cache/lotus-atrium/` | Resource root, Ghostty AppImage cache, and similar downloads |
| `~/.local/share/xdg-desktop-portal/portals/atrium.portal` | Gamescope ScreenCast backend (used only in gamescope-as-session) |
| `~/.config/xdg-desktop-portal/gamescope-portals.conf` | Preferred ScreenCast=atrium when XDP desktop is gamescope |

Screen share: **Steam Game Mode / gamescope session** → Atrium’s portal + picker. **GNOME/KDE desktop** (even with nested gamescope) → host portal unchanged. Force with `ATRIUM_SCREENCAST=1|0`.

Bundled plugins (perf, scaling, crosshair, notifications, screencast-picker, atrium-buddy) live in the prefix. A copy of the same id under `~/.config` is ignored unless it was installed on purpose (it has a `.atrium-user-plugin` marker). Discord is not bundled.

## Launch

```bash
atrium -- %command%
atrium -w 1280 -h 720 -f -- %command%
```

`-w`/`-h` is the nested game size. `-W`/`-H` is the host window. `F12` toggles overlay and game. `F11` is fullscreen. `F7`/`F8` move dock tabs.

## Plugins

How they load, how to write one, and the install and pack commands are in [docs/plugins.md](docs/plugins.md).

```bash
atrium --install-plugin /path/to/plugin-or.zip
atrium --remove-plugin discord-sidecar
```

Discord is a separate package: [atrium-discord](https://github.com/1Jamie/atrium-discord/releases).
