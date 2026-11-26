import type { BrainEvent } from "../types.ts";

/** Incremental Server-Sent Events parser: feed it decoded chunks, it calls back once per complete event. */
export function createSSEParser(onEvent: (e: BrainEvent) => void) {
  let buf = "";
  return (chunk: string) => {
    buf += chunk.replace(/\r\n/g, "\n");
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = raw
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue; // comments / keep-alives
      try {
        onEvent(JSON.parse(data) as BrainEvent);
      } catch {
        /* ignore a malformed frame rather than killing the stream */
      }
    }
  };
}
