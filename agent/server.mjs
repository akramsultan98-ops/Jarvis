#!/usr/bin/env node
/**
 * JARVIS Air — local control agent.
 *
 * Browsers cannot move the operating system cursor, so the web app streams gesture actions
 * (move / click / drag / scroll / desktops / windows / return) over a localhost WebSocket to
 * this agent, which performs them with native input events.
 *
 * Security:
 *  - binds to 127.0.0.1 only
 *  - every connection must present the pairing code printed below
 *  - repeated wrong codes lock pairing for 60 seconds
 *  - browser Origin must be localhost or listed in AIR_ALLOWED_ORIGINS / --origin
 */
import { createServer } from "node:http";
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { WebSocketServer } from "ws";

const VERSION = "1.0.0";
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const PORT = Number(argValue("--port") ?? process.env.AIR_AGENT_PORT ?? 8765);
const OS = platform();
const OS_LABEL = OS === "darwin" ? "macOS" : OS === "win32" ? "Windows" : "Linux";
const extraOrigins = [argValue("--origin"), ...(process.env.AIR_ALLOWED_ORIGINS ?? "").split(",")]
  .map((o) => o?.trim().replace(/\/$/, ""))
  .filter(Boolean);

// ---------------------------------------------------------------------------------------------
// Pairing code (persisted so you only pair a browser once)
// ---------------------------------------------------------------------------------------------
const CONFIG_PATH = join(homedir(), ".jarvis-air-agent.json");
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function loadToken() {
  if (process.env.AIR_AGENT_TOKEN) return process.env.AIR_AGENT_TOKEN.trim().toUpperCase();
  if (!args.includes("--new-code") && existsSync(CONFIG_PATH)) {
    try {
      const saved = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      if (typeof saved.token === "string" && saved.token.length >= 8) return saved.token;
    } catch {
      /* regenerate */
    }
  }
  const token = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  try {
    writeFileSync(CONFIG_PATH, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  } catch {
    /* non-fatal: code just won't persist */
  }
  return token;
}
const TOKEN = loadToken();

function originAllowed(origin) {
  if (!origin) return true; // non-browser clients (curl, scripts)
  try {
    const u = new URL(origin);
    if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
  } catch {
    return false;
  }
  return extraOrigins.includes(origin.replace(/\/$/, ""));
}

// ---------------------------------------------------------------------------------------------
// Native input
// ---------------------------------------------------------------------------------------------
let nut;
try {
  nut = await import("@nut-tree-fork/nut-js");
  nut.mouse.config.autoDelayMs = 0;
  nut.mouse.config.mouseSpeed = 100000;
  nut.keyboard.config.autoDelayMs = 0;
} catch (err) {
  console.error("\n[air-agent] Native input library failed to load:", err.message);
  console.error("[air-agent] Run `npm install` inside the agent folder.\n");
  process.exit(1);
}
const { mouse, keyboard, screen, Key, Button, Point } = nut;

const SHORTCUTS = {
  darwin: {
    left: [Key.LeftControl, Key.Left],
    right: [Key.LeftControl, Key.Right],
    windows: [Key.LeftControl, Key.Up],
    return: [Key.Escape],
  },
  win32: {
    left: [Key.LeftControl, Key.LeftSuper, Key.Left],
    right: [Key.LeftControl, Key.LeftSuper, Key.Right],
    windows: [Key.LeftSuper, Key.Tab],
    return: [Key.Escape],
  },
  linux: {
    left: [Key.LeftControl, Key.LeftAlt, Key.Left],
    right: [Key.LeftControl, Key.LeftAlt, Key.Right],
    windows: [Key.LeftSuper],
    return: [Key.Escape],
  },
}[OS] ?? null;

// macOS scroll events are in pixels; Windows/Linux in wheel notches.
const PIXELS_PER_SCROLL_STEP = Number(process.env.AIR_SCROLL_PIXELS_PER_STEP ?? (OS === "darwin" ? 1 : 60));

let screenSize = { width: 1920, height: 1080 };
async function refreshScreenSize() {
  try {
    screenSize = { width: await screen.width(), height: await screen.height() };
  } catch {
    /* keep previous */
  }
}
await refreshScreenSize();
setInterval(refreshScreenSize, 10_000).unref();

const toScreen = (x, y) =>
  new Point(
    Math.round(Math.min(1, Math.max(0, x)) * (screenSize.width - 1)),
    Math.round(Math.min(1, Math.max(0, y)) * (screenSize.height - 1)),
  );

async function pressCombo(keys) {
  await keyboard.pressKey(...keys);
  await keyboard.releaseKey(...keys.slice().reverse());
}

function run(cmd, cmdArgs) {
  return new Promise((resolve) => {
    execFile(cmd, cmdArgs, { timeout: 4000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

async function checkAccessibility() {
  if (OS !== "darwin") return true;
  // Posting input events requires Accessibility permission for the terminal running this agent.
  const out = await run("osascript", ["-l", "JavaScript", "-e", "ObjC.import('ApplicationServices'); $.AXIsProcessTrusted()"]);
  if (out === "true") return true;
  if (out === "false") return false;
  return null;
}

let buttonDown = false;
let scrollRemainder = 0;

async function perform(action) {
  switch (action.type) {
    case "move":
      await mouse.setPosition(toScreen(action.x, action.y));
      return "moved";
    case "click":
      if (typeof action.x === "number") await mouse.setPosition(toScreen(action.x, action.y));
      await mouse.click(Button.LEFT);
      return "click applied";
    case "dragStart":
      if (typeof action.x === "number") await mouse.setPosition(toScreen(action.x, action.y));
      await mouse.pressButton(Button.LEFT);
      buttonDown = true;
      return "drag started";
    case "dragEnd":
      if (typeof action.x === "number") await mouse.setPosition(toScreen(action.x, action.y));
      if (buttonDown) await mouse.releaseButton(Button.LEFT);
      buttonDown = false;
      return "drag released";
    case "scroll": {
      scrollRemainder += Number(action.dy) / PIXELS_PER_SCROLL_STEP;
      const steps = Math.trunc(scrollRemainder);
      if (steps === 0) return "scroll buffered";
      scrollRemainder -= steps;
      if (steps > 0) await mouse.scrollDown(steps);
      else await mouse.scrollUp(-steps);
      return "scroll applied";
    }
    case "desktop":
      if (!SHORTCUTS) throw new Error("Unsupported OS");
      await pressCombo(action.dir === "left" ? SHORTCUTS.left : SHORTCUTS.right);
      return "desktop applied";
    case "windows":
      if (!SHORTCUTS) throw new Error("Unsupported OS");
      await pressCombo(SHORTCUTS.windows);
      return "windows applied";
    case "return":
      if (!SHORTCUTS) throw new Error("Unsupported OS");
      await pressCombo(SHORTCUTS.return);
      return "return applied";
    case "check": {
      const p = await mouse.getPosition();
      await mouse.setPosition(new Point(p.x + 1, p.y));
      const moved = await mouse.getPosition();
      await mouse.setPosition(p);
      const accessibility = await checkAccessibility();
      if (accessibility === false) throw new Error("Accessibility permission missing");
      if (moved.x === p.x && moved.y === p.y && p.x < screenSize.width - 2) throw new Error("Cursor did not move");
      return "actions verified";
    }
    case "release":
      if (buttonDown) await mouse.releaseButton(Button.LEFT);
      buttonDown = false;
      return "released";
    default:
      throw new Error(`Unknown action: ${action.type}`);
  }
}

// Serialize native calls; collapse bursts of cursor moves to the latest position.
const queue = [];
let pendingMove = null;
let working = false;
async function pump() {
  if (working) return;
  working = true;
  try {
    while (pendingMove || queue.length) {
      if (pendingMove) {
        const move = pendingMove;
        pendingMove = null;
        await perform(move).catch(() => {});
        continue;
      }
      const { action, reply } = queue.shift();
      try {
        const detail = await perform(action);
        reply({ ok: true, detail });
      } catch (err) {
        reply({ ok: false, detail: err.message });
      }
    }
  } finally {
    working = false;
  }
}

// ---------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------
const http = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ name: "jarvis-air-agent", version: VERSION, os: OS_LABEL, websocket: `ws://127.0.0.1:${PORT}` }));
});

let failedAttempts = [];
const wss = new WebSocketServer({
  server: http,
  maxPayload: 16 * 1024,
  verifyClient: ({ origin }, done) => {
    if (originAllowed(origin)) return done(true);
    console.warn(`[air-agent] Rejected origin ${origin}. Allow it with --origin ${origin}`);
    done(false, 403, "Origin not allowed");
  },
});

wss.on("connection", (socket, req) => {
  let paired = false;
  const send = (msg) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(msg));
  const helloTimer = setTimeout(() => socket.close(4001, "Pairing timeout"), 10_000);

  socket.on("message", async (data) => {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }

    if (!paired) {
      if (msg.type !== "hello") return socket.close(4002, "Expected hello");
      const now = Date.now();
      failedAttempts = failedAttempts.filter((t) => now - t < 60_000);
      if (failedAttempts.length >= 5) {
        send({ type: "error", code: "locked", message: "Too many wrong codes. Try again in a minute." });
        return socket.close(4003, "Locked");
      }
      if (String(msg.token ?? "").trim().toUpperCase() !== TOKEN) {
        failedAttempts.push(now);
        send({ type: "error", code: "bad-token", message: "Pairing code does not match the agent." });
        return socket.close(4004, "Bad token");
      }
      paired = true;
      clearTimeout(helloTimer);
      send({
        type: "welcome",
        version: VERSION,
        os: OS_LABEL,
        screen: screenSize,
        accessibility: await checkAccessibility(),
      });
      console.log(`[air-agent] Browser paired (${req.headers.origin ?? "no origin"})`);
      return;
    }

    if (msg.type === "reset") {
      // Tracking session reset in the browser: drop anything queued so no stale click/drag runs, release the button.
      queue.length = 0;
      pendingMove = null;
      scrollRemainder = 0;
      queue.push({ action: { type: "release" }, reply: () => {} });
      pump();
      return;
    }
    if (msg.type === "move") {
      pendingMove = msg;
      pump();
      return;
    }
    if (msg.type === "ping") return send({ type: "pong", id: msg.id });

    queue.push({
      action: msg,
      reply: (result) => {
        if (msg.type !== "scroll") send({ type: "ack", id: msg.id, action: msg.type, os: OS_LABEL, ...result });
      },
    });
    pump();
  });

  socket.on("close", () => {
    clearTimeout(helloTimer);
    if (paired && buttonDown) {
      queue.push({ action: { type: "release" }, reply: () => {} });
      pump();
    }
  });
});

http.listen(PORT, "127.0.0.1", () => {
  const bar = "─".repeat(52);
  console.log(`\n${bar}\n  JARVIS Air agent ${VERSION} · ${OS_LABEL}`);
  console.log(`  Listening on ws://127.0.0.1:${PORT}`);
  console.log(`\n  Pairing code:  ${TOKEN}\n`);
  console.log(`  Allowed origins: localhost${extraOrigins.length ? ", " + extraOrigins.join(", ") : ""}`);
  if (OS === "darwin")
    console.log("  macOS: grant Accessibility to this terminal in\n  System Settings → Privacy & Security → Accessibility");
  console.log(`${bar}\n`);
});

http.on("error", (err) => {
  console.error(`[air-agent] ${err.code === "EADDRINUSE" ? `Port ${PORT} is already in use.` : err.message}`);
  process.exit(1);
});
