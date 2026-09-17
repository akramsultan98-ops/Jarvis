"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";

export interface PracticeDeskHandle {
  stage: HTMLDivElement | null;
  setCursor: (c: { x: number; y: number; visible: boolean; pressed: boolean }) => void;
  ripple: (x: number, y: number) => void;
  bounce: (dir: -1 | 1) => void;
}

interface Props {
  desktop: number;
  overview: boolean;
  controlMode: boolean;
  controlLabel: string;
  onSelectDesktop: (index: number) => void;
  onCloseOverview: () => void;
  children?: React.ReactNode;
}

export const DESKTOPS = [
  { name: "AirTube", hint: "Scroll · click a video · play" },
  { name: "Board", hint: "Pinch to drag notes to Done" },
  { name: "Targets", hint: "Aim and close your hand to hit" },
] as const;

/* -------------------------------------------------------------------------------------------- */
/* Video library                                                                                */
/* -------------------------------------------------------------------------------------------- */

interface Video {
  id: number;
  title: string;
  art: string;
  duration: number;
  views: string;
  age: string;
  hue: number;
  captions: string[];
}

const VIDEOS: Video[] = [
  { id: 1, title: "Introducing Air 5.1", art: "Air 5.1", duration: 86, views: "636K views", age: "11 days ago", hue: 205, captions: ["This is Air.", "Your hands", "are the interface."] },
  { id: 2, title: "Hardware standard: AI operating physical equipment", art: "Hardware", duration: 132, views: "65K views", age: "2 weeks ago", hue: 18, captions: ["days.", "That can", "change everything."] },
  { id: 3, title: "An island's AI experiment", art: "Island's AI experiment", duration: 244, views: "182K views", age: "1 month ago", hue: 190, captions: ["A whole town", "tried it", "for a year."] },
  { id: 4, title: "The levels of an AI's thinking", art: "The levels of thinking", duration: 318, views: "467K views", age: "3 weeks ago", hue: 260, captions: ["Level one", "is recall.", "Level two is reasoning."] },
  { id: 5, title: "What if we could read a model's thoughts?", art: "Read thoughts?", duration: 401, views: "1.2M views", age: "2 months ago", hue: 330, captions: ["Inside the network", "features light up", "like constellations."] },
  { id: 6, title: "Project Glasswing", art: "Glasswing", duration: 199, views: "90K views", age: "5 months ago", hue: 160, captions: ["Transparent", "by design."] },
  { id: 7, title: "Gesture control: behind the scenes", art: "Behind the scenes", duration: 512, views: "354K views", age: "4 months ago", hue: 40, captions: ["We started", "with a webcam", "and a whiteboard."] },
  { id: 8, title: "How a small team ships with agents", art: "Small team, big ship", duration: 277, views: "221K views", age: "6 months ago", hue: 100, captions: ["Five people.", "Twenty agents."] },
  { id: 9, title: "Iron hands: building a holographic UI", art: "Holographic UI", duration: 356, views: "2.4M views", age: "1 year ago", hue: 185, captions: ["Point.", "Pinch.", "Swipe."] },
  { id: 10, title: "Calibrating hand tracking in 60 seconds", art: "Calibrate", duration: 61, views: "48K views", age: "3 days ago", hue: 285, captions: ["Trace your", "comfortable range."] },
  { id: 11, title: "On-device vision, explained", art: "On-device", duration: 423, views: "712K views", age: "8 months ago", hue: 220, captions: ["Nothing leaves", "your computer."] },
  { id: 12, title: "Designing for air: UX without touch", art: "UX without touch", duration: 389, views: "133K views", age: "9 months ago", hue: 10, captions: ["Big targets.", "Clear feedback.", "Forgiving gestures."] },
];

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function Thumb({ video }: { video: Video }) {
  const h = video.hue;
  return (
    <div
      className="thumb"
      style={{
        background: `radial-gradient(120% 80% at 20% 10%, hsl(${h} 85% 78%) 0%, transparent 55%),
          radial-gradient(90% 90% at 90% 90%, hsl(${(h + 40) % 360} 80% 55%) 0%, transparent 60%),
          linear-gradient(135deg, hsl(${h} 60% 45%), hsl(${(h + 300) % 360} 55% 25%))`,
      }}
    >
      <span className="thumb-art">{video.art}</span>
      <span className="thumb-dur">{fmt(video.duration)}</span>
    </div>
  );
}

