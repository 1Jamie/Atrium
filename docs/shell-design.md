# Atrium UI/UX & Compositor Specification

> [!NOTE]
> **Design doc and roadmap.** This is the working plan for the next stretches of Atrium. It will change as more of it gets built, and as we learn what the nested session actually does. If the code and this document disagree, update the document.

> [!NOTE]
> **Work in progress.** Atrium already has a working overlay, a nested Wayland/Xwayland compositor (`lotus-core`), and a plugin system. This is the plan for turning that into a handheld gaming shell, with Overlay still a first-class mode. **None of the Shell-mode behavior below is implemented yet.**

## Implementation Status Legend

| Tag | Meaning | Scope |
| :--- | :--- | :--- |
| **`[Established]`** | Implemented and working today in Atrium (`atrium/lib/`, `atrium/ui/`) and Lotus (`lotus-core`). | Current overlay baseline |
| **`[Proposed]`** | Target behavior for the next Shell milestone. Achievable inside the current nested Gamescope environment; **not yet implemented**. | Next milestone |
| **`[Future]`** | Native handheld hardware/session ownership (direct DRM/KMS, `libinput`, replacing nested Gamescope). | Out of scope for this milestone |

---

## Guiding Principle

Lotus is a set of generic steering primitives. Atrium is the layer that knows what Overlay, Shell, a dock, or a pinned window means.

Lotus takes commands and reports facts. The mode enum, dock layout, app registry, and Steam launch policy live in Atrium. Atrium decides when the game scales, which rectangles get input, and when the pad is parked. Section 7 lists the primitives for that. New scene commands go in as plain scalars from the start.

---

## 1. Core Philosophy & Design Language `[Proposed Visual Refresh]`

Atrium is a touch-first, Wayland-based handheld compositor designed for side-held gaming devices (e.g., ROG Ally). The current overlay uses the Botanical theme (`ui/theme.css` with backdrop blur and per-tab accents) **`[Established]`**. For the Shell milestone, the target visual language uses modern GNOME (`libadwaita`) as its dominant structural foundation, paired with a single sharp, angular Armoury Crate signature to ground the gaming context without clutter **`[Proposed]`**.

### Visual Rules

- **Matte over Glass:** Glassmorphism and heavy background blurs are strictly avoided to prevent a "generic futuristic" look and to save GPU cycles.
- **Solid Tonal Layers:** Depth comes from flat dark slate surfaces, with small lightness steps between them.
- **Unified Geometry & Single Angular Signature:** Primary plugin cards, floating windows, dock bodies, and the scaled Shell game card use soft `16px` rounded radii (Adwaita). Inner controls (buttons, sliders) use `8px` radii. The chamfer shows up in two places: the `60px × 60px` Mode Switcher Anchor, and the active plugin tab indicator.
- **Typography Discipline:** Use Adwaita Sans (or Inter) for all UI labels, headers, and controls. Reserve Adwaita Mono (with `font-variant-numeric: tabular-nums`) strictly for live numeric telemetry (FPS, frametimes, clocks, resolutions).
- **Unambiguous Accent Hierarchy:** Crimson is for the mode switch and the active tab line. On a toggle it reads as an error, so it stays off toggles. Vibrant Amber is the accent for toggles, sliders, pinned window indicators, and running dots.

### Color Palette (CSS Tokens)

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--bg-shell-void` | `#121214` | Deep background revealed around the scaled game card when $o > 0$ and $m > 0$. |
| `--bg-overlay-dim` | `rgba(24, 24, 28, 0.70)` | Full-screen dim applied over the game when Atrium is invoked. |
| `--surface-base` | `#18181c` | Solid, opaque matte slate for primary plugin containers, the tray body, window titlebars, and the dock body. |
| `--surface-elevated` | `#242428` | Secondary elements inside plugins, such as input fields or nested cards. |
| `--accent-primary` | `#e63946` | Sharp Crimson Red; mode switcher anchor and active plugin tab indicators. |
| `--accent-secondary` | `#ffb703` | Vibrant Amber; toggles, sliders, pinned window indicators, running app dots. |
| `--text-primary` | `rgba(255, 255, 255, 0.92)` | Primary UI labels, titles, and values. |
| `--text-muted` | `rgba(255, 255, 255, 0.65)` | Secondary labels and telemetry chips. |
| `--border-hairline` | `1px solid rgba(255, 255, 255, 0.12)` | Calibrated at 12% opacity so card edges remain legible against bright game scenes. |

---

## 2. Scene Model, Coordinate Spaces & Layering `[Proposed]`

### 2.1 Ergonomic Zones & Operating Modes

Because the user's hands anchor the left and right grips, Atrium avoids center-screen interaction targets. Structurally, the live game is the permanent base layer and Atrium is a tinted layer of chrome and windows composited over it:

