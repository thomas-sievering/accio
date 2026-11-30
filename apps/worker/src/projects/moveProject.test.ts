import { describe, expect, it, vi } from 'vitest';
import type { ProjectsState } from '@accio/protocol';
import { moveProjectTool, type MoveProjectDeps } from './moveProject.js';

const state: ProjectsState = {
  projects: [{ id: 'p1', name: 'hrc-agent-odoo', profileId: 'work', repoKey: 'github.com/thomas-sievering/hrc-agent-odoo' }],
  checkouts: [{ id: 'c1', projectId: 'p1', path: 'C:\\hrc\\_Agents\\hrc-agent-odoo' }],
  elsewhere: [{ id: 'github.com/thomas-sievering/hrc-agent-skilder', name: 'hrc-agent-skilder', profileId: 'work', repoKey: 'github.com/thomas-sievering/hrc-agent-skilder', on: [] }],
};

function setup(over: Partial<MoveProjectDeps> = {}) {
  const deps: MoveProjectDeps = {
    projects: () => state,
    profiles: () => [{ id: 'work', name: 'HRC' }],
    checkRepository: vi.fn(async (key: string) => key.endsWith('/typo') ? 'Could not resolve to a Repository' : undefined),
    move: vi.fn(async (_from: string, to: string) => ({ name: to.split('/').pop()!, ...(to.includes('odoo') ? { checkout: 'C:\\hrc\\_Agents\\hrc-agent-odoo' } : {}) })),
    confirm: vi.fn(async () => 'allowed' as const),
    ...over,
  };
  return { tool: moveProjectTool(deps), deps };
}
const call = (tool: ReturnType<typeof setup>['tool'], args: Record<string, unknown>) =>
  tool.call(args as never, { threadId: 't1', signal: new AbortController().signal, progress: () => {} });

describe('move_project', () => {
  it('moves a project by name to its repository\'s new place after the user allows it', async () => {
    const { tool, deps } = setup();
    const text = await call(tool, { project: 'hrc-agent-odoo', to: 'https://github.com/HRC-Campus-Agents/hrc-agent-odoo.git' });
    expect(deps.checkRepository).toHaveBeenCalledWith('github.com/hrc-campus-agents/hrc-agent-odoo', 'work');
    expect(deps.confirm).toHaveBeenCalledWith('t1', expect.objectContaining({ title: 'Move the project hrc-agent-odoo?', detail: expect.stringContaining('C:\\hrc\\_Agents\\hrc-agent-odoo will fetch from github.com/hrc-campus-agents/hrc-agent-odoo') }), expect.anything());
    expect(deps.move).toHaveBeenCalledWith('github.com/thomas-sievering/hrc-agent-odoo', 'github.com/hrc-campus-agents/hrc-agent-odoo');
    expect(text).toContain('Moved hrc-agent-odoo to github.com/hrc-campus-agents/hrc-agent-odoo');
  });
  it('moves a project this machine has no checkout of, named by its key', async () => {
    const { tool, deps } = setup();
    await call(tool, { project: 'github.com/thomas-sievering/hrc-agent-skilder', to: 'github.com/hrc-campus-agents/hrc-agent-skilder' });
    expect(deps.move).toHaveBeenCalledWith('github.com/thomas-sievering/hrc-agent-skilder', 'github.com/hrc-campus-agents/hrc-agent-skilder');
  });
  it('changes nothing when declined, and refuses unknown projects and unreachable repositories', async () => {
    const declined = setup({ confirm: vi.fn(async () => 'declined' as const) });
    expect(await call(declined.tool, { project: 'hrc-agent-odoo', to: 'github.com/hrc-campus-agents/hrc-agent-odoo' })).toContain('declined');
    expect(declined.deps.move).not.toHaveBeenCalled();
    const { tool, deps } = setup();
    await expect(call(tool, { project: 'nope', to: 'github.com/a/b' })).rejects.toThrow('nope is not a project');
    await expect(call(tool, { project: 'hrc-agent-odoo', to: 'github.com/hrc-campus-agents/typo' })).rejects.toThrow("HRC can't reach github.com/hrc-campus-agents/typo");
    expect(await call(tool, { project: 'hrc-agent-odoo', to: 'github.com/thomas-sievering/hrc-agent-odoo' })).toContain('Nothing was changed');
    expect(deps.confirm).not.toHaveBeenCalled();
  });
});