function VideoCanvas({ video, playing, time }: { video: Video; playing: boolean; time: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const timeRef = useRef(time);
  useEffect(() => {
    timeRef.current = time;
  }, [time]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    const draw = () => {
      const w = (canvas.width = canvas.clientWidth * Math.min(2, devicePixelRatio));
      const hgt = (canvas.height = canvas.clientHeight * Math.min(2, devicePixelRatio));
      const t = timeRef.current;
      const h = video.hue;
      const g = ctx.createLinearGradient(0, 0, w, hgt);
      g.addColorStop(0, `hsl(${h} 55% ${14 + 6 * Math.sin(t / 5)}%)`);
      g.addColorStop(1, `hsl(${(h + 60) % 360} 50% 8%)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, hgt);
      for (let i = 0; i < 90; i++) {
        const a = i * 2.39996 + t * (0.15 + (i % 7) * 0.02);
        const r = (0.08 + ((i * 37) % 100) / 190) * Math.min(w, hgt);
        const x = w / 2 + Math.cos(a) * r * 1.3;
        const y = hgt / 2 + Math.sin(a * 1.1) * r * 0.8;
        ctx.beginPath();
        ctx.arc(x, y, (2 + (i % 5)) * (w / 600), 0, Math.PI * 2);
        ctx.fillStyle = `hsla(${(h + i * 3) % 360}, 90%, ${60 + (i % 20)}%, ${0.25 + 0.5 * Math.abs(Math.sin(t + i))})`;
        ctx.fill();
      }
      const caption = video.captions[Math.floor(t / 3) % video.captions.length];
      ctx.font = `600 ${Math.round(w / 28)}px ui-sans-serif, system-ui, sans-serif`;
      ctx.textAlign = "center";
      const tw = ctx.measureText(caption).width;
      ctx.fillStyle = "rgba(0,0,0,0.72)";
      ctx.fillRect(w / 2 - tw / 2 - 10, hgt * 0.82 - w / 40, tw + 20, w / 20);
      ctx.fillStyle = "#fff";
      ctx.textBaseline = "middle";
      ctx.fillText(caption, w / 2, hgt * 0.82);
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [video]);

  return <canvas ref={ref} className={`player-canvas ${playing ? "" : "is-paused"}`} aria-label={`Video: ${video.title}`} />;
}

function AirTube() {
  const [tab, setTab] = useState("Videos");
  const [sort, setSort] = useState<"Latest" | "Popular" | "Oldest">("Latest");
  const [openId, setOpenId] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [time, setTime] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const video = VIDEOS.find((v) => v.id === openId) ?? null;

  const sorted = useMemo(() => {
    const parseViews = (v: string) => parseFloat(v) * (v.includes("M") ? 1000 : 1);
    if (sort === "Popular") return [...VIDEOS].sort((a, b) => parseViews(b.views) - parseViews(a.views));
    if (sort === "Oldest") return [...VIDEOS].reverse();
    return VIDEOS;
  }, [sort]);

  useEffect(() => {
    if (!playing || !video) return;
    const id = setInterval(() => {
      setTime((t) => {
        if (t + 0.25 >= video.duration) {
          setPlaying(false);
          return video.duration;
        }
        return t + 0.25;
      });
    }, 250);
    return () => clearInterval(id);
  }, [playing, video]);

  const open = (id: number) => {
    setOpenId(id);
    setTime(0);
    setPlaying(true);
  };

  if (video) {
    return (
      <div className="app airtube">
        <div className="player-top">
          <button className="ghost-btn" onClick={() => { setOpenId(null); setPlaying(false); }}>
            ← Back
          </button>
          <span className="player-title">{video.title}</span>
        </div>
        <div className="player" data-air-click onClick={() => setPlaying((p) => !p)} role="button" aria-label={playing ? "Pause" : "Play"}>
          <VideoCanvas video={video} playing={playing} time={time} />
          {!playing && <div className="player-bigplay">▶</div>}
        </div>
        <div className="player-controls">
          <button className="icon-btn" onClick={() => setPlaying((p) => !p)} aria-label={playing ? "Pause" : "Play"}>
            {playing ? "❚❚" : "▶"}
          </button>
          <button className="icon-btn" onClick={() => setMuted((m) => !m)} aria-label={muted ? "Unmute" : "Mute"}>
            {muted ? "🔇" : "🔊"}
          </button>
          <span className="player-time">
            {fmt(time)} / {fmt(video.duration)}
          </span>
          <div
            className="player-progress"
            role="slider"
            aria-valuenow={Math.round(time)}
            aria-valuemin={0}
            aria-valuemax={video.duration}
            data-air-click
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              const clientX = e.clientX || r.left;
              setTime(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * video.duration);
            }}
          >
            <div className="player-progress-fill" style={{ width: `${(time / video.duration) * 100}%` }} />
          </div>
        </div>
        <div className="player-more" data-air-scroll>
          <p className="muted small">Up next</p>
          <div className="upnext">
            {VIDEOS.filter((v) => v.id !== video.id)
              .slice(0, 6)
              .map((v) => (
                <button key={v.id} className="upnext-item" onClick={() => open(v.id)}>
                  <Thumb video={v} />
                  <span>{v.title}</span>
                </button>
              ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app airtube">
      <div className="yt-search">
        <span className="yt-search-box">air labs</span>
      </div>
      <div className="yt-scroll" ref={scrollRef} data-air-scroll>
        <div className="yt-channel">
          <div className="yt-avatar">A/</div>
          <div>
            <div className="yt-name">Air Labs</div>
            <div className="muted small">@airlabs · 794K subscribers · 177 videos</div>
            <button className="pill-btn light">Subscribe</button>
          </div>
        </div>
        <div className="yt-tabs" role="tablist">
          {["Home", "Videos", "Shorts", "Live", "Playlists"].map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={`yt-tab ${tab === t ? "is-active" : ""}`} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
        <div className="yt-chips">
          {(["Latest", "Popular", "Oldest"] as const).map((s) => (
            <button key={s} className={`chip ${sort === s ? "is-active" : ""}`} onClick={() => setSort(s)}>
              {s}
            </button>
          ))}
        </div>
        <div className="yt-grid">
          {sorted.map((v) => (
            <button key={v.id} className="yt-card" onClick={() => open(v.id)}>
              <Thumb video={v} />
              <span className="yt-card-title">{v.title}</span>
              <span className="muted small">
                Air Labs · {v.views} · {v.age}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------------------------- */
/* Drag board                                                                                   */
/* -------------------------------------------------------------------------------------------- */

interface Note {
  id: number;
  text: string;
  x: number;
  y: number;
  color: string;
}

const INITIAL_NOTES: Note[] = [
  { id: 1, text: "Point to aim", x: 6, y: 12, color: "#ffd66b" },
  { id: 2, text: "Close hand to click", x: 30, y: 40, color: "#8bf0c8" },
  { id: 3, text: "Pinch to drag me", x: 8, y: 58, color: "#9fd0ff" },
  { id: 4, text: "Thumb to scroll", x: 34, y: 8, color: "#ffb3c8" },
  { id: 5, text: "Palm swipe desktops", x: 18, y: 76, color: "#d4b8ff" },
];

function DraggableNote({ note, onMove, onDrop, done }: { note: Note; onMove: (id: number, x: number, y: number) => void; onDrop: () => void; done: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const offset = useRef({ dx: 0, dy: 0 });

  const begin = useCallback((clientX: number, clientY: number) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    offset.current = { dx: clientX - r.left, dy: clientY - r.top };
    setDragging(true);
  }, []);

  // During a drag the note is moved by writing its style directly (moves arrive every display frame);
  // React state is committed once on release.
  const livePos = useRef<{ x: number; y: number } | null>(null);
  const move = useCallback((clientX: number, clientY: number) => {
    const el = ref.current;
    const board = el?.parentElement;
    if (!el || !board) return;
    const b = board.getBoundingClientRect();
    const x = ((clientX - offset.current.dx - b.left) / b.width) * 100;
    const y = ((clientY - offset.current.dy - b.top) / b.height) * 100;
    const pos = {
      x: Math.max(0, Math.min(100 - (el.offsetWidth / b.width) * 100, x)),
      y: Math.max(0, Math.min(100 - (el.offsetHeight / b.height) * 100, y)),
    };
    livePos.current = pos;
    el.style.left = `${pos.x}%`;
    el.style.top = `${pos.y}%`;
  }, []);

  const end = useCallback(() => {
    setDragging(false);
    if (livePos.current) onMove(note.id, livePos.current.x, livePos.current.y);
    livePos.current = null;
    onDrop();
  }, [note.id, onDrop, onMove]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handler = (e: Event) => {
      const { phase, clientX, clientY } = (e as CustomEvent).detail as { phase: string; clientX: number; clientY: number };
      if (phase === "start") begin(clientX, clientY);
      else if (phase === "move") move(clientX, clientY);
      else end();
    };
    el.addEventListener("airdrag", handler);
    return () => el.removeEventListener("airdrag", handler);
  }, [begin, move, end]);

  return (
    <div
      ref={ref}
      className={`note ${dragging ? "is-dragging" : ""} ${done ? "is-done" : ""}`}
      style={{ left: `${note.x}%`, top: `${note.y}%`, background: note.color }}
      data-air-draggable
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        begin(e.clientX, e.clientY);
      }}
      onPointerMove={(e) => dragging && move(e.clientX, e.clientY)}
      onPointerUp={() => dragging && end()}
      onPointerCancel={() => dragging && end()}
    >
      {done && <span className="note-check">✓ </span>}
      {note.text}
    </div>
  );
}

function Board() {
  const [notes, setNotes] = useState(INITIAL_NOTES);
  const boardRef = useRef<HTMLDivElement>(null);
  const [doneIds, setDoneIds] = useState<Set<number>>(new Set());

  const onMove = useCallback((id: number, x: number, y: number) => {
    setNotes((ns) => ns.map((n) => (n.id === id ? { ...n, x, y } : n)));
  }, []);

  const recompute = useCallback(() => {
    const board = boardRef.current;
    if (!board) return;
    const zone = board.querySelector(".dropzone")?.getBoundingClientRect();
    if (!zone) return;
    const ids = new Set<number>();
    board.querySelectorAll<HTMLElement>(".note").forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx > zone.left && cx < zone.right && cy > zone.top && cy < zone.bottom) ids.add(notes[i].id);
    });
    setDoneIds(ids);
  }, [notes]);

  const onDrop = useCallback(() => requestAnimationFrame(recompute), [recompute]);

  return (
    <div className="app board">
      <div className="board-head">
        <span>
          <strong>{doneIds.size}</strong> of {notes.length} in Done
        </span>
        <button
          className="ghost-btn"
          onClick={() => {
            setNotes(INITIAL_NOTES);
            setDoneIds(new Set());
          }}
        >
          Reset
        </button>
      </div>
      <div className="board-area" ref={boardRef}>
        <div className="dropzone">
          <span>Done</span>
        </div>
        {notes.map((n) => (
          <DraggableNote key={n.id} note={n} onMove={onMove} onDrop={onDrop} done={doneIds.has(n.id)} />
        ))}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------------------------- */
/* Targets                                                                                      */
/* -------------------------------------------------------------------------------------------- */

function Targets() {
  const [active, setActive] = useState(4);
  const [hits, setHits] = useState(0);
  const [misses, setMisses] = useState(0);
  const [best, setBest] = useState<number | null>(null);
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = performance.now();
  }, [active]);

  const hit = (i: number) => {
    if (i !== active) {
      setMisses((m) => m + 1);
      return;
    }
    const ms = performance.now() - shownAt.current;
    setBest((b) => (b === null ? ms : Math.min(b, ms)));
    setHits((h) => h + 1);
    let next = active;
    while (next === active) next = Math.floor(Math.random() * 9);
    setActive(next);
  };

  return (
    <div className="app targets">
      <div className="board-head">
        <span>
          Hits <strong>{hits}</strong> · Misses <strong>{misses}</strong> · Best{" "}
          <strong>{best === null ? "—" : `${(best / 1000).toFixed(2)}s`}</strong>
        </span>
        <button
          className="ghost-btn"
          onClick={() => {
            setHits(0);
            setMisses(0);
            setBest(null);
          }}
        >
          Reset
        </button>
      </div>
      <div className="target-grid">
        {Array.from({ length: 9 }, (_, i) => (
          <button key={i} className={`target ${i === active ? "is-live" : ""}`} onClick={() => hit(i)} aria-label={i === active ? "Live target" : "Target"}>
            <span />
          </button>
        ))}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------------------------- */
/* Desk                                                                                         */
/* -------------------------------------------------------------------------------------------- */

function Window({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="window">
      <div className="window-bar">
        <span className="lights">
          <i />
          <i />
          <i />
        </span>
        <span className="window-title">{title}</span>
      </div>
      <div className="window-body">{children}</div>
    </div>
  );
}

const PracticeDesk = forwardRef<PracticeDeskHandle, Props>(function PracticeDesk(
  { desktop, overview, controlMode, controlLabel, onSelectDesktop, onCloseOverview, children },
  ref,
) {
  const stageRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const fxRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [clock, setClock] = useState("");

  useEffect(() => {
    const tick = () => setClock(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    tick();
    const id = setInterval(tick, 15_000);
    return () => clearInterval(id);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      get stage() {
        return stageRef.current;
      },
      setCursor: ({ x, y, visible, pressed }) => {
        const el = cursorRef.current;
        if (!el) return;
        el.style.transform = `translate(${x}px, ${y}px)`;
        el.dataset.visible = String(visible);
        el.dataset.pressed = String(pressed);
      },
      ripple: (x, y) => {
        const layer = fxRef.current;
        if (!layer) return;
        const r = document.createElement("span");
        r.className = "ripple";
        r.style.left = `${x}px`;
        r.style.top = `${y}px`;
        layer.appendChild(r);
        setTimeout(() => r.remove(), 600);
      },
      bounce: (dir) => {
        const el = trackRef.current;
        if (!el) return;
        el.animate(
          [
            { translate: "0 0" },
            { translate: `${-dir * 4}% 0` },
            { translate: "0 0" },
          ],
          { duration: 380, easing: "cubic-bezier(.3,.7,.4,1)" },
        );
      },
    }),
    [],
  );

  return (
    <section className="desk panel" aria-label="Practice desktop">
      <div className="desk-menubar">
        <span className="desk-brand">
          <b>Air</b> Practice
        </span>
        <span className="desk-dots" role="tablist" aria-label="Desktops">
          {DESKTOPS.map((d, i) => (
            <button
              key={d.name}
              role="tab"
              aria-selected={desktop === i}
              className={`desk-dot ${desktop === i ? "is-active" : ""}`}
              onClick={() => onSelectDesktop(i)}
            >
              {i + 1} · {d.name}
            </button>
          ))}
        </span>
        <span className="desk-clock">{clock}</span>
      </div>

      <div className={`desk-stage ${overview ? "is-overview" : ""}`} ref={stageRef}>
        <div className="desk-wallpaper" />
        <div className="desk-track-wrap">
          <div className="desk-track" ref={trackRef} style={{ transform: `translateX(${-desktop * 100}%)` }}>
            {DESKTOPS.map((d, i) => (
              <div className="desk-space" key={d.name} data-air-active={desktop === i && !overview} aria-hidden={desktop !== i || overview} inert={desktop !== i || overview}>
                <Window title={`${d.name} — ${d.hint}`}>{i === 0 ? <AirTube /> : i === 1 ? <Board /> : <Targets />}</Window>
              </div>
            ))}
          </div>
        </div>

        {overview && (
          <div className="overview" role="dialog" aria-label="All windows">
            <p className="overview-hint">Windows · click a desktop, or close your hand to return</p>
            <div className="overview-grid">
              {DESKTOPS.map((d, i) => (
                <button
                  key={d.name}
                  className={`overview-card ${desktop === i ? "is-current" : ""}`}
                  onClick={() => {
                    onSelectDesktop(i);
                    onCloseOverview();
                  }}
                >
                  <span className={`overview-mini mini-${i}`}>
                    <i />
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="overview-name">
                    Desktop {i + 1} · {d.name}
                  </span>
                </button>
              ))}
            </div>
            <button className="pill-btn" onClick={onCloseOverview}>
              Return ↓
            </button>
          </div>
        )}

        {controlMode && (
          <div className="control-banner" role="status">
            <strong>Controlling your {controlLabel}.</strong> Gestures now move the real cursor — the practice desk is idle.
          </div>
        )}

        <div className="fx-layer" ref={fxRef} aria-hidden />
        <div className="vcursor" ref={cursorRef} data-visible="false" data-pressed="false" aria-hidden>
          <svg viewBox="0 0 24 24" width="26" height="26">
            <path d="M4 2 L4 19 L8.5 15 L11.5 22 L14.5 20.7 L11.6 14 L18 14 Z" fill="#fff" stroke="#000" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
        </div>
        {children}
      </div>
    </section>
  );
});

export default PracticeDesk;