- **Closed ($o = 0$):** No tint, no chrome; the game renders at 100% fullscreen on the direct VRR/VSync passthrough path.
- **Overlay Mode ($o = 240, m = 0$):** The game remains 100% fullscreen underneath `--bg-overlay-dim`, with plugin pieces (Bottom-Left Nav Rail, Top-Half Content Pane) and the Bottom-Right Switcher + Actions Tray on top.
- **Shell Mode ($o = 240, m = 350$):** The same game surface and tint smoothly shrink into a rounded `16px` card centered in the Scene Area, exposing `--bg-shell-void` around its perimeter. Plugin pieces crossfade out, desktop windows appear in-place, and the vertical App Dock rises on the right inside the void margin.
- **Global Screen-Space Continuity:** No offscreen workspace cards, no virtual desktops. Every window lives in plain screen coordinates in every mode. A pinned window stays put across a transition.
- **Base-Layer Lifecycle Across Targets:**
  - **`atrium` (Nested Target `[Established]` / `[Proposed]`):** Launches with a primary game (`atrium -- %command%`) that acts as the permanent base layer until exit.
  - **`atrium-shell` (Native Session Target; "Bazzite Atrium" Micro-Shell `[Future]`):** Acts as a drop-in Gamescope session stand-in. Boots directly into **Steam Game Mode** in `Closed` ($o = 0$, Game View) so Bazzite behaves identically to stock Game Mode until the user invokes Atrium. The Game Presentation Group holds the **Steam Session Stack** (Steam Big Picture UI, the active launched game, and Steam's own overlay/QAM/OSK); when a game exits, the base layer stays alive on Steam UI, and Atrium only becomes visible when triggered.

### 2.2 Coordinate Spaces & Draw-Order Resolution

> [!IMPORTANT]
> **Resolved Spec Conflict (Pinned Window Coordinates & Stacking):** Earlier notes described pinned windows as belonging to the Game Group while simultaneously requiring `1:1` screen-space coordinates. Those requirements contradict each other: any child of the Game Group inherits `gameScale` and `gameRadius` clipping. Additionally, drawing non-pinned windows above pinned windows would allow a desktop window to bury a pinned overlay.
>
> **Resolution:** Pinned windows live in **Screen-Space Composition Layers** at `1:1` output coordinates, outside the Game Presentation Group. They stack immediately **above** non-pinned windows and **below** Plugin UI and Shell Chrome.

Atrium distinguishes strictly between two coordinate spaces in `lotus-core/src/gl/compositor.rs` (`composite_panes_to_scene`) and `atrium/lib/layers.js`:

1. **Game Presentation Coordinates (Scaled & Clipped):** Transformed uniformly by `gameScale` around the Scene Area center and clipped to a rounded rectangle of radius `gameRadius`.
2. **Compositor / Output Coordinates (`1:1` Screen Space):** Native logical/physical output pixels; never scaled, clipped, or dimmed by the Game Presentation Group.

#### Back-to-Front Compositing Order

Skip drawing and disable input for any layer whose effective alpha is `0`.

| Order | Layer | Coordinate Space | Existing `layers.js` Band | Visibility / Alpha Rule |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Shell Void** (`--bg-shell-void`) | Output (`1:1`) | Background | Drawn only when $o > 0$ and `gameScale < 1` (occluded when `gameScale === 1`). |
| **2a** | **Live Game Surface** (`game_surface`) | Game Group (Scaled & Clipped) | `game` (`0`) | Texture-scaled only; never re-configured during transitions. |
| **2b** | **Game Tint Quad** (`--bg-overlay-dim`) | Game Group (Scaled & Clipped) | Inside Game Group | Drawn at `tintAlpha`; skipped at $o = 0$. |
| **2c** | **Native Game HUD Elements** (e.g., `perf-hud` pill, `static-crosshair`) | Game Group (Scaled & Clipped) | `hud` (`100–299`) | Drawn above the tint quad so telemetry is never dimmed; stays anchored to the game frame. |
| **3a** | **Non-Pinned Desktop Windows** (and their `xdg_popup`s) | Output (`1:1`) | `drawer` (`300–499`, proposed split) | Drawn at `winA` and `winScale`; `0` alpha in Overlay. |
| **3b** | **Pinned Windows** (and their `xdg_popup`s) | Output (`1:1`) | `drawer` (`500–699`, proposed split) | Drawn at `pinnedA = oe` in both Overlay and Shell; never dimmed or clipped with the game. |
| **3c** | **Plugin UI** (Left Nav Rail, Top-Half Content Pane) | Output (`1:1`) | `shell` (`900–949`) | Drawn at `pluginA`; Overlay only. |
| **3d** | **Switcher Group** (Tray Body, Dock Body, `60px × 60px` Anchor) | Output (`1:1`) | `shell` (`950–979`) | Drawn per Section 4 tracks multiplied by `chromeA`. |
| **3e** | **Top Status Bar** | Output (`1:1`) | `shell` (`980–989`) | Drawn at `barY` ($-(1 - oe) \times 32$). |
| **3f** | **Transient System Overlays** (Toasts, OSK) | Output (`1:1`) | `shell` (`990–999`) | Above all chrome; OSK dismissed on transition to `Closed`. |

`layers.js` currently has a single `drawer` band (`300–699`), and contribution panes created through `lib/plugin_sdk.js` allocate out of it **`[Established]`**. The `300–499` / `500–699` split is the target once desktop windows exist. Stage 2 moves those contribution panes onto the plugin shell band (`900–949`) before any window is assigned a `drawer` z, so plugin content and windows cannot interleave.

---

## 3. Master Scene Constants, Dual-Clock Architecture & Lifecycle States `[Proposed]`

### 3.1 Independent Clocks ($m$ and $o$)

Everything Atrium renders is a pure function of two independent scalar clocks $(m, o)$ and snapshotted measurements. Mode switches move $m$. Open and close move $o$.

**Ownership.** The state machine below lives in Atrium (`atrium/lib/`). `lastMode`, Overlay, and Shell are Atrium words; Lotus does not see them. Atrium submits opaque float tracks to the Lotus track player (Section 7). The player integrates those tracks on the display cadence, applies the GL channels (group scale, radius, tint, per-surface opacity and visual scale), and reports samples and settle. The shell pane reads those same samples for the DOM tracks in Section 4. The track player is the only thing that steps the clocks.

While a finger is down on the open swipe, the gesture owns $o$ (`oDir = 0`) and the player holds the $o$ tracks. On release the player resumes from the scrubbed value.

| Clock | Range | Meaning | Forward | Reverse (`1.25x`) |
| :--- | :--- | :--- | :--- | :--- |
| $m$ | $0 \rightarrow 350\text{ms}$ | `0` = Overlay, `350` = Shell | `350ms` | `280ms` |
| $o$ | $0 \rightarrow 240\text{ms}$ | `0` = Closed, `240` = Open | `240ms` | `192ms` |

- **Reopen into Last Mode:** `openAtrium()` sets $m$ instantaneously while $o === 0$ (when nothing is visible), and then animates only $o$.
- **Gesture-Driven Open:** Enter `Scrubbing` on a top-edge downward swipe. On entry from $o = 0$, snap $m$ to `lastMode` while nothing is visible, then set $o = \text{clamp}(\text{fingerDeltaY} / 220, 0, 1) \times O_T$ from the finger, with `oDir = 0`. On release, settle to `240` if $o / O_T \ge 0.5$ or downward velocity over the last `50ms` is at least `800px/s`; otherwise settle back to `0`. The player holds the $o$ tracks for the whole swipe.

> [!IMPORTANT]
> **Resolved Spec Conflict (Closing During an Active Mode Transition):** The original draft stated *"Closing leaves $m$ and `lastMode` untouched"*, while its `frame()` loop allowed `mDir` to keep advancing while `oDir = -1`. That mismatch could finish a mode change unseen during close or leave `m` out of sync with `lastMode` if interrupted.
>
> **Resolution (Freeze-on-Close Policy):**
> 1. `closeAtrium()` sets `oDir = -1` and immediately **freezes `mDir = 0`**, holding $m$ at its current mid-flight scalar while $o$ animates to `0` (so the game expands smoothly back to `1.0` without collapsing the dock or snapping).
> 2. `lastMode` retains the target mode committed by `onAnchorTap()` (`mDir > 0 ? 'shell' : 'overlay'`), including any mid-flight reversal before closing began.
> 3. When `openAtrium()` starts from `o === 0`, $m$ snaps while nothing is visible, to `lastMode === 'shell' ? M_T : 0`, with `mDir = 0`. Nothing on screen moves, and `lastMode` is what it snaps to.
> 4. If `openAtrium()` interrupts an in-progress `Closing` ($o > 0$ and `oDir < 0`) while $0 < m < M_T$, `mDir` resumes toward `lastMode` (`lastMode === 'shell' ? +1 : -1`) so Atrium never settles at an intermediate $m$.

```js
const M_T = 350, O_T = 240, REV = 1.25;
const SCRUB_PX = 220; // Finger travel that maps to a full open
const V_OPEN = 800;   // px/s downward over the last 50ms; release above this settles open
let m = 0, mDir = 0, o = 0, oDir = 0, last = 0;
let lastMode = 'overlay'; // Persisted across close/reopen, defaults to 'overlay'
let scrubbing = false;

const E = {
  std:  bezier(0.4, 0.0, 0.2, 1.0),
  spec: bezier(0.2, 0.8, 0.2, 1.0),
  out:  bezier(0.0, 0.0, 0.2, 1.0),
};

const seg = (t, a, b, e = x => x) => e(clamp((t - a) / (b - a), 0, 1));

function snapModeHidden() {
  m = lastMode === 'shell' ? M_T : 0;
  mDir = 0;
}

function openAtrium() { // Hotkey, or a swipe release that committed to open
  cancelActivePointers();
  scrubbing = false;
  if (o === 0) {
    snapModeHidden();
    snapshotMeasurements();
  } else if (oDir < 0 && m > 0 && m < M_T) {
    // Reopening from an interrupted close after an interrupted mode transition
    mDir = lastMode === 'shell' ? +1 : -1;
  }
  oDir = +1;
  releaseWindowFocus();
  setInputRegion(transitionRegion('opening'));
  player.play(); // Lotus integrates the opaque channels. Atrium does not rAF.
}

function beginScrub() { // Top-edge swipe from Closed
  cancelActivePointers();
  if (o === 0) {
    snapModeHidden();
    snapshotMeasurements();
  }
  scrubbing = true;
  oDir = 0; // The gesture owns o. The player must not also integrate it.
  player.hold('o');
  setInputRegion(transitionRegion('scrubbing'));
}

function scrub(fingerDeltaY) {
  if (!scrubbing) return;
  o = clamp(fingerDeltaY / SCRUB_PX, 0, 1) * O_T;
  player.scrub('o', o);
}

function endScrub(velocityY) { // +velocityY is downward, px/s over the last 50ms
  if (!scrubbing) return;
  scrubbing = false;
  if (o / O_T >= 0.5 || velocityY >= V_OPEN) openAtrium();
  else closeAtrium();
}

function closeAtrium() { // [X] button, upward edge gesture, or hotkey
  cancelActivePointers();
  mDir = 0; // Freeze mode progress in place while closing
  oDir = -1;
  releaseWindowFocus();
  setInputRegion(transitionRegion('closing'));
  player.play();
}

function onAnchorTap() { // Ignored while closing
  if (oDir < 0) return;
  cancelActivePointers();
  if (mDir === 0 && m === 0) { snapshotMeasurements(); mDir = +1; }
  else if (mDir === 0 && m === M_T) { mDir = -1; }
  else { mDir = -mDir; } // Mid-flight interrupt: flip direction with zero snap

  lastMode = mDir > 0 ? 'shell' : 'overlay';
  releaseWindowFocus();
  setInputRegion(transitionRegion('mode'));
  player.play();
}

function frame(now) {
  // Behavioral spec of the two opaque channels. The Lotus track player runs
  // this integration at display cadence. Atrium submits play, reverse, freeze,
  // snap, and scrub; it does not own the frame loop.
  const dt = Math.min(50, now - last); // Hitch clamp: continuity over wall-clock
  last = now;
  m = clamp(m + mDir * (mDir > 0 ? 1 : REV) * dt, 0, M_T);
  o = clamp(o + oDir * (oDir > 0 ? 1 : REV) * dt, 0, O_T);
  render(m, o);

  if (!((mDir > 0 && m < M_T) || (mDir < 0 && m > 0))) mDir = 0;
  if (!((oDir > 0 && o < O_T) || (oDir < 0 && o > 0))) oDir = 0;

  if (!(mDir || oDir)) settle();
}
```

### 3.2 Logical Interaction States

The logical interaction state governs **discrete behavior only** (input regions, focus handoff, gesture cancellation, and deferred mutations). It is **not** a second source of truth for animation progress; rendering always derives strictly from $(m, o)$ and snapshotted measurements.

| Logical State | Clock Condition | Valid Next States | Input Ownership (Sec. 6.1) | Focus & Lifecycle Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **`Closed`** | `o === 0 && oDir === 0 && !scrubbing` | `Scrubbing`, `Opening` | Game passthrough (top-edge swipe + `F12`/chord only) | Game owns keyboard, pointer (+ constraints), and pad. OSK hidden. |
| **`Scrubbing`** | `scrubbing && oDir === 0` | `Opening` (release at $\ge 50\%$ or $\ge 800\text{px/s}$ down), `Closing` (otherwise) | Active swipe capture only | On entry from $o = 0$, snap $m$ to `lastMode` while invisible. Player holds the $o$ tracks. |
| **`Opening`** | `oDir > 0` | `Overlay`, `Shell` (at `settle()`), `Closing` (interrupt) | `[X]` + Anchor only; rest swallowed | Snapshot measurements at `o === 0`; `releaseWindowFocus()` + cancel pointers at entry. |
| **`Overlay`** | `o === O_T && m === 0 && !oDir && !mDir` | `ModeTransition`, `Closing` | Top Bar, Plugins, Anchor & Tray, Pinned Windows; gaps pass to game | Apply Overlay focus (active plugin pane or tapped pinned window). Flush deferred mutations on `settle()`. |
| **`Shell`** | `o === O_T && m === M_T && !oDir && !mDir` | `ModeTransition`, `Closing` | Top Bar, Anchor & Dock, Visible Windows (Pinned & Non-Pinned); rest swallowed | Restore MRU visible Shell window focus (or shell chrome if none). Flush deferred dock/app mutations on `settle()`. |
| **`ModeTransition`** | `o === O_T && mDir !== 0` | `ModeTransition` (reverse), `Overlay` / `Shell` (at `settle()`), `Closing` (interrupt) | Anchor + `[X]` only; rest swallowed | Snapshot `W_t`, `n`, `H_d` on `Overlay -> Shell` entry; `releaseWindowFocus()` + cancel pointers at entry. |
| **`Closing`** | `oDir < 0` | `Closed` (at `settle()`), `Opening` (interrupt) | `[X]` only (or swipe-open release); rest swallowed | Freeze `mDir = 0`; `releaseWindowFocus()`, dismiss OSK, cancel pointers at entry. Re-arm game constraints on `Closed` `settle()`. |

### 3.3 Scene Geometry Constants & Output Constraints

- **Top Bar Height:** `32px` (fixed during $m$; slides $y = -32 \rightarrow 0$ with $o$).
- **Scene Area:** Everything below the `32px` Top Bar ($y = 32$ to `outputH`).
- **Shell Game Scale ($S$):** $S = 1 - \frac{2 \times 84}{\text{outputW}}$ (`0.9125` at `1920px` wide).
- **Void Margin Clearance:** $S$ leaves an `84px` void margin on both left and right edges. The `60px` dock plus its `16px` right offset and an `8px` gap ($60 + 16 + 8 = 84\text{px}$) fit inside the right void margin, so the dock stays off the scaled game card. Scale is uniform, so the top and bottom margins come out of the same ratio.
- **Scale Origin:** Exact center of the Scene Area.
- **Game Corner Radius:** `0px` in Overlay ($m = 0$), `16px` in Shell ($m = 350$).
- **Tint & Void:** `--bg-overlay-dim` (`0.70` alpha, identical in both Overlay and Shell modes) and `--bg-shell-void` (`#121214`).
- **Available Dock Vertical Space:** $\text{availDockH} = \text{outputH} - 32 \text{ (Top Bar)} - 16 \text{ (top gap)} - 60 \text{ (Anchor)} - 16 \text{ (bottom offset)} = \text{outputH} - 124$.

#### Output Geometry Fallbacks `[Proposed]`

Atrium already decouples layout space from nested game buffer resolution via `windowBounds(win)` in `atrium/lib/bounds.js` **`[Established]`**. Geometry comes from the active output's logical `(outputW, outputH)`. Nothing here assumes a hardcoded `1920×1080`. Multi-display stays **`[Future]`**.

1. **Standard Handheld Landscape** (`outputW >= 960`, `outputH >= 540`, `outputW >= outputH`): Use fixed `84px` horizontal void margins ($S = 1 - 168 / \text{outputW} \ge 0.825$) and place the vertical dock inside the right void margin, capped at $\min(437, \text{availDockH})$.
2. **Narrow / Portrait / Unusual Aspect** (`outputW < 960`, `outputW < outputH`, or $1 - 168 / \text{outputW} < 0.85$): Floor the game card at $S = 0.85$ (card width $0.85 \times \text{outputW}$). Allow the `60px` dock body to overlay the right edge of the game card (separated by `--border-hairline`) while keeping the `60px × 60px` Anchor fixed at `right: 16px; bottom: 16px`. Initial window placement in this fallback uses a `16px` inset from the dock's left edge (Section 5.4), so new windows do not spawn under the dock.
3. **Short Vertical Viewport** ($\text{availDockH} < 137\text{px}$, insufficient for 9-Dot Grid + divider + 1 app slot): Cap the dock body to the 9-Dot Grid slot only ($H_d = 68\text{px}$), routing all apps through the 9-Dot App Grid.

### 3.4 Per-Frame Derived Values & Presentation Behavior

```js
const oe         = seg(o, 0, 240, E.spec);          // Open amount, 0 to 1
const ms         = seg(m, 0, 200, E.spec);          // Shell amount, 0 to 1
const gameScale  = 1 - (1 - S) * ms * oe;
const gameRadius = 16 * ms * oe;
const tintAlpha  = 0.70 * seg(o, 0, 240, E.out);    // Ease-out: rises fast on open, exhales on close
const barY       = -(1 - oe) * 32;
const chromeA    = oe;                              // Anchor, tray, dock group
const pluginA    = oe * (1 - seg(m, 0, 120));
const winA       = oe * seg(m, 120, 260, E.out);
const winScale   = lerp(0.97, 1, seg(m, 120, 260, E.out));
const pinnedA    = oe;
```

The block above is what the track player applies in Stage 2: game scale, radius, tint, top-bar slide, and the chrome, plugin, window, and pinned alphas, plus window visual scale. Tray width, dock height, the anchor-icon crossfade, and the per-icon stagger are the same function of $(m, o)$; they are listed in Section 4, and Stage 3 applies them on the shell pane from player samples. Atrium policy tests and the Stage 2 track tests share one golden table of $(m, o, \text{snapshot}) \to$ derived values.

**Sample invariant.** `atrium/ui/` reads the latest track-player sample and applies it. It does not keep a clock of its own across a frame; no integrating $m$ or $o$, no cached sample that it then advances, no `requestAnimationFrame` clock in the shell pane. That is what keeps the DOM tracks from becoming a second integrator beside the track player.

#### Layer Presentation Summary

| Layer | Scaled by `gameScale` | Clipped to `gameRadius` | Dimmed by `tintAlpha` | Native `1:1` Output Res |
| :--- | :--- | :--- | :--- | :--- |
| Live Game Surface | Yes | Yes | Yes (tint drawn above) | No (texture-scaled; upscaler runs before/on blit) |
| Native Game HUD (`hud`) | Yes | Yes | No (above tint quad) | Scales with game card |
| Non-Pinned Windows | No (`winScale` only during transition) | No (`16px` window corners) | No | Yes |
| Pinned Windows | No | No (`16px` window corners) | No | Yes |
| Plugin UI / Chrome / Bar | No | No | No | Yes |

- **No Configure Storms:** Lotus already separates visual quad placement (`SetPaneRectVisual`) and host upscaling (`SGSR`/`FSR1`/`Anime4K` + `RCAS` in `gl/compositor.rs`) from `xdg_toplevel.configure` **`[Established]`**. During $o$ and $m$ transitions, scale the game texture only; do not send the game client a Wayland configure or resize.
- **Dirty-Region & Shader Discipline:** Repaint only the dirty bounding box of animated regions per frame. `16px` rounded rects are drawn as vectors or in the shader, every frame. Don't scale a bitmap of one.
- **50ms Frame-Delta Clamp:** `Math.min(50, now - last)` is intentional: after a compositor or GPU hitch, smooth visual continuity takes priority over strict wall-clock completion so animations never teleport across frames.
- **Game Tint SDR/HDR Calibration:** `0.70` alpha (`--bg-overlay-dim`) is retained as the SDR starting target; its perceived contrast and luminance curve must be evaluated with real SDR and HDR gameplay content before finalizing HDR blending. No blur passes are added.

### 3.5 Reduced-Motion Semantics (`prefers-reduced-motion`)

When `prefers-reduced-motion` is enabled, replace both `m` and `o` motion tracks (scaling, slides, width/height sweeps) with a `120ms` opacity crossfade between settled states:

- **Logical State & Focus:** At `t = 0`, enter the corresponding transition state (`Opening`, `Closing`, or `ModeTransition`), call `releaseWindowFocus()`, cancel active pointers, and apply the transition input region (`Anchor` + `[X]`).
- **Input Ownership & Interactivity:** Outgoing fading elements **never** retain input ownership during the `120ms` crossfade. Incoming windows and chrome become interactive only at `settle()` (`t = 120ms`).
- **Interrupts:** Tapping the Anchor mid-crossfade reverses the crossfade from its current progress and updates `lastMode`. Calling `closeAtrium()` freezes mode progress and crossfades `o` to `0` over the proportional remaining duration.
- **Clock consistency:** The crossfade presents the same settled targets as the full tracks. At `settle()`, `m` and `o` equal the values those tracks would have reached (`0` or `M_T`, `0` or `O_T`). An interrupt retargets from the current progress, and the clocks stay on the presented values so the next transition never resumes from a hidden intermediate.

---

## 4. Master Timelines ($m$ and $o$) `[Proposed]`

### 4.1 Mode Switch Timeline ($m$: Overlay $\rightarrow$ Shell)

Reverse (`Shell` $\rightarrow$ `Overlay`) scrubs the same tracks backward at `1.25x` (`280ms`). Easing is a function of clock position, so there is no separate reverse curve.

| Track | Start (ms) | End (ms) | Easing | From $\rightarrow$ To |
| :--- | :--- | :--- | :--- | :--- |
| Tray Content Alpha | `0` | `70` | `linear` | `1.0` $\rightarrow$ `0.0` |
| Tray Width | `70` | `200` | `std (0.4, 0, 0.2, 1)` | $W_t \rightarrow 0$ |
| Plugin Pieces Alpha | `0` | `120` | `linear` | `1.0` $\rightarrow$ `0.0` |
| Game Scale & Radius | `0` | `200` | `spec (0.2, 0.8, 0.2, 1)` | `1.0` $\rightarrow$ $S$, `0px` $\rightarrow$ `16px` |
| Anchor Icon Crossfade | `170` | `230` | `linear` | Desktop $\rightarrow$ Gamepad |
| Dock Height | `170` | `330` | `spec (0.2, 0.8, 0.2, 1)` | `0` $\rightarrow$ $H_d$ |
| Dock Icon $i$ | $185 + i \cdot \text{step}$ | `+80` | `out (0, 0, 0.2, 1)` | alpha: `0` $\rightarrow$ `1`, `translateY`: `8px` $\rightarrow$ `0` |
| Non-Pinned Windows | `120` | `260` | `out (0, 0, 0.2, 1)` | alpha: `0` $\rightarrow$ `1`, scale: `0.97` $\rightarrow$ `1.0` |

- **Stagger Step:** $\text{step} = \min(24, 70 / \max(1, n_{\text{slots}} - 1))$. Index $i = 0$ is the 9-Dot Grid icon; the divider fades alongside $i = 1$.
- **Overlap & Pivot:** The dock starts rising at `170ms`, about 93% of the way through the tray collapse. At `200ms` the tray width is `0`, and the Anchor is an isolated square, halfway through its icon crossfade.

### 4.2 Open / Close Timeline ($o$: Closed $\leftrightarrow$ Open)

- **Void:** Present whenever $o > 0$ and `gameScale < 1`.
- **Tint:** `0.0` $\rightarrow$ `0.70` with `E.out` ease across `[0, 240]ms` (rises fast on open; holds slightly longer on close so chrome vanishes just before dimming clears).
- **Top Bar:** Slides vertically from $y = -32 \rightarrow 0$ over `oe`.
- **Chrome (Anchor, Tray/Dock, Plugins/Windows):** Fades `0.0` $\rightarrow$ `1.0` over `oe` (multiplied by `pluginA`, `winA`, or `pinnedA` as defined in Section 3.4).
- **Game Scale & Radius:** Animates only if $m > 0$; otherwise stays pinned at `1.0` and `0px`. Closing from Shell ($m = 350$) or mid-transition ($m$ frozen per Section 3.1) smoothly expands the game back to fullscreen while tint and chrome fade, keeping $m$ frozen so the dock does not collapse.
- **Native Game HUD Pieces:** Never animate independently; they ride inside the Game Presentation Group.

---

## 5. Component Details: Chrome, Switcher, Apps, Windows & Focus

### 5.1 Top Status Bar `[Proposed Layout / Established Telemetry]`

`ui/status.html` already renders the live header telemetry strip (game label, resolution, upscale badge, clock, OSK button, dismiss) **`[Established]`**. For the Shell milestone **`[Proposed]`**:

- **Geometry & Surface:** `32px` height, `background: rgba(24, 24, 28, 0.88)`.
- **Layout:** Active game title on left; tabular clock in center; muted hardware telemetry chips (`PERF`, `FSR 1.0+CAS`, `1280x720 -> 1920x1080`, `110Hz VRR`), Wi-Fi/Battery icons, and Dismiss `[X]` on right.
- **Dismiss Hitbox:** Although the `[X]` glyph is compact, its interactive hitbox is `48px × 48px` in the top-right corner. Dismissing is also mapped to the gesture daemon's upward/top-edge swipe.

### 5.2 Switcher Anchor, Tray & Vertical Dock `[Proposed]`

`lib/dock.js` stays the contribution-slot registry (nav-rail pages and plugin actions) **`[Established]`**. The Shell application dock is a separate module, `atrium/lib/app_dock.js`. Different name, different slot list.

One composite bottom-right surface draws three non-overlapping layers:

- **Anchor:** Fixed `60px × 60px` at `right: 16px; bottom: 16px`, `--accent-primary` fill, `16px` radius with bottom-right chamfer.
- **Tray Body (Overlay Mode):** Rounded rect ($r = 16$, `--surface-base`, `1px --border-hairline`) attached to the Anchor's left edge ($x \in [\text{anchor.left} - \text{trayW}, \text{anchor.left} + 16]$), tucking `16px` under the Anchor to hide the join. Contains `ACTIONS` header, horizontal plugin action pills, and `[+]`.
- **Dock Body (Shell Mode):** Rounded rect ($r = 16$, `--surface-base`, `1px --border-hairline`) rising above the Anchor's top edge ($y \in [\text{anchor.top} - \text{dockH}, \text{anchor.top} + 16]$), tucking `16px` under the Anchor.

#### Transition-Start Snapshots ($t = 0$) & Dock Layout

- **$W_t$:** Measured tray width clamped clear of the Left Nav Rail.
- **$n$:** Visible app slots (unpinned running apps first, then pinned apps).
- **$H_d$:** Dock height above anchor: $H_d = 60 + (n > 0 \ ? \ 9 + 60n : 0) + 8$ (minimum `68px` even with zero apps).
- **Flyouts:** Any open action flyout is dismissed immediately at $t = 0$ and fades with tray content so tray height stays locked at `60px`.
- **Dock Layout (Bottom to Top from Anchor top, `60px` pitch, `36px` centered icons):**
  1. 9-Dot App Grid slot (`60px`)
  2. Divider (`9px` slot, `1px --border-hairline` centered, `12px` side insets; only if $n > 0$)
  3. Unpinned Running Apps (`60px` each)
  4. Pinned Apps (`60px` each; absorbs running instances of pinned apps)
  5. Top Padding (`8px`)
- **Active Indicator Dot:** `4px` circle in `--accent-secondary` (Amber), positioned `6px` from the slot's left edge and vertically centered (drawn for running apps only).
- **Overflow Cap:** $H_d$ caps at $\min(437\text{px}, \text{availDockH})$ (at most 6 app slots, ~`500px` total with anchor). Running apps take priority; overflow apps open via the 9-Dot Grid.
- **Settled-State Mutations:** If an app opens/closes while settled in `Shell`, tween $H_d$ over `140ms` (`E.spec`) and fade the slot. Defer slot mutations occurring mid-transition until `settle()`.

### 5.3 Application Identity & Instance Lifecycle `[Proposed]`

Lotus already spawns external Wayland/Xwayland clients (`createExternalAppPane`), tracks per-pane `pane_toplevel_stacks`, and emits `nest-external-exit` **`[Established]`**. Atrium's `lib/dock.js` currently manages plugin contribution slots only. This section is the Atrium-side Application Registry and Instance Table, in `atrium/lib/app_dock.js`. In-process JS; no supervisor daemon and no desktop database **`[Proposed]`**.

- **Application Definition (Registry Record):**
  - `appId`: stable application identity (e.g., desktop ID or slug).
  - `name` & `icon`: display metadata.
  - `launch`: `{ command, args, env, clientSizing }` configuration.
  - `pinned`: boolean persisted in `profile` (`overlay-profile.json`).
  - `singleInstance`: optional hint; if true, tapping an already-running app raises its existing instance rather than spawning a second process.
- **Application Instance (Runtime Record):**
  - `instanceId`: unique runtime instance ID.
  - `appId`: reference to the Application Definition.
  - `paneId` / `pid`: bound Lotus external pane and process identity.
  - `status`: `'launching' | 'running' | 'closing' | 'crashed'`.
  - `windowIds`: ordered list of mapped surfaces/toplevels owned by this instance.
  - `lastActiveAt`: timestamp for MRU dock ordering and focus restoration.

#### Dock & Edge-Case Semantics

- **Application-Centric Dock:** The dock shows applications. Three windows from one app are still one slot. Pinned applications absorb their running instances (Amber dot on the pinned slot). When the dock runs out of room, running apps keep their slots and the overflow goes to the 9-Dot Grid.
- **Multi-Window Applications:** Multiple windows from one app share one dock slot. Tapping the slot raises/focuses the app's MRU window (or cycles among its windows if already focused). The running dot stays lit until all windows and the owning process exit.
- **Launching Without a Mapped Surface:** Spawning creates an instance in `'launching'` immediately, shows a subtle pending/pulse state on its dock slot, and deduplicates repeat taps. It transitions to `'running'` on first toplevel map, or clears on early exit.
- **Crashed Applications:** Unexpected `nest-external-exit` marks the instance `'crashed'`, destroys stale window entries, clears the running dot, and posts a non-blocking toast via `shellApi.notify()` **`[Established]`**. Pinned apps remain on the dock as unlaunched slots; unpinned apps are removed.
- **Exit During Active Mode Transition (`mDir !== 0`):** Update instance state immediately in Runtime, but **defer dock slot removal/re-layout until `settle()`** so $H_d$ and slot indices remain locked during the animation.
- **Closing While Pinned:** Detach the running instance and clear the Amber dot; the pinned Application slot remains in the pinned band.

### 5.4 Desktop Windows & Window Management Contract `[Proposed]`

Lotus already provides floating `Anchor::None` placement, `clampRect` (`lib/bounds.js`), `overlay_resize.rs` edge/corner resize hit-testing and min/max clamping, `UpdateDragRegions`, `SetPaneZIndex`, `pane_toplevel_stacks`, and `ExternalSurface.popups` (`xdg_popup`) **`[Established]`**. The Shell milestone extends these primitives into a predictable handheld window contract **`[Proposed]`**:

- **Visual Chrome:** `40px` solid `--surface-base` server-side titlebar providing a touch-drag region, window title, Pin toggle, Minimize (`_`), and Close (`[X]`). Atrium requests `xdg_decoration` server-side mode and suppresses client-side decoration, including on Xwayland clients that would otherwise draw their own frame. Toggling Pin shifts the titlebar accent line and pin icon to `--accent-secondary` (Amber). No workspace cards or virtual desktops.
- **Z-Order, Raising & Lowering:** Two window bands exist in Screen Space above the Game Presentation Group and below Plugin UI / Shell Chrome: `Non-Pinned` (lower) and `Pinned` (higher). Tapping or focusing a window raises it to the top of its band. Lowering sends it to the bottom of its own band. A pinned window stays above every non-pinned window until it is unpinned.
- **Initial Window Placement:** Centered in the usable Scene Area ($y \ge 32$), clamped to output bounds (`clampRect`). Standard Shell layout keeps the origin clear of the `84px` right dock margin. The narrow/portrait fallback (Section 3.3) keeps the origin `16px` clear of the dock's left edge, so a new window does not spawn under the overlaying dock. Subsequent windows cascade by `+24px, +24px` if another visible window shares the same origin.
- **Dragging & Resizing:** Dragging the `40px` titlebar moves the window in `1:1` screen coordinates, clamped so the titlebar stays reachable below $y = 32$. Resizing uses outer edge/corner grips extending `overlay_resize.rs` (widening touch hit-strips on touch input while preserving `6px` precision for mouse).
- **Minimum & Maximum Dimensions:** Minimum `320 × 240` logical px (or client `xdg_toplevel` `min_size` if larger, clamped to output). Maximum width is `outputW - 84` in standard Shell layout (or `outputW` when overlapping/overlay), and maximum height is `outputH - 32`.
- **Closing a Window vs. Terminating an App:**
  - Titlebar `[X]` sends polite `xdg_toplevel.close` to that window only; the Application Instance remains alive if other windows or background state persist.
  - Explicit "Quit App" (from the app dock or app menu) signals the spawned process group: `SIGTERM`, then `SIGKILL` after a `3s` grace period if that group is still alive.
- **Minimize & Restore:** Minimizing hides the window (`visible = false`), releases its keyboard focus, and preserves its screen-space rect and pinned flag without killing the client. Tapping its dock slot restores it at the exact same coordinates and focuses it.
- **Parent, Transient & Modal Windows:** `xdg_popup`s render directly above their owning window surface (`ExternalSurface.popups` **`[Established]`**). Transient child toplevels (`xdg_toplevel.set_parent`) stack immediately above their parent and follow its visibility. Modal dialogs block activation of their parent; tapping the parent raises and focuses the modal instead.
- **Pinned Window Lifecycle:** Visible in both Overlay and Shell at identical `1:1` coordinates (`pinnedA = oe`), hidden at $o = 0$. Closing a pinned window unmaps it and clears its pinned state; minimizing hides it in both modes until restored from Shell; if the owning app exits or crashes, the pinned window record is torn down immediately.

### 5.5 Focus Ownership Policy & OSK Interaction `[Proposed / Extends Established Lotus Focus]`

Lotus already implements `clear_keyboard_focus()` (`wl_keyboard::leave`), `set_pane_activated(id, bool)` (keeping background overlay clients unfocused in game mode so D-Bus `Notify` stays active), primary pointer preservation, and `reactivate_primary_pointer_constraints()` (`lotus-core/src/app.rs` `nest_apply_game_mode`, `wayland/server.rs`) **`[Established]`**.

| Context | Keyboard & `Activated` Owner | Pointer & Gamepad Owner |
| :--- | :--- | :--- |
| **`Closed` ($o = 0$)** | Primary game (`Activated = true`). All shell/app surfaces `Activated = false`. | Primary game (pointer constraints active; Start+Select / `F12` chord monitored). |
| **`Opening` / `Closing` ($o_{\text{dir}} \ne 0$)** | `releaseWindowFocus()` clears keyboard (`wl_keyboard::leave`). | Game pointer constraints release on `Opening` and re-arm on `Closed` `settle()`. |
| **`Overlay` (settled, $m = 0$)** | Active plugin pane, or a tapped pinned window (`Activated = true`). | Overlay chrome + pinned windows; empty gaps pass through to game without leaving Overlay. |
| **`Shell` (settled, $m = 350$)** | Topmost visible non-minimized window in MRU stack (`Activated = true`); if none, cleared to shell chrome. | Shell chrome + visible windows; scaled game card and void are swallowed. |
| **`ModeTransition` ($m_{\text{dir}} \ne 0$)** | `releaseWindowFocus()` fires at $t = 0$; no window holds keyboard focus mid-flight. | Anchor + `[X]` only. |
| **Pinned Window in Overlay** | Tapping a pinned window focuses it (`Activated = true`); tapping a plugin pane returns focus to that plugin pane. | Handled in `1:1` screen coordinates. |
| **Newly Launched App** | Auto-focuses on first toplevel map **only if settled in `Shell`**. Maps occurring in `Closed` or `Overlay` stay unfocused in Shell so they never steal gameplay/Overlay focus. | Follows Shell mode rules once settled in Shell. |
| **Modal & Transient Windows** | Mapping a modal transfers focus from its parent; closing the modal restores focus to its parent. | Parent input blocked while modal is mapped. |

- **No Ambiguous Focus & Crash Recovery:** Runtime maintains an MRU window focus stack (`lastFocusedShellWindowId`). Returning to `Shell` restores focus to the topmost visible non-minimized window. Whenever the focused window closes, minimizes, or crashes, Runtime immediately promotes the next visible MRU window (or clears focus to shell chrome if none remain).
- **OSK & Touch Interaction:** Building on `lib/osk.js` (`steam://open/keyboard` in Gamescope) and `win.setOskActive(bool)` / `nest_set_overlay_text_input` **`[Established]`**, opening the OSK displays it in the top system overlay band (`3f`) **without** stripping logical focus or `Activated` state from the target window. Touches inside the OSK route to the OSK; tapping another focusable window shifts focus (and retargets or dismisses the OSK). Transitioning to `Closed` always dismisses the OSK (`applyOsk(false)`) before re-seating the game.

---

## 6. Compositor Input, Target-Aware Arbitration & Direct Passthrough

### 6.1 State-Based Input Regions `[Proposed]`

The input map is an ordered list of rectangles, each `route-to-pane`, `swallow`, or `pass-to-primary`. `pass-to-primary` delivers the pointer to the game seat and does not move keyboard focus or `Activated`.

Transition states (`Scrubbing`, `Opening`, `Closing`, `ModeTransition`, and the reduced-motion crossfade) replace the map on entry and at `settle()`. They do not rebuild it per frame. Settled `Overlay` and `Shell` replace the map whenever layout changes: a window move or resize, the settled dock-height tween, or a plugin layout change.

| Logical State | Active Input Regions | Everything Else |
| :--- | :--- | :--- |
| **`Closed`** ($o = 0$) | Top-edge swipe gesture + `F12` / Start+Select chord **`[Established]`** | Passes directly to the game |
| **`Scrubbing`** | Active swipe capture | Swallowed |
| **`Opening`** ($o_{\text{dir}} > 0$) | `[X]` button, Switcher Anchor | Swallowed |
| **`Overlay` (Settled)** | Top Bar, Plugin Pieces, Anchor & Tray, Pinned Windows | Passes through gaps to the game |
| **`Shell` (Settled)** | Top Bar, Anchor & Dock, Visible Windows (Pinned & Non-Pinned) | Swallowed (including scaled game card & void) |
| **`ModeTransition`** ($m_{\text{dir}} \ne 0$) | Switcher Anchor, `[X]` button | Swallowed |
| **`Closing`** ($o_{\text{dir}} < 0$) | `[X]` button | Swallowed |

### 6.2 Target-Aware `wl_pointer` Touch Emulation & Arbitration `[Proposed]`

> [!IMPORTANT]
> **Resolved Spec Conflict (Blanket 22px Scroll vs. Interactive Controls & `drag_scroll.js`):** Applying a blanket `22px` drag-to-scroll rule to every pointer sequence conflicts with window titlebar dragging, resize handles, sliders, and Atrium's existing DOM-level `ui/drag_scroll.js` (`8px` threshold with `IGNORE_SELECTOR`) **`[Established]`**.
>
> **Resolution:** Keep the shared **`22px` touch-slop threshold** as the **emulated-touch path** (required under nested Gamescope / `backend-winit`, or for X11/pointer-only clients), and arbitrate the gesture according to the **target hit-tested at pointer-down**. Unify Servo pane drag-scrolling with this rule so panes do not double-scroll. Under native `atrium-shell` (`backend-drm` `[Future]`), Atrium views receive native `wl_touch` directly (see Section 6.5).

| Hit-Tested Target at Pointer-Down | Travel `< 22px` | Travel $\ge 22\text{px}$ |
| :--- | :--- | :--- |
| **Dock & Tray Slots** | Fires tap/click on release (prevents scroll starts from launching apps). | Cancels tap; scrolls dock/tray along scroll axis. |
| **Scrollable Plugin Content** | Fires tap/click on release. | Cancels tap; synthesizes smooth `wl_pointer::axis` scroll (or unified pane scroll). |
| **Window Titlebars** | Raises/focuses window (or triggers titlebar button on release). | Begins `1:1` compositor window drag (clamped below $y = 32$). |
| **Window Resize Handles** | Small deadzone (`~4–6px`) before resize starts. | Resizes window via `overlay_resize.rs` edge/corner grip; never converts to scroll. |
| **Sliders & Continuous Controls** | Immediate direct value adjustment on pointer-down. | Continues scrubbing value; never hijacked as scroll. |
| **General Clickable Controls** (buttons, Anchor, `[X]`) | Activates on release if still within target + slop. | Cancels pending press. |

- **Transition-Start Pointer Cancellation:** Entering `Scrubbing`, `Opening`, `Closing`, or `ModeTransition` immediately cancels any active pointer/touch sequence (`wl_pointer.leave`/cancel, abort in-flight window drag/resize/scroll, discard pending tap). No pointer sequence may start in one logical state and accidentally complete an unrelated action in another.

### 6.3 Zero-Overhead Passthrough & Redraw Discipline `[Established Core / Proposed Transitions]`

- At $o = 0$, drop to the direct VRR/VSync passthrough path (`vrr_passthrough` + opaque primary blit **`[Established]`**) on the frame `tintAlpha` hits `0`. Skip the tint quad entirely on that frame; a `0`-alpha quad still costs a pass.
- At $o > 0$, scale the game texture only. Do not send the game client a Wayland `xdg_toplevel.configure`.
- Repaint the dirty box of whatever moved. Rounded rects are redrawn as vectors or in the shader; don't scale a bitmap of one.

### 6.4 Gamepad Route (`Mirror` / `Exclusive`) `[Proposed]`

Parking the pad is a D-Bus client of whatever is already on the machine. DRM, KMS, `libinput`, and the Gamescope session shim are Stage 7. This lands in nested `atrium`, as Stage 4.

Lotus exposes one primitive, `GamepadRoute`:

| Route | Behavior |
| :--- | :--- |
| **`Mirror`** | Today's read-only `evdev_pad` watcher **`[Established]`**. The game keeps its fd. Atrium sees a copy, which is enough for the Start+Select chord. |
| **`Exclusive`** | If `org.shadowblip.InputPlumber` is on the session bus, ask it to intercept the composite device the game is reading (`InterceptMode = ALL` / `GAMEPAD_ONLY`), neutral held controls, and feed that stream into the existing pad-action path. The virtual game node stays mounted. |

- If the bus name is absent, or the intercept call fails, `Exclusive` returns unavailable and the route stays `Mirror`. That includes CI and any machine without InputPlumber.
- `Exclusive` never falls through to `EVIOCGRAB`. A grab on Steam's virtual Xbox pad destroys that node until replug (documented in `lotus-core/src/evdev_pad.rs`). The existing grab path stays unwired (`can_grab = false`).
- The intercept claim is tied to the bus connection, so an Atrium crash releases it. On startup, a claim still latched from a previous process is reset before anything else.
- The target is the composite device the game is reading. A nested client that grabs the physical pad will park Steam or Gamescope along with it.
- Atrium calls the primitive. `SetGameMode` does not pick a pad policy. Atrium asks for `Exclusive` when $o$ leaves `0`, and `Mirror` when $o$ returns to `0`. Overlay and Shell both park the pad. Closed hands it back to the game. Lotus does not learn those mode names.

### 6.5 Native Session Input Management (`atrium-shell`) `[Future]`

When `atrium-shell` owns the session directly via `libinput` (`backend-drm`), it routes input so Game View still behaves like stock Steam Game Mode, and Atrium views get native touch. Pad parking stays the Stage 4 primitive. This stage does not add a second router.

- **Mode-Switched Touch & Edge Gestures (`libinput`):**
  - **Game View (`Closed`, $o = 0$):** Keep Gamescope-compatible touch $\rightarrow$ `wl_pointer` emulation and pass Steam's left/right edge gestures (Steam Menu / QAM) and Steam/QAM hardware buttons straight through unchanged. Atrium listens only for its own non-colliding trigger (top-edge downward swipe + dedicated hardware toggle/chord).
  - **Atrium Views (`Overlay` / `Shell`, $o > 0$):** Atrium chrome, Servo panes, and Wayland apps get native multi-touch `wl_touch`, not touch-to-`wl_pointer` emulation. The compositor claims its own edge gestures (top-edge dismiss, and the edge or multi-finger gesture between Overlay and Shell) and stays out of Steam's. An empty-gap tap in settled Overlay still goes to the game as an emulated `wl_pointer`, based on where the touch went down.

---

## 7. Architectural Boundaries: Runtime, Compositor & UI `[Architectural]`

These are responsibility lines inside the Atrium and Lotus tree we already have. Same processes, same crates, no new IPC service.

Lotus grows the primitives in the first table. Atrium is the only caller that knows what those calls mean.

| Primitive | Lotus | Atrium |
| :--- | :--- | :--- |
| **Presentation group** | One transform (origin, uniform scale, corner radius, tint) for member surfaces. Non-members stay at 1:1 output pixels. | Which surfaces are members (the live game and native HUD). |
| **Visual override** | Per-surface opacity and visual scale without `xdg_toplevel.configure`. `SetPaneRectVisual` is the rect form of this **`[Established]`**. | The derived values in Sections 3.4 and 4. |
| **Track player** | Integrates opaque float tracks (delay, duration, bezier, from, to) at display cadence. Supports play, reverse, freeze, snap, and scrub. Reports samples and settle. | The $(m, o)$ state machine, `lastMode`, freeze-on-close, scrub, and which channels those tracks drive. |
| **Input map** | Ordered rects, each `route-to-pane`, `swallow`, or `pass-to-primary`. Replacing the map cancels the active pointer sequence. `pass-to-primary` does not change keyboard focus or `Activated`. | The rects for each logical state, and layout-driven replacements while settled. |
| **Gamepad route** | `Mirror` or `Exclusive`, per Section 6.4. | `Exclusive` when $o$ leaves `0`. `Mirror` when $o$ returns to `0`. |

| Layer | Existing Codebase Home | Responsibilities |
| :--- | :--- | :--- |
| **Shell Runtime** | `atrium/lib/` (Node host) | $(m, o)$ policy and track submission, application registry & launch/termination, running-instance table, window lifecycle metadata (MRU stack, pinned/minimized/modal state), focus & activation policy decisions, gamepad-route requests, plugin lifecycle (`plugin_manager.js`, `plugin_context.js`), profile persistence (`profile.js`). |
| **Compositor / Scene Manager** | `lotus-core/src/` (Rust / Smithay / GL) | Scene composition (`gl/compositor.rs`), presentation-group transform/clip/tint, track-player integration at display cadence, surface stacking & `xdg_popup`s, input-map routing and target-aware pointer arbitration (`app.rs`, `wayland/server.rs`, `overlay_resize.rs`), gamepad route, output geometry reporting, direct VRR/VSync passthrough. |
| **Shell UI** | `atrium/ui/` (Servo panes) | Overlay chrome (Nav Rail, Content Pane), Top Status Bar, Switcher Anchor / Actions Tray / Vertical App Dock, 9-Dot App Grid, `40px` window decorations, plugin UI panes. DOM tracks (Section 4) read track-player samples. |

### 7.1 Dual Build Targets & `lotus-core` Host Backend Seam (No Fork) `[Proposed / Future]`

Atrium is one tree, two build targets. **`atrium`** is the nested compositor under Gamescope or a desktop, via `winit`. **`atrium-shell`** is the native handheld session, via Smithay's hardware backends **`[Future]`**. No Lotus fork, and no second copy of Atrium.

- **Single Shared Atrium Tree:** Both `atrium` and `atrium-shell` share 100% of `atrium/lib/` (Shell Runtime), `atrium/ui/` (Shell UI), and `atrium/plugins/`. Only the top-level target entrypoint/packaging and native addon selection differ.
- **Cargo Feature-Gated Backends in `lotus-core`:**
  - `backend-winit` (**default**, **`[Established]`**): Produces the standard `@lotus-gui/core` addon for general Lotus GUI apps and `atrium` nested, with zero `libdrm`/`libgbm`/`libseat`/`libinput`/`libudev` build or runtime dependencies.
  - `backend-drm` (**opt-in Linux feature**, **`[Future]`**): Enables Smithay's `backend_drm`, `backend_gbm`, `backend_udev`, `backend_libinput`, and `backend_session_libseat`, producing a native `.node` addon bundled into `atrium-shell`. Making `backend-drm` **additive** alongside `backend-winit` lets `atrium-shell` boot DRM/KMS on a TTY/session manager while retaining `--nested` (`winit`) fallback for rapid local development.
- **Internal `HostBackend` Seam in `lotus-core`:** Isolate only the host-specific layers behind a small internal trait/adapter boundary so Servo panes, GL compositing, upscalers, the nested Wayland/Xwayland server, `overlay_resize.rs`, IPC, focus, the presentation group, and the track player remain 100% shared:
  1. **Main Loop & Wakeups (`[Future]`, Stage 7a):** Replace direct `winit::EventLoopProxy` coupling with a backend-agnostic command/wake handle (`winit::EventLoopProxy` on `winit`, `calloop::ping::Ping` on DRM). `EngineCommand` should carry plain `(u32, u32)` / `euclid` geometry and evdev scancodes, not `winit::dpi` or `winit::keyboard` types. Stage 2 does not do this purge. Scene commands added in Stage 2 are already plain scalars, so the later purge has nothing to unwrap.
  2. **`HostOutput` & Servo GL Context (`[Future]`, Stage 7a):** Abstract frame presentation (`glutin` buffer swap vs. DRM/GBM atomic commits and direct KMS scanout of the primary game DMA-BUF at $o = 0$). On `backend-drm`, run Servo on an offscreen/headless EGL/GBM `RenderingContext` sharing Smithay's EGL display/device instead of `WindowRenderingContext` + `RawWindowHandle`.
  3. **`HostInputEvent` Normalization (`[Future]`, Stage 7b):** Translate both `winit::WindowEvent` (plus Gamescope's `22px` emulated-touch slop) and native `libinput` multi-touch/pointer/keyboard events into one internal `HostInputEvent` enum before pane/shell routing.
  4. **Gamepad route (Stage 4):** `Mirror` / `Exclusive` from Section 6.4. InputPlumber over D-Bus when that name is on the bus; `Mirror` when it is not. Stage 7 uses the same primitive.
  5. **Gamescope Session Compatibility Shim (`[Future]`, Stage 7c):** Minimal Steam Game Mode X11/Wayland atom and focus/overlay/OSK compatibility layer inside the `atrium-shell` DRM session so `steam -gamepadui -steamos3` manages active game focus, Steam Overlay, QAM, and Steam OSK inside the Game Presentation Group without requiring Gamescope.
- **Framework Hygiene (No Atrium Policy in `lotus-core`):** Same rule as `lotus-core/NEST.md` and the guiding principle above. `lotus-core` exposes generic compositor primitives (presentation group, visual override, track player, input map, gamepad route, `backend-drm`). Dock layout, the app registry, mode names, and Steam launch flags stay in Atrium.

---

## 8. Proposed Implementation Roadmap `[Proposed Roadmap]`

**Guiding Rule: Solidify Nested First.** Stages 1–6 run entirely inside the nested `winit` / Gamescope `atrium` we have. DRM, KMS, `libinput`, and Gamescope-atom code wait until Stage 7. The Stage 4 pad route is a D-Bus client inside that nested environment. If InputPlumber is on the session bus it talks to it; if not, the route stays `Mirror`.

| Stage | Target / Env | Primary Outcome | Gate |
| :--- | :--- | :--- | :--- |
| **Stage 1** | `atrium` (Nested) | Freeze and regression-test current overlay baseline | `npm test` + `cargo test` + live Gamescope smoke |
| **Stage 2** | `atrium` (Nested) | Presentation group, track player, input map, Atrium $(m, o)$ policy | Clock unit tests + tear-free Gamescope scale, opacity-only chrome |
| **Stage 3** | `atrium` (Nested) | Matte theme, tray/dock geometry, output-fallback layout | DOM-track unit tests + fallback layout checks |
| **Stage 4** | `atrium` (Nested) | Gamepad route: InputPlumber when present, `Mirror` otherwise | Fake-bus unit tests + hardware soak where Plumber is installed |
| **Stage 5** | `atrium` (Nested) | `40px` SSD windows, Pin-to-Overlay, MRU focus, target-aware input | Window/focus unit tests + multi-window Gamescope verification |
| **Stage 6** | `atrium` (Nested) | App identity/instances, `app_dock.js` binding, 9-Dot Grid | Registry/dock unit tests + full Section 9 checklist green |
| **Stage 7a** `[Future]` | `atrium-shell` (DRM) | `HostBackend` seam + `backend-drm` + offscreen Servo EGL/GBM | `cargo test` both features + TTY DRM boot + `--nested` fallback |
| **Stage 7b** `[Future]` | `atrium-shell` (DRM) | Mode-switched `wl_touch` / `wl_pointer` (gamepad route already shipped) | Multi-touch in Atrium views, no leak into Game View |
| **Stage 7c** `[Future]` | `atrium-shell` (Bazzite) | Steam Game Mode compat shim + HDR tint + Bazzite session packaging | Cold boot into Steam Game Mode indistinguishable from Gamescope until invoked |

---

### Stage 1: Freeze & Regression-Test Existing Overlay Baseline
- **Scope:**
  - *In Scope:* Lock down existing overlay layout, dock slot routing, linked game overlays, plugin IPC, `nest_apply_game_mode`, direct VRR passthrough, and read-only `evdev_pad` chord detection.
  - *Out of Scope:* No visual theme rewrite, no $(m, o)$ clocks, no Shell mode, no floating windows or app registry.
- **Dependencies:** Current `atrium` + `lotus-core` tree.
- **Deliverables:** Automated regression coverage for `lib/layout.js`, `lib/dock.js`, `lib/game_overlays.js`, `lib/plugin_context.js`, `nest_apply_game_mode`, and plugin IPC before touching shell transitions.
- **Required Tests & Verification:**
  - `npm test` (`node --test test/*.test.js`: `layout.test.js`, `nav_slots.test.js`, `game_overlays_well.test.js`, `dock_header_actions.test.js`, `upscale.test.js`, `plugin_packaging.test.js`, plus overlay mode/IPC regression tests).
  - `cargo test` in `lotus-core` (`pacing`, `layout`, `wayland::*`, `origin`, `userscripts`).
  - Manual Gamescope smoke test: `F12` and Start+Select toggle, `perf-hud`, `discord-sidecar`, `scaling-sharpening`, and VRR passthrough at `game_mode = true`.
- **Win Condition ("Stage Complete"):** `npm test` and `cargo test` pass 100%, and a live nested Gamescope session opens/closes Overlay and passes through to the game with zero behavioral regressions.
- **Regression Risks:** Breaking `perf-hud` / `discord-sidecar` / `scaling-sharpening` pane placement or `F12` / Start+Select passthrough.

### Stage 2: Presentation Group, Track Player & Input Map
- **Scope:**
  - *In Scope:* Lotus presentation group (rounded-rect clip, tint, uniform scale) and the opaque track player; Atrium's $(m, o)$ policy on top of that player (seven logical states, including `Scrubbing`; Freeze-on-Close; reopen-interrupt; `120ms` reduced-motion crossfade that lands the clocks on the same settled values); GL-side derived channels from Section 3.4 with chrome at opacity only; input map (transition states replace it on entry and at `settle()`; `pass-to-primary` does not move keyboard focus or `Activated`); move contribution panes from the `drawer` band onto the plugin shell band. New scene commands use plain scalars. The $S$ formula, including the `0.85` floor, is part of the group scale Atrium submits.
  - *Out of Scope:* Matte theme rewrite, tray-width and dock-height tracks, output-fallback dock placement, floating window chrome, application registry, gamepad `Exclusive`, the `EngineCommand` `winit` type purge, native DRM.
- **Dependencies:** Stage 1 green.
- **Deliverables:** Presentation group, track player, input map, Atrium clock policy, contribution-pane reband. Screen-space chrome fades as opacity. Tray width and dock height are Stage 3.
- **Required Tests & Verification:**
  - `npm test` additions (`test/scene_clocks.test.js`): golden table for Section 3.4; `REV = 1.25`; `Math.min(50, dt)` clamp; Freeze-on-Close and reopen-interrupt; scrub holds `oDir` at `0` and resumes from the scrubbed value (`50%` or `800px/s`); reduced-motion settle lands on `0`/`M_T` and `0`/`O_T`.
  - `cargo test` in `lotus-core`: presentation-group clip never affects non-member surfaces; zero `xdg_toplevel.configure` during visual scale; replacing the input map cancels the active pointer sequence; `pass-to-primary` leaves `Activated` unchanged.
  - Live Gamescope check for the stage gate: Section 9 items for constant tint across $m$, close from Overlay, close mid-transition, reopen into the last mode, mid-flight interrupt, and `o = 0` VRR passthrough. Reduced-motion input lock is checked with the reduced-motion follow-up if that work leaves this stage.
- **Win Condition ("Stage Complete"):** The presentation group, track player, input map, and full-motion $(m, o)$ policy are in. The game card scales without a visual snap or a configure storm. Screen-space layers never inherit the game clip. `o = 0` returns to direct passthrough on the frame tint hits `0`. Reduced-motion and the contribution-pane reband are in scope, and they are not part of this gate.
- **Slip cut:** Stage 2 is a lot, and the scale/clip/passthrough gate is the first time those primitives are real. If that gate slips, reduced-motion and the contribution-pane reband come out of this stage. The gate stays closed. Reduced-motion becomes its own follow-up once the full-motion clocks settle. The reband still has to land before Stage 5 gives any window a `drawer` z; it can move with Stage 3. Stage 3 and Stage 4 do not depend on either cut.
- **Regression Risks:** Clip leakage into screen-space layers; VRR passthrough regression at `o = 0`; a JS frame loop and the track player both integrating $o$ (the Section 3.4 sample invariant is the rule that forbids this, and Stage 3 is where it gets enforced on DOM tracks).

### Stage 3: Shell Chrome, Matte Theme & Output Fallbacks
- **Scope:**
  - *In Scope:* Adwaita-matte tokens in place of the Botanical glass theme; `32px` Top Bar; `60px × 60px` Anchor; Actions Tray and Vertical Dock as DOM tracks from Section 4 (tray width, dock height, anchor-icon crossfade, icon stagger), applied by reading the latest track-player sample each frame (Section 3.4 sample invariant: `atrium/ui/` does not hold or integrate a clock across a frame boundary); output-fallback layout (`outputW < 960`, portrait, $S$ floored at `0.85`, `availDockH < 137px`) including the `16px` window-placement inset when the dock overlays the card.
  - *Out of Scope:* Floating window chrome and focus, application registry / `app_dock.js` population, gamepad `Exclusive`, native DRM.
- **Dependencies:** Stage 2 track player and presentation group.
- **Deliverables:** Matte theme, switcher chrome, DOM track application, fallback geometry solver.
- **Required Tests & Verification:**
  - `npm test` additions (`test/output_fallbacks.test.js`, DOM-track cases in `test/scene_clocks.test.js`): stagger step, $H_d$ formula, tray width `0` at $m = 200$, dock height complete at $m = 330$, `< 960px` / `< 137px` fallbacks, $S$ floor `0.85`.
  - Live Gamescope check: Section 9 timeline checkpoints and output-geometry fallbacks. Close from Shell keeps $m$ frozen so the dock fades instead of collapsing.
- **Win Condition ("Stage Complete"):** Theme, tray, and dock follow the Section 4 tracks with no snap. Narrow and short outputs use the fallback layout, and the dock does not cover a freshly placed window origin.
- **Regression Risks:** Theme change masking a transition bug; fallback placement still using the `84px` clear margin; a shell pane caching the previous sample and advancing it itself, so DOM tracks and the track player both integrate $o$.

### Stage 4: Gamepad Route
- **Scope:**
  - *In Scope:* Lotus `GamepadRoute` (`Mirror` / `Exclusive`) from Section 6.4. `Exclusive` uses InputPlumber when `org.shadowblip.InputPlumber` is on the session bus, and returns unavailable (staying on `Mirror`) otherwise. Connection-scoped claim, startup reset of a latched claim, composite-device target. Atrium requests the route when $o$ leaves and returns to `0`. `SetGameMode` stops selecting pad policy.
  - *Out of Scope:* `EVIOCGRAB`, native DRM/`libinput`, session ownership, `wl_touch` mode switching.
- **Dependencies:** Stage 2 open/close transitions. Independent of Stage 3 and Stage 5, and can proceed in parallel with either.
- **Deliverables:** Gamepad route primitive, Atrium open/close policy calls, fake-bus test double.
- **Required Tests & Verification:**
  - Unit tests with a fake bus: `Exclusive` intercepts and neutrals when the name is present; `Exclusive` stays `Mirror` when it is absent or the call fails; no grab ioctl on either path; startup clears a latched claim; dropping the connection releases intercept.
  - Hardware soak, skipped when InputPlumber is not installed: 20+ rapid open/close cycles leave the virtual pad mounted, with no stuck axis and no dropped node.
- **Win Condition ("Stage Complete"):** Open Atrium parks the pad where Plumber is installed, and behaves as today's read-only watcher everywhere else. Closing returns the same node to the game.
- **Regression Risks:** Parking a physical device instead of the game's composite target; a crash leaving intercept latched; `SetGameMode` still implying a grab retry.

### Stage 5: Shell Window Management, Server-Side Chrome, Focus Policy & Target-Aware Input
- **Scope:**
  - *In Scope:* `40px` `--surface-base` server-side titlebar (`xdg_decoration`, client decorations suppressed, including Xwayland) + Amber Pin-to-Overlay control; `Non-Pinned` and `Pinned` screen-space window bands, with lowering kept inside the band; centered/cascaded placement, including the narrow-fallback `16px` dock inset; titlebar drag and `overlay_resize.rs` touch/mouse grips (`320×240` min, Scene Area max); polite `xdg_toplevel.close`; minimize/restore; `xdg_popup`/transient/modal stacking; MRU focus policy and crash/close fallback; OSK focus preservation; target-aware `22px` emulated-touch arbitration (unified with `ui/drag_scroll.js`); transition-start pointer cancellation; settled input-map updates on move, resize, and layout change.
  - *Out of Scope:* Application registry/catalog, 9-Dot App Grid, explicit process-group lifecycle (`SIGTERM`/`SIGKILL`), native DRM/`libinput`.
- **Dependencies:** Stage 2 presentation group, screen-space layers, and input map. Stage 3's fallback inset is required for the narrow-layout placement rule.
- **Deliverables:** Window chrome and management contract, MRU focus controller, OSK focus integration, target-aware pointer arbiter.
- **Required Tests & Verification:**
  - `npm test` additions (`test/window_manager.test.js`, `test/focus_policy.test.js`): Z-order sub-bands, cascade/clamp bounds, fallback inset, minimize/restore rect preservation, modal focus lock, MRU promotion on close/minimize/crash, and target-aware gesture arbitration.
  - `cargo test` in `lotus-core`: `overlay_resize.rs` touch/mouse grip bounds and Wayland focus/activation invariants (background apps stay `Activated = false` in `Closed` so D-Bus `Notify` keeps firing).
  - Live Gamescope check: Section 9 items for pinned `1:1` invariance, focus loss and crash recovery, and target-aware touch plus transition pointer cancel.
- **Win Condition ("Stage Complete"):** Multiple floating and pinned Wayland/Xwayland windows can be dragged, resized, minimized, pinned across Overlay and Shell, and closed or crashed with one titlebar, no dangling focus, no scroll-versus-slider or titlebar conflicts, and unbroken D-Bus notifications in `Closed`.
- **Regression Risks:** Dangling Wayland keyboard/pointer focus (`wl_keyboard::leave` / `Activated` desync suppressing D-Bus notifications); `ui/drag_scroll.js` double-handling scroll events; double titlebars where a client ignores `xdg_decoration`.

### Stage 6: Application Identity, Instance Lifecycle & App Dock Integration
- **Scope:**
  - *In Scope:* In-process Application Registry and Instance Table in `atrium/lib/app_dock.js` (leaving `lib/dock.js` as the contribution registry); app-dock slot binding, pinned absorption, running-app overflow priority ($\min(437\text{px}, \text{availDockH})$), `140ms` settled $H_d$ tween, deferred mid-transition dock mutations; `'launching'` / `'running'` / `'closing'` / `'crashed'` states; multi-window slot raising/cycling; crash toast via `shellApi.notify()`; Quit App signals the spawned process group (`SIGTERM`, then `SIGKILL` after `3s`); 9-Dot App Grid.
  - *Out of Scope:* External supervisor daemon, native DRM/KMS/session ownership.
- **Dependencies:** Stage 5 window lifecycle and focus policy, Stage 3 dock chrome, and Stage 4 gamepad route (a Shell that swallows the pointer while the pad still drives the game is not daily-drivable).
- **Deliverables:** Application Registry and Instance Table, application-centric vertical dock and 9-Dot App Grid, deferred transition-mutation queue.
- **Required Tests & Verification:**
  - `npm test` additions (`test/app_registry.test.js`, `test/dock_instances.test.js`): pinned absorption, overflow priority, multi-window MRU cycling, launching deduplication, crash cleanup, process-group quit, and mid-`ModeTransition` deferred mutation flushing at `settle()`.
  - Live Gamescope soak test: launch, cycle, minimize, close (`xdg_toplevel.close`), quit (`SIGTERM`), and `SIGKILL`-crash multiple pinned and unpinned single- and multi-window apps, both while settled in Shell and mid-`ModeTransition`. Confirm child processes in the spawned group die with the instance.
- **Win Condition ("Stage Complete"):** Nested `atrium` is a feature-complete, daily-drivable Overlay and Shell under Gamescope, with no orphaned process groups, no mid-transition dock glitches, and the Section 9 checklist passing.
- **Regression Risks:** Orphaned grandchildren on quit; dock slot index drift during mid-flight transitions.

### Stage 7 `[Future]`: Native Session Ownership & "Bazzite Atrium" Micro-Shell (`atrium-shell`)

Once Stages 1–6 are solidified in nested mode, native session ownership is layered in three incremental sub-stages. The gamepad route from Stage 4 is already in place.

#### Stage 7a: `HostBackend` Seam & `backend-drm` Bring-Up
- **Scope:** Extract `HostBackend` / `HostOutput` / `HostInputEvent` inside `lotus-core` (`calloop::ping` wakeup, `winit`-free `EngineCommand`), add additive `backend-drm` Cargo feature (Smithay DRM/KMS + GBM + `libseat` + `libinput`), and implement offscreen EGL/GBM Servo `RenderingContext` sharing. Scene commands from Stage 2 are already plain scalars.
- **Required Tests & Win Condition:** `cargo test` passes for both default (`backend-winit`) and `--features backend-drm`. `atrium-shell` boots on a Linux TTY into DRM/KMS, composites Servo panes and a test Wayland client tear-free, and falls back cleanly to `--nested` (`winit`).
- **Regression Risks:** Servo offscreen EGL context sharing incompatibilities, KMS pageflip/VRR regressions, display hotplug races, and VT-switch edge cases.

#### Stage 7b: Native Touch Routing
- **Scope:** Mode-switched `libinput` routing (Gamescope-compatible `wl_pointer` emulation in `Closed`, native multi-touch `wl_touch` and Atrium edge gestures in `Overlay` / `Shell`). Gamepad parking stays the Stage 4 `GamepadRoute`.
- **Required Tests & Win Condition:** Unit tests for `HostInputEvent` mode switching. On handheld hardware, multi-touch works in Atrium views and does not leak into Game View. Rapid Overlay/Shell toggles still keep the Stage 4 pad route stable.
- **Regression Risks:** Unintended Steam edge-gesture interception in `Closed`. A second gamepad router that disagrees with Stage 4.

#### Stage 7c: Steam Session Compatibility Shim & Bazzite Session Packaging

This is the stage most likely to slip indefinitely. Steam's atom, overlay, and QAM expectations are an empirical moving target; they are not a stable spec. Stages 1–6 are the nested product, and they ship without waiting on 7c. Figuring the shim out has to leave nested `atrium` alone. The shared tree keeps shipping that target while we learn what Steam actually checks for.

- **Scope:** Minimal Gamescope X11/Wayland session compatibility shim for `steam -gamepadui -steamos3` (Steam Session Stack inside the Game Presentation Group: Steam UI + active game + Steam Overlay/QAM/OSK), empirical HDR `--bg-overlay-dim` calibration, and dual-target packaging (`atrium` nested + `atrium-shell` native from one repo).
- **Required Tests & Win Condition:** Cold-booting a Bazzite Atrium session lands in Steam Game Mode and behaves like stock Gamescope (Steam button, QAM, edge swipes, game launch and exit, VRR scanout) until Atrium's overlay toggle is invoked. Nested `atrium` keeps passing the Stage 1–6 tests. A 7c change that needs a nested behavior change waits until we reopen Stages 1–6 on purpose.
- **Regression Risks:** Missing Steam X11/Wayland atoms breaking Steam Overlay/QAM/OSK routing or game focus handoff. Shim work leaking into the nested target and moving Stage 1–6 behavior.

---

## 9. Implementation Verification Checklist `[Proposed Acceptance Gates]`

- **Mode Switch at $o = 240$:** Tint alpha (`0.70`) remains completely constant across every frame of $m$.
- **Close from Overlay ($m = 0$):** Only tint, chrome, and top bar animate; game scale stays locked at `1.0`.
- **Close from Shell ($m = 350$):** Game expands smoothly back to `1.0` while tint and chrome fade out; $m$ stays frozen at `350` so the dock does not collapse.
- **Close During Active Mode Transition ($m = 150, \ m_{\text{dir}} = +1 \rightarrow$ `closeAtrium()`):** `mDir` freezes immediately, game expands smoothly from its current scale without dock collapse, and reopening snaps $m$ cleanly to `lastMode` with zero visual snap.
- **Reopen into Shell:** Only $o$ animates, with zero mode-switch animation visible.
- **Timeline Checkpoints:** At $m = 120$, plugin pieces are at `0` alpha and non-pinned windows begin fading in. At $m = 200$, the game card sits at scale $S$ with `16px` radius, tray width is `0`, and the `84px` right void margin is clear. The dock body finishes rising at $m = 330$.
- **Open Scrub:** While the finger is down, `oDir` stays `0` and $o$ follows finger travel. Release at or above `50%`, or at `800px/s` downward, settles open from that value. Otherwise it settles closed. Releasing does not jump $o$ before the settle track starts.
- **Gamepad Route:** With InputPlumber on the bus, $o$ leaving `0` parks the game's composite device and $o$ returning to `0` restores it, with the node still mounted. With InputPlumber absent, the route stays `Mirror` and no grab is attempted.
- **Pinned Window `1:1` Invariance:** Pinned windows remain at exact `1:1` screen-space coordinates in both Overlay and Shell, never scale or clip with the Game Presentation Group, and render above the game tint and non-pinned windows.
- **Shell Backdrop Isolation:** Tapping the scaled game card or void in Shell mode reaches nothing and never flips modes.
- **Mid-Flight Interrupt:** Tapping the Anchor at $m = 150$ reverses cleanly with zero visual snap and updates `lastMode`.
- **Focus Loss & Crash Recovery:** Closing, minimizing, or crashing the focused Shell window immediately promotes the next visible MRU window (or clears focus to shell chrome) with zero dangling focus.
- **Target-Aware Touch & Transition Cancel:** Sliders scrub immediately on press, titlebars drag without scrolling, dock slots ignore scroll gestures $\ge 22\text{px}$, and starting any transition cancels active drags/presses cleanly.
- **Output Geometry Fallbacks:** Narrow/portrait outputs (`< 960px` wide) keep $S \ge 0.85$ with dock overlay separation, and short viewports ($\text{availDockH} < 137\text{px}$) fall back cleanly to the 9-Dot Grid slot.
- **Reduced-Motion Input Lock:** Under `prefers-reduced-motion`, outgoing elements cannot receive clicks/taps during the `120ms` crossfade, and incoming windows become interactive only at `settle()`.
- **Direct Passthrough at $o = 0$:** Compositor drops out of composited mode on the exact frame tint reaches `0`, and native HUD pills remain in their exact gameplay positions.
