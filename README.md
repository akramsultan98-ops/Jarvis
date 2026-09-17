# JARVIS Air

Control your computer with your hands through the camera — the app from the reference video.

| Gesture | Action |
| --- | --- |
| ☝️ Point | Aim the cursor |
| ✊ Close hand | Click · (return, when windows are shown) |
| 🤏 Pinch | Drag |
| 👍 / 👎 Thumb | Scroll up / down — tuck thumb to stop |
| 🖐️ Palm ← / → | Switch desktops (swipe back to return) |
| 🖐️ Palm in top zone 1s | Show windows (Mission Control / Task View) |

Hand tracking (MediaPipe Hand Landmarker) runs **on-device** in the browser; video never leaves the machine.

## Architecture

```
Browser (Next.js, Vercel)                          Your computer
┌───────────────────────────────────────────┐      ┌───────────────────────────┐
│ camera → MediaPipe (WASM/GPU) → landmarks │      │ agent/server.mjs          │
│ GestureEngine → actions ──┬─ Practice desk│ ws:// │ 127.0.0.1:8765, paired    │
│                           └─ AgentClient ─┼─────▶│ nut-js → real cursor/keys │
└───────────────────────────────────────────┘      └───────────────────────────┘
```

- **Practice mode** (default): gestures drive a virtual cursor in a sandbox desktop (AirTube feed & player, drag Board, Targets, windows overview). Never moves the real cursor.
- **Computer control mode**: browsers cannot move the OS cursor, so actions go to a small local agent (`agent/`). It binds to `127.0.0.1` only, requires a pairing code, rate-limits wrong codes and only accepts localhost or explicitly allowed origins.

Key files: `src/lib/gestures.ts` (gesture engine), `src/hooks/useHandTracker.ts` (camera + tracking loop), `src/components/AirApp.tsx` (app), `src/components/PracticeDesk.tsx` (sandbox), `agent/server.mjs` (native control).

## Event Experience Mode (`/event`)

Fullscreen, gesture-driven experiences for LED walls, exhibitions, launches and brand activations. Open **http://localhost:3000/event** (or click **Event Experience Mode →** in the PC app). It never moves the system cursor.

| Gesture | In the experience |
| --- | --- |
| ☝️ Point | Spotlight cursor · hover |
| ✊ Fist | Select / confirm · (in menu: open highlighted scene, or close) |
| 🤏 Pinch + move | Drag · rotate · zoom |
| 👍 / 👎 Thumb | Next / previous value (repeats while held) |
| 🖐️ Palm swipe ← / → | Previous / next scene (with cooldown) |
| 🖐️ Palm held at top 1s | Scene menu |

Scenes (`src/event/scenes/`): **Genesis** (particle field), **Showcase** (3D product carousel), **Global Pulse** (data globe), **Light Canvas** (paint with light). Add a scene by implementing `Scene` and registering it in `scenes/index.ts`.

Architecture: the existing `useHandTracker` + `GestureEngine` feed `EventController` (`src/event/controller.ts` — confidence & distance gating, acquire delay, engagement hysteresis, per-command cooldowns, stepped thumb navigation, idle detection), which drives `StageRenderer` (`src/event/stage.ts` — scenes, cinematic transitions, HUD at display refresh rate).

Running an event:

1. Connect the presentation / media-server computer to the LED processor, open `/event` in Chrome.
2. **Start Experience** → fullscreen + camera. First run opens the 3-step **calibration** (position & lighting, reach, gesture check); re-run anytime.
3. **Operator panel**: `Alt+Shift+O` or triple-click the top-left corner — camera selection, mirror, confidence thresholds, far-guest filter, cooldowns, idle attract loop, brand title/tagline/colour, quality and render resolution, live FPS/confidence stats. Settings persist in the browser.
4. **Exit safely**: hold `Esc` (1.5 s), `Alt+Shift+Q` (with confirm), or the operator panel. Guests cannot exit with gestures. Presenter clickers (PgUp/PgDn) and ←/→ change scenes.

With no hand for the idle timeout the screen shows an attract state ("Raise your hand to begin") and optionally cycles scenes. If the camera drops, an error screen appears and retries automatically every 5 s. A screen wake lock keeps the display on.

