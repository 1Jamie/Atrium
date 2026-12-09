# Atrium

Nested Wayland/Xwayland compositor and Steam launch wrapper built with Lotus ([@lotus-gui/core](https://github.com/1Jamie/project-lotus)). The shell, plugins, themes, profile, and Steam/Game Mode wrapper live in this repo. Nest primitives (`createExternalAppPane`, `setGameMode`, `setNestConfig`, `setNestInputConfig`, Dual-Kawase backdrop blur, host hotkeys) live in Lotus.

Most of this project work is in the https://github.com/1Jamie/project-lotus/tree/v0.5.0-devel branch as we work toward 0.5.0 of Lotus and 0.5.0 of Atrium. The idea is to separate the architectural pieces so Atrium can be modified and built on top of without having to mess with the Rust internals: presentation, design, and UX live in Atrium while the primitives (Wayland server, compositor passes, input capture) live in Lotus. The goal is to keep the compositor composable from Node and plugins without digging into Rust.

This is the `0.5.0-rc.1` release candidate, on the Lotus `0.5.0-devel` line.

![Blur my Shell theme with Dual-Kawase glass and Petal-SR Scaling](docs/images/preview-blur-my-shell.png)

## What's in it

- **5 themes** with a 2-column swatch picker in Settings:
  - **Adwaita Slate**: matte dark slate (`#18181c`) with amber and crimson accents.
  - **GNOME Adwaita**: 1:1 Libadwaita Dark (`#242424`, `#3584e4`).
  - **Blur my Shell** (default): dark translucent glass (`sigma 30` look) using Lotus's GPU Dual-Kawase backdrop blur + blue-noise-style IGN dither over the game and external Wayland windows.
  - **Catppuccin Mocha**: `#1e1e2e` / `#181825` with Mauve/Green/Red accents.
  - **Botanical Glass**: translucent dark teal glass with Dual-Kawase blur.
- **Upscaling & Sharpening** (`scaling-sharpening`): Off, SGSR 1.0, Petal-SR, FSR 1.0, Anime4K, optional RCAS sharpening, and a live Pipeline Stages view.
- **Perf HUD** (`perf-hud`): 4-level `Perf Detail` quick action cycling from minimal (`L1`) to full verbose (`L4`).
- **Input & Pacing**: Native evdev touch (with debounce and rotation), raw evdev mouse in Game Mode, and Auto/VRR/Fixed frame pacing.
- **Process cleanup**: `LOTUS_NEST_SESSION` tagging cleans up Proton/Wine `wineserver`, game `.exe`, crash handlers, and Flatpak trees on exit.

<details>
<summary>Theme Previews (Adwaita Slate, Botanical Glass, Catppuccin Mocha)</summary>

![Adwaita Slate theme and Settings drawer](docs/images/preview-adwaita-slate.png)
![Botanical Glass theme with Dual-Kawase blur](docs/images/preview-botanical-glass.png)
![Catppuccin Mocha theme](docs/images/preview-catppuccin-mocha.png)

</details>

## Install

Download `atrium-installer-0.5.0-rc.1-x86_64.AppImage` from the [release](https://github.com/1Jamie/Atrium/releases/tag/v0.5.0-rc.1). The file is a bash header plus a `tar.xz`. It is not a FUSE AppImage, you run it only to install or uninstall Atrium.

```bash
chmod +x atrium-installer-0.5.0-rc.1-x86_64.AppImage
./atrium-installer-0.5.0-rc.1-x86_64.AppImage
```

That extracts into `~/.local/share/atrium`. If `~/.local/bin/atrium` is missing, or it already points at an Atrium install, the installer links it there. If that path is some other program, the installer leaves it alone and prints a note. No root. No `.desktop` file.

```bash
./atrium-installer-0.5.0-rc.1-x86_64.AppImage --prefix ~/.local/share/atrium
./atrium-installer-0.5.0-rc.1-x86_64.AppImage --uninstall
./atrium-installer-0.5.0-rc.1-x86_64.AppImage --uninstall --purge
```

`--purge` also deletes `~/.config/lotus-atrium` and `~/.cache/lotus-atrium`.

### What lands where

| Path | What |
| --- | --- |
| `~/.local/share/atrium/` | The app: `atrium-host`, `lotus.linux-x64-gnu.node`, `bin/atrium`, `ui/`, `lib/`, bundled `plugins/`, `scripts/install-plugin.js` |
| `~/.local/bin/atrium` | Symlink to `~/.local/share/atrium/bin/atrium` |
| `~/.config/lotus-atrium/` | Profile and user plugins (`plugins/<id>/`) |
| `~/.cache/lotus-atrium/` | Resource root and plugin download cache |
| `~/.local/share/xdg-desktop-portal/portals/atrium.portal` | Gamescope ScreenCast backend (used only in gamescope-as-session) |
| `~/.config/xdg-desktop-portal/gamescope-portals.conf` | Preferred `ScreenCast=atrium` when XDP desktop is gamescope |

Screen share: **Steam Game Mode / gamescope session** -> Atrium's portal + picker. **GNOME/KDE desktop** (even with nested gamescope) -> host portal unchanged. Force with `ATRIUM_SCREENCAST=1|0`.

Bundled plugins (`perf-hud`, `scaling-sharpening`, `static-crosshair`, `notifications`, `screencast-picker`, `atrium-buddy`) live in the prefix. A copy of the same id under `~/.config` is ignored unless it was installed on purpose (it has a `.atrium-user-plugin` marker).

## Launch

```bash
atrium -- %command%
atrium -w 1280 -h 720 -f -- %command%
```

`-w`/`-h` is the nested game size. `-W`/`-H` is the host window. `F12` toggles overlay and game. `F11` is fullscreen. `F7`/`F8` move dock tabs.

## Plugins

How they load, permissions/sandboxing (`worker_threads` and `bwrap`), how to write one, and the install/pack commands are in [docs/plugins.md](docs/plugins.md).

```bash
atrium --install-plugin /path/to/plugin-or.zip
atrium --install-plugin owner/repo
atrium --remove-plugin discord-sidecar
```

External plugins:
- Discord: [atrium-discord](https://github.com/1Jamie/atrium-discord/releases)
- Edge gestures: [atrium-edge-gestures](https://github.com/1Jamie/atrium-edge-gestures/releases)
