# J.A.R.V.I.S — Neural Core

> **Setup & handover (Arabic):** [docs/SETUP-AR.md](docs/SETUP-AR.md) · health check of every feature: `npm run doctor`

A personal AI **brain** you talk to and that talks back — not a web page. Open it and you get a living neural core: a particle sphere that breathes with your voice, a brain-shaped synapse graph that fires while it thinks, data streaming up from a silicon die, and an orbit of your connected systems that light up as JARVIS reaches into them.

```
 you ──voice──▶ ears (speech recognition, wake word "Jarvis", barge-in)
                 │
                 ▼  Capture → Classify → Route → Process → Respond → Human gate   (live pipeline on screen)
           ┌─────────────────────────────────────────────────────────────┐
           │ BRAIN  Claude Opus 5.5 · adaptive thinking · streaming tools │
           │  memory ⟷ corrections ⟷ tasks ⟷ knowledge ⟷ web ⟷ EventOps  │
           │  ⟷ MCP (mail, calendar, drive, GitHub…)                      │
           └─────────────────────────────────────────────────────────────┘
                 │
 you ◀──voice── mouth (speaks from the first clause, gapless sentence queue, while the answer streams)
```

| | |
| --- | --- |
| **Talk** | Say “Jarvis, …” (wake-word mode) or switch to *Conversation* mode. `Space` = talk now, `Esc` = stop, `/` = type, `M` = mute. English and Arabic. Interrupt it any time by saying “Jarvis”. |
| **Accurate by design** | Facts about you and your work come only from tools and memory — never guessed. It names its source, says when a connector is missing, and asks before anything that would send, buy or delete. |
| **Learns** | Tell it something once and it remembers. Say it was wrong — or press ▼ and type the right answer — and that **correction** overrides its beliefs in every future conversation. *Inspect memory* shows (and forgets) everything it knows. |
| **Connected** | Memory, tasks, your notes folder, web search, read-only HTTP connectors to work systems (EventOps), and any remote MCP server (Gmail, Calendar, Drive, GitHub, Notion…). |
| **Measured** | `npm run eval:brain` runs accuracy evals (no invented facts, corrections win, honest about missing connectors, spoken style, Arabic…). Add a case whenever it gets something wrong. |
| **Installable** | Chrome/Edge → *Install JARVIS*: it opens fullscreen like a desktop app. |

### The brain: Hermes — a reasoning core and an accuracy core

