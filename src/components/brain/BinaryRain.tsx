"use client";

import { useEffect, useRef } from "react";

/** Faint binary streams down both edges of the screen (2D canvas, ~24 fps, paused when hidden). */
export default function BinaryRain() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const size = 13;
    let cols: number[] = [];
    let w = 0;
    let h = 0;
    const resize = () => {
      w = c.width = window.innerWidth;
      h = c.height = window.innerHeight;
      cols = Array.from({ length: Math.ceil(w / size) }, () => Math.random() * -h);
    };
    resize();
    window.addEventListener("resize", resize);
    let last = 0;
    let raf = 0;
    const draw = (ts: number) => {
      raf = requestAnimationFrame(draw);
      if (document.hidden || ts - last < 42) return;
      last = ts;
      ctx.fillStyle = "rgba(2, 3, 8, 0.16)";
      ctx.fillRect(0, 0, w, h);
      ctx.font = `${size - 2}px ui-monospace, monospace`;
      const edge = Math.min(260, w * 0.18);
      cols.forEach((y, i) => {
        const x = i * size;
        if (x > edge && x < w - edge) return;
        const fade = x <= edge ? 1 - x / edge : (x - (w - edge)) / edge;
        ctx.fillStyle = `rgba(64, 220, 255, ${0.08 + fade * 0.32})`;
        ctx.fillText(Math.random() > 0.5 ? "1" : "0", x, y);
        cols[i] = y > h + Math.random() * 4000 ? 0 : y + size;
      });
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, []);
  return <canvas ref={ref} className="jv-rain" aria-hidden />;
}
