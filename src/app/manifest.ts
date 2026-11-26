import type { MetadataRoute } from "next";

/** Installable as a fullscreen app (Chrome/Edge: ⋮ → Install JARVIS) — no browser chrome, just the core. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "J.A.R.V.I.S — Neural Core",
    short_name: "JARVIS",
    description: "Your personal AI brain: talk to it, it talks back, remembers, and reaches into your systems.",
    start_url: "/",
    display: "fullscreen",
    display_override: ["fullscreen", "standalone"],
    background_color: "#020308",
    theme_color: "#020308",
    orientation: "any",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
