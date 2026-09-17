# Target-hardware validation (media server · camera · P2.9 LED wall)

Not yet performed. Automated tests and headless-browser checks do not replace this session.

## Start

```bash
npm install
npm run agent:install     # only if PC Control Mode will be tested
npm run build
npm start                 # http://localhost:3000  → Event Mode at http://localhost:3000/event
```

Use Chrome on the media-server PC, output to the LED processor. Operator panel: `Alt+Shift+O`.

## Recording each step

1. Operator panel → **Validation** → **Reset metrics**.
2. Perform the step for ~30 s.
3. **Copy report** → paste into the log (one JSON block per step, labelled with the step number).

## Checklist

| # | Step | Pass criteria | Record |
|---|------|---------------|--------|
| 1 | Chrome fullscreen on the LED output (`Alt+Shift+F`) | No browser UI visible on the wall | Output resolution, DPR |
| 2 | Display calibration (`Alt+Shift+D`) | Red border + blue corners fully visible, circle round, green bar smooth | Area size, aspect, refresh Hz |
| 3 | Set interaction-area insets to the visible wall region | Border sits exactly on the visible edge | Inset values |
| 4 | Cursor size from the guest position | Cursor clearly visible at viewing distance | Cursor scale |
| 5 | Measure display + camera latency (camera pointed at the wall, lights dimmed) | ≥ 3 flashes detected | Latency ms |
| 6 | Mount camera at guest position; Camera calibration (`Alt+Shift+K`) | Lighting "good", hand detected ≥ 85 %, all 6 gestures tick | Hand size, confidence, lighting values |
| 7 | Balanced mode, Genesis scene, one guest pointing | No visible cursor jitter when still | FPS, detect avg/p95, latency avg/p95, frame p95, governor level, render resolution |
| 8 | Repeat step 7 in Low-latency mode | Same | Same |
| 9 | Point at menu cards / products / cities | Cursor reaches all four corners of the area | Notes |
| 10 | Fist select ×10 | Exactly 10 selects, "SELECT" confirmation each time | Missed / extra selects |
| 11 | Point → thumbs up/down ×10 | No accidental select | Accidental selects |
| 12 | Pinch drag (Showcase rotate, Globe spin) | GRAB / DROP confirmations, no stuck drag | Notes |
| 13 | Thumb navigate up/down | One step per gesture, repeats while held | Notes |
| 14 | Palm swipe left/right ×10 incl. natural return stroke | One scene change per swipe | Extra/missed switches |
| 15 | Palm held at top 1 s | Menu opens; fist on card opens it | Notes |
| 16 | Guest steps 0.5 m closer / farther | Reach stays similar, no false selects | Hand size at each distance |
| 17 | Second person in the background | Background person ignored | Notes |
| 18 | Lights dimmed / backlight from the wall | Tracking holds or status says "Hold your hand steady" | Confidence, noise |
| 19 | Walk away 10 s | Idle / attract screen | Notes |
| 20 | Reset tracking during a pinch drag (`Alt+Shift+R`) | Drag released, no select, fresh calibration required, "Point and hold still" | Notes |
| 21 | Unplug / replug camera | Error screen, automatic retry recovers | Recovery time |
| 22 | 30-minute soak in Balanced mode | No FPS decay, no errors, long tasks 0 | Report at 0 / 15 / 30 min |
