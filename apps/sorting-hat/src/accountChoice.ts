import type { LimitWindow, LimitsSnapshot } from './types.js';

/** An account is set aside once any general window has this much allowance left or less. */
const SWITCH_AT_REMAINING_PERCENT = 5;

export type Candidate = { id: string; snapshot: LimitsSnapshot | null };

/**
 * GLOSSARY: Account in use. Among a house's signed-in accounts at one provider,
 * in the house's order, the one its next request should use:
 *
 * 1. Skip accounts with a general window at 5% or less that has not reset yet.
 * 2. Of the rest, prefer the account with the general window (5-hour, weekly
 *    or monthly) that resets soonest, since what it has left is lost at that
 *    reset; a tie falls to each account's next reset. So an account with a
 *    5-hour window serves while that window has room, and one without takes
 *    over while it is low. Accounts whose limits are unknown come after those
 *    with a known reset.
 * 3. When every account is low, take the one that becomes available first.
 *
 * Ties keep the house's order. Null when there is no candidate.
 */
export function chooseAccount(candidates: Candidate[], now: number): string | null {
  let best: { id: string; rank: number[] } | null = null;
  for (const c of candidates) {
    const until = availableAt(c.snapshot, now);
    const rank = until === null ? [0, ...resets(c.snapshot, now)] : [1, until];
    if (!best || before(rank, best.rank)) best = { id: c.id, rank };
  }
  return best?.id ?? null;
}

/** Compares ranks element by element; a missing element counts as Infinity (no known reset). */
function before(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? Infinity;
    const y = b[i] ?? Infinity;
    if (x !== y) return x < y;
  }
  return false;
}

/** When a low account becomes usable again; null when it is usable now. Infinity when no reset is known. */
function availableAt(snapshot: LimitsSnapshot | null, now: number): number | null {
  let at: number | null = null;
  for (const w of general(snapshot, now)) {
    if (w.usedPercent === null || 100 - w.usedPercent > SWITCH_AT_REMAINING_PERCENT) continue;
    at = Math.max(at ?? 0, w.resetsAt ? Date.parse(w.resetsAt) : Infinity);
  }
  return at;
}

/**
 * The resets of an account's general windows, soonest first, so a tie on one
 * falls to the next. A window not started yet (no reset shown), or whose reset
 * has passed, would reset one duration from now.
 */
function resets(snapshot: LimitsSnapshot | null, now: number): number[] {
  const at = (snapshot?.windows ?? []).filter((w) => w.scope === null).map((w) => {
    const shown = w.resetsAt ? Date.parse(w.resetsAt) : null;
    if (shown !== null && shown > now) return shown;
    return w.durationMinutes ? now + w.durationMinutes * 60_000 : Infinity;
  });
  return at.sort((x, y) => x - y);
}

/** General windows whose reset is still ahead; one that has passed has probably refilled. */
function general(snapshot: LimitsSnapshot | null, now: number): LimitWindow[] {
  return snapshot?.windows.filter((w) => w.scope === null && !(w.resetsAt && Date.parse(w.resetsAt) <= now)) ?? [];
}