JARVIS runs on **Hermes** (Nous Research's open models) through [Ollama](https://ollama.com/download) on your own computer: no API key, no cost, works offline, nothing leaves your machine. Each question goes through two models:

1. **Reasoning core** (`HERMES_THINK_MODEL`) — thinks: works out what you want, which facts are needed and where they must come from, which tools to call, what to verify. It has no tools and never answers you. Its thinking streams into the HUD.
2. **Accuracy core** (`HERMES_MODEL`) — executes: follows the plan, calls the tools (memory, tasks, notes, connectors), checks the results and gives the answer. The plan is guidance, never a source of facts.

Greetings skip the reasoning core (faster); if the reasoning model is missing, the accuracy core answers alone.

**With OpenRouter credit (strongest):** put your key in `.env.local` and restart:

```
OPENROUTER_API_KEY=sk-or-v1-...
```

Both cores then run on **free models first** — `nvidia/nemotron-3-ultra-550b-a55b:free`, then `google/gemma-4-31b-it:free` — and only when every free model is busy or rate-limited on **paid Hermes 4 405B** (`nousresearch/hermes-4-405b`, ~$1 / $3 per million tokens), with an on-screen notice whenever credit is used (`HERMES_PAID_FALLBACK=off` to never pay). OpenRouter's free tier allows 50 requests a day, or 1000 a day once $10 of credit has been bought in total; a chat or simple question takes 1–2 requests, a planning question about 3. A model that answers 429 rests for a minute, a free model that has not produced its first word after 7 s hands over to the next free one (never to paid), and the reasoning core only runs for planning/comparing/analysing questions, with a 12 s budget. `npm run latency` measures time to first token, first spoken sentence and total, per model and per path. Free model providers must be allowed in openrouter.ai/settings/privacy. `HERMES_MODEL` / `HERMES_THINK_MODEL` take comma-separated chains if you want other models. If OpenRouter fails or the credit runs out, local Ollama Hermes answers instead (when installed). The boot log shows each core, where it runs, the remaining credit (for keys with a limit) and the offline backup. Set a spending limit on the key in the OpenRouter dashboard. With OpenRouter, your questions and the memory briefing are sent to OpenRouter and the model host.

**Free & offline:** no key — Ollama on this PC:

```bash
ollama pull hermes3
```

Both cores then use `hermes3`. With a strong GPU, give the reasoning core a bigger thinking model, e.g. the community Hermes 4.3 build (36B, ~24 GB+ VRAM), in `.env.local`:

```
HERMES_THINK_MODEL=MonomythDevelopment/hermes-4.3-36b-tools
```

Measure which setup is more accurate on your own questions (free): `npm run eval:brain` vs `npm run eval:brain -- --no-think`. For long memories set the Ollama environment variable `OLLAMA_CONTEXT_LENGTH=16384` and restart Ollama.

Not available on Hermes: web search and Mail/Calendar (those are Claude API features). **Claude** stays optional: set `ANTHROPIC_API_KEY` and a brain button appears (and `JARVIS_PROVIDER=auto` makes Claude primary with Hermes as automatic fallback).

### It watches your back

**Needs you** (left panel) lists what needs your attention right now — overdue and due tasks, GitHub review requests, failing CI on your main branches, issues assigned to you that went quiet, and Notion database items past their due date. It is rule-based (no model calls, so it costs nothing and never invents an item), refreshes every 10 minutes, and JARVIS reads the top items to you when you engage. Each item has **Ask JARVIS** (one click to get help with it) and **Open**. Ask "what am I missing?" at any time.

Connect your work in `.env.local` (all read-only — JARVIS never writes to these services):

```
GITHUB_TOKEN=github_pat_...   # fine-grained, read-only: Contents, Issues, Pull requests, Actions, Metadata
NOTION_TOKEN=ntn_...          # internal integration; share pages/databases with it (⋯ → Connections)
```

Then JARVIS can list your projects, summarise a repository's activity, search issues and PRs, search and read Notion pages.

**Outlook (company mail & calendar) through n8n.** The n8n workflow *JARVIS · Outlook bridge (read-only)* uses the Outlook sign-in already in your n8n and answers JARVIS on a webhook protected by a shared secret — it can read the inbox, search mail and list upcoming meetings; it never sends, moves or deletes. With `N8N_OUTLOOK_URL` + `N8N_WEBHOOK_SECRET` set, JARVIS gets `email_inbox`, `email_search` and `calendar_upcoming`, and *Needs you* adds unread important/flagged mail and meetings starting in the next three hours. With `N8N_BASE_URL` + `N8N_API_KEY`, it also lists your automations and warns about workflows that failed in the last 24 hours.

**Meetings in any language (Cicada).** [Cicada](https://github.com/wquguru/cicada) (free, open source) gives live translated subtitles, meeting notes and push-to-talk interpreting in Teams, Zoom, Meet or any call — it listens to the computer's sound, so nothing joins the meeting. Turn on its *Settings › General › Save to folder* and set `JARVIS_MEETINGS_DIR` to that folder: JARVIS then lists, searches and quotes your meetings (`meetings_recent`, `meeting_read`, `meetings_search`), and open action items from the last week appear in *Needs you*. JARVIS only reads those files.

**Voice:** JARVIS prefers a calm British male natural voice (Edge: Ryan or Thomas; Arabic: Shakir). Pick any voice and speed under ⚙ in the command bar.

### Start

```bash
npm install
ollama pull hermes3                                  # the free brain (Ollama must be installed)
npm run dev                                          # http://localhost:3000 → ENGAGE
```

Configuration lives in `.env.example` (model, effort, your name, timezone, knowledge folder, connectors, MCP servers). Data stays in `.jarvis/` on your machine (git-ignored).

**Security.** The brain can read your memory and spend your API credits, so it only answers `localhost` until you set `JARVIS_ACCESS_TOKEN` (then every request needs that key — the UI asks once). HTTP connectors are GET-only, never follow redirects (your token never leaves the configured host), and reject path tricks. Tool inputs are schema-validated before anything runs.

**Under the hood.** `src/brain/server/brain.ts` — streaming tool-use loop (Claude Opus 5.5, adaptive thinking with streamed reasoning summaries, server-side refusal fallback, prompt caching of the stable prompt, parallel tool calls). `tools.ts` — the deterministic tools. `memory.ts` — memory, corrections, tasks, feedback (atomic JSON). `src/brain/client/orb.ts` — three.js neural core (custom GLSL, bloom). `voice.ts` / `speech.ts` — voice loop. `src/components/brain/BrainApp.tsx` — the HUD. Tests: `tests/brain*.test.ts` (including the live loop against a stand-in Messages API).

**EventOps.** Add it to `JARVIS_HTTP_CONNECTORS` once EventOps exposes read-only JSON endpoints for it (a token-scoped `/api/jarvis/*` is the natural next step — not built yet).

---

## Module: JARVIS Air (`/air`) — gesture control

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
npm run dev          # http://localhost:3000/air (gesture control) · / is the neural core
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
