import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HubProject } from '@accio/protocol';
import { Projects, type ProjectsHub } from './projects.js';
import type { Profiles } from '../profiles/profiles.js';
import type { Machines } from '../machine/machine.js';

const from = 'github.com/thomas-sievering/hrc-agent-odoo';
const to = 'github.com/hrc-campus-agents/hrc-agent-odoo';

/** A machine with a checkout of `from`, its remote in ssh form, and a hub that keeps projects and renames. */
async function machine() {
  const home = await mkdtemp(join(tmpdir(), 'accio-move-'));
  const repo = join(home, 'hrc-agent-odoo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:thomas-sievering/hrc-agent-odoo.git']);
  const kept: HubProject[] = [];
  const renames: Record<string, string> = {};
  let changed = () => {};
  const hub: ProjectsHub = {
    list: () => kept,
    register: async (list: HubProject[]) => { kept.push(...list.filter((p) => !kept.some((k) => k.repoKey === p.repoKey))); return kept; },
    setProfile: async () => {}, forget: async () => {},
    renames: () => renames,
    rename: vi.fn(async (a: string, b: string, name: string) => { for (const p of kept) if (p.repoKey === a) Object.assign(p, { repoKey: b, name }); renames[a] = b; }),
    onChanged: (listener) => { changed = listener; }, checkoutElsewhere: () => false, holdings: () => [],
  };
  const profiles = { onCheckInUse: () => {}, useProfile: () => () => {}, syncReferences: async () => {} } as unknown as Profiles;
  const projects = new Projects(home, profiles, {} as Machines, () => {}, hub);
  await projects.load();
  const checkout = await projects.addFolder(repo, 'work');
  await vi.waitFor(() => expect(kept).toHaveLength(1));
  const origin = () => execFileSync('git', ['-C', repo, 'remote', 'get-url', 'origin']).toString().trim();
  return { projects, hub, kept, renames, checkout, origin, changed: () => changed() };
}

describe('Projects.move', () => {
  it('repoints the checkout in its own form and moves the project on the hub, keeping its id', async () => {
    const m = await machine();
    expect(await m.projects.move(from, to)).toEqual({ name: 'hrc-agent-odoo', checkout: expect.stringContaining('hrc-agent-odoo') });
    expect(m.origin()).toBe('git@github.com:hrc-campus-agents/hrc-agent-odoo.git');
    expect(m.hub.rename).toHaveBeenCalledWith(from, to, 'hrc-agent-odoo');
    expect(m.projects.state().projects).toEqual([expect.objectContaining({ id: m.checkout.projectId, repoKey: to })]);
  });
  it('refuses a repository that is already a project, or a project it does not know', async () => {
    const m = await machine();
    m.kept.push({ repoKey: to, name: 'hrc-agent-odoo', profileId: 'work' });
    await expect(m.projects.move(from, to)).rejects.toThrow('is already a project');
    await expect(m.projects.move('github.com/me/nope', to)).rejects.toThrow('is not a project');
    expect(m.origin()).toBe('git@github.com:thomas-sievering/hrc-agent-odoo.git');
  });
  it('follows a move another machine made, repointing this checkout since the archived original does not redirect', async () => {
    const m = await machine();
    m.renames[from] = to;
    m.kept[0]!.repoKey = to;
    m.changed();
    await vi.waitFor(() => expect(m.projects.state().projects[0]?.repoKey).toBe(to));
    expect(m.origin()).toBe('git@github.com:hrc-campus-agents/hrc-agent-odoo.git');
  });
});