## Tracking performance & reset

- **Pipeline:** camera → `MediaStreamTrackProcessor` → Web Worker (`public/workers/hand-landmarker.js`, MediaPipe GPU) → gesture engine → display-rate cursor animator. Falls back to main-thread detection where workers/VideoFrame are unsupported.
- **Smoothing:** 2D adaptive One Euro filter with a noise-adaptive leaky dead-zone and bounded prediction (never runs past the measured hand position). Benchmark: `npm run bench:smoothing`.
- **Sensitivity** drives cursor gain, smoothing strength, dead-zone, prediction and gesture thresholds together.
- **Live metrics:** `window.__jarvisPerf.stats()` (tracking FPS, detect ms, capture→cursor latency, render frame time, long tasks); shown in the Event operator panel.
- **Reset tracking** (PC: *Reset tracking* button or `Ctrl+Alt+R` / `⌃⌥⌘R`; Event: operator panel or `Alt+Shift+R`) clears runtime tracking state only — filters, landmarks, prediction, cursor anchor, pending click/drag/scroll, debounce, cooldowns and the calibration's hand-size reference. The agent drops queued actions and releases the mouse button. Nothing runs until the user points and holds still, and a fresh calibration is required. Settings and saved configuration are not changed.

## Large LED displays

Event operator panel → **Large display (LED wall)**:

- **Display calibration** (`Alt+Shift+D`): test pattern (edges, corners, grid, 1-px lines, motion bar for processor judder), resolution/aspect/refresh readout, **interaction area** insets for the visible part of the wall, **cursor size** preview, and **display + camera latency** measurement (point the camera at the wall).
- **Performance mode:** *Balanced* (adaptive quality governor) or *Low latency* (tracking first: lighter visuals, shorter transitions, maximum bounded prediction).
- **Uniform cursor gain** for any aspect ratio (ultra-wide, portrait), **strict click protection** (longer fist hold), **action confirmation** (SELECT / GRAB / DROP / NEXT / PREVIOUS on screen).
- Pixel pitch (e.g. P2.9) does not affect tracking; resolution, scaling, refresh rate, processor latency, camera distance and lighting do — those are what these tools calibrate.

## Run locally

```bash
npm install          # also self-hosts the MediaPipe WASM + hand model into public/
npm run dev          # http://localhost:3000
```

To control the real cursor:

```bash
npm run agent:install
npm run agent        # prints a pairing code
```

Then click **Control this Mac/PC** and enter the code. On macOS grant **Accessibility** to your terminal (System Settings → Privacy & Security → Accessibility) and make sure Mission Control shortcuts (⌃←/⌃→/⌃↑) are enabled.

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## Deploy to Vercel

1. Push the repo to GitHub and import it in Vercel (framework: Next.js — `vercel.json` is included), or run `npx vercel --prod`.
2. No environment variables are required. Optionally set `NEXT_PUBLIC_AIR_AGENT_URL`.
3. Vercel serves HTTPS, so the camera works on laptops and phones.
4. To control a computer from the deployed site, run the agent on that computer and allow the site's origin:

```bash
npm run agent -- --origin https://your-app.vercel.app
```

Chrome may ask to allow the site to access your local network — allow it. Safari/Firefox may block `ws://127.0.0.1` from HTTPS pages; use Chrome/Edge, or run the app locally for control mode.

## Environment variables

See `.env.example`. None are secret and none are required.

| Name | Where | Default |
| --- | --- | --- |
| `NEXT_PUBLIC_AIR_AGENT_URL` | web (build time) | `ws://127.0.0.1:8765` |
| `AIR_AGENT_PORT` | agent | `8765` |
| `AIR_ALLOWED_ORIGINS` | agent | localhost only |
| `AIR_AGENT_TOKEN` | agent | generated, saved in `~/.jarvis-air-agent.json` |
| `AIR_SCROLL_PIXELS_PER_STEP` | agent | `1` (macOS) / `60` |

## Keyboard shortcuts

`⌃⌥⌘` on macOS, `Ctrl+Alt` elsewhere: **P** pause · **C** camera · **M** mode · **F** floating preview · **K** calibrate · **← →** desktops · **↑** windows · **↓** return.
