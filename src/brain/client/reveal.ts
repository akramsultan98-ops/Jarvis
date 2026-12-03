/**
 * Smooth transcript streaming. Model text arrives in bursts (a word, then nothing, then a whole clause); showing
 * it as it lands makes the transcript jump. The UI instead reveals it at a steady reading pace that speeds up
 * when it falls behind (never more than ~0.6 s behind the model), and only ever stops on a word boundary so
 * Arabic letters are never shown half-joined. Pure function — unit tested.
 */
export function nextReveal(full: string, shown: number, dtMs: number, done: boolean): number {
  if (shown >= full.length) return full.length;
  const backlog = full.length - shown;
  const perSecond = Math.max(55, backlog / (done ? 0.3 : 0.6));
  const target = shown + Math.max(1, Math.round((perSecond * Math.max(0, dtMs)) / 1000));
  if (target >= full.length) return done ? full.length : lastBoundary(full, full.length, shown);
  // finish the word we are in
  const ahead = full.slice(target).search(/\s/);
  if (ahead >= 0) return target + ahead;
  return done ? full.length : lastBoundary(full, target, shown);
}

/** End of the last whole word at or before `at` (the text may still be growing), never going backwards. */
function lastBoundary(full: string, at: number, shown: number): number {
  for (let i = Math.min(at, full.length) - 1; i > shown; i--) if (/\s/.test(full[i])) return i;
  return shown;
}
