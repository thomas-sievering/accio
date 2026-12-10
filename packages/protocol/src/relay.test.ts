import { describe, expect, it } from 'vitest';
import { applyRelayChanges, type RelaySnapshot } from './relay.js';
import type { ThreadView } from './threads.js';

const thread = (id: string, title = id) => ({ id, title }) as ThreadView;
const snapshot: RelaySnapshot = { threads: [thread('a'), thread('b')], projects: [], checkouts: [], version: { boot: 'x', seq: 4 } };

describe('applyRelayChanges', () => {
  it('replaces changed threads in place, adds new ones first and drops removed ones', () => {
    const next = applyRelayChanges(snapshot, { version: { boot: 'x', seq: 5 }, after: 4, threads: [thread('b', 'B'), thread('c')], removed: ['a'] });
    expect(next).toEqual({ ...snapshot, threads: [thread('c'), thread('b', 'B')], version: { boot: 'x', seq: 5 } });
  });

  it('keeps projects and checkouts unless they changed', () => {
    const projects = [{ id: 'p' }] as RelaySnapshot['projects'];
    expect(applyRelayChanges(snapshot, { version: { boot: 'x', seq: 5 }, after: 4 })?.projects).toBe(snapshot.projects);
    expect(applyRelayChanges(snapshot, { version: { boot: 'x', seq: 5 }, after: 4, projects })?.projects).toBe(projects);
  });

  it('ignores changes it already has', () => {
    expect(applyRelayChanges(snapshot, { version: { boot: 'x', seq: 4 }, after: 3, removed: ['a'] })).toBe(snapshot);
  });

  it('asks for the whole snapshot after a gap, a restart or without one', () => {
    expect(applyRelayChanges(snapshot, { version: { boot: 'x', seq: 6 }, after: 5 })).toBeUndefined();
    expect(applyRelayChanges(snapshot, { version: { boot: 'y', seq: 5 }, after: 4 })).toBeUndefined();
    expect(applyRelayChanges(undefined, { version: { boot: 'x', seq: 5 }, after: 4 })).toBeUndefined();
  });
});
