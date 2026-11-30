import { z } from 'zod';
import type { ProjectsState } from '@accio/protocol';
import { accioTool } from '../tools/tools.js';
import { UserError } from '../rpc/router.js';
import type { ConfirmationRequest } from '../threads/confirmations.js';
import { repoKeyOf } from './addProject.js';

type Outcome = 'allowed' | 'declined' | 'expired' | 'cancelled';
export type MoveProjectDeps = {
  /** This machine's projects, and the hub's projects it has no checkout of. */
  projects: () => ProjectsState;
  profiles: () => readonly { id: string; name: string }[];
  /** Why the profile can't reach the repository, or nothing when it can or it can't be checked. */
  checkRepository: (repoKey: string, profileId: string) => Promise<string | undefined>;
  /** Projects.move: repoints this machine's checkout and moves the project on the hub. */
  move: (from: string, to: string) => Promise<{ name: string; checkout?: string }>;
  confirm: (threadId: string, request: ConfirmationRequest, signal: AbortSignal) => Promise<Outcome>;
};

type Known = { key: string; name: string; profileId: string; checkout?: string };

/**
 * GLOSSARY: Project. The move_project accio tool: when a project's repository was renamed or moved on
 * its host, such as copied to an organization and the original archived, a thread points the project at
 * the new repository for the user who asked for it. The project keeps its threads, profile, place in a
 * space and tools; this machine's checkout fetches from the new repository and other machines follow.
 * It changes what every machine fetches from, so the user allows it first.
 */
export function moveProjectTool(deps: MoveProjectDeps) {
  return accioTool({
    name: 'move_project',
    description: 'Point a project at its repository\'s new place after the repository was renamed or moved on its host, such as to another owner or organization. The user is asked to allow it first. '
      + 'The project keeps its threads, profile, place in a space and tools; this machine\'s checkout is repointed to fetch from the new repository and other machines follow. '
      + 'Move or rename the repository on the host first; this does not touch the host.',
    input: {
      project: z.string().trim().min(1).max(300).describe('The project to move, by name as in Settings → Projects or by its current repository key, such as github.com/owner/repo'),
      to: z.string().trim().min(1).max(500).describe('The repository\'s new key or remote URL, such as github.com/new-owner/repo'),
    },
    call: async (args, { threadId, signal, progress }) => {
      const project = findProject(deps.projects(), args.project);
      const to = repoKeyOf(args.to);
      if (to === project.key) return `${project.name} already uses ${to}. Nothing was changed.`;
      progress(`Checking ${to}`);
      const problem = await deps.checkRepository(to, project.profileId);
      const profile = deps.profiles().find((p) => p.id === project.profileId)?.name ?? project.profileId;
      if (problem) throw new UserError(`${profile} can't reach ${to}: ${problem}`);

      const outcome = await deps.confirm(threadId, {
        title: `Move the project ${project.name}?`,
        detail: `From ${project.key} to ${to}. It keeps its threads, profile, place in a space and tools. `
          + (project.checkout ? `${project.checkout} will fetch from ${to}; ` : '')
          + 'other machines follow.',
        allowLabel: 'Move project',
      }, signal);
      if (outcome !== 'allowed') return outcome === 'declined' ? 'The user declined moving this project. Nothing was changed.' : 'The confirmation ended without an answer. Nothing was changed.';

      progress(`Moving ${project.name}`);
      const moved = await deps.move(project.key, to);
      return `Moved ${project.name} to ${to}, now called ${moved.name}.${moved.checkout ? ` ${moved.checkout} fetches from it.` : ''} Other machines follow.`;
    },
  });
}

/** Projects with a repository: this machine's, then the hub's others. */
function findProject(state: ProjectsState, wanted: string): Known {
  const known: Known[] = [
    ...state.projects.flatMap((p) => p.repoKey ? [{ key: p.repoKey, name: p.name, profileId: p.profileId, checkout: state.checkouts.find((c) => c.projectId === p.id)?.path }] : []),
    ...(state.elsewhere ?? []).flatMap((p) => p.repoKey ? [{ key: p.repoKey, name: p.name, profileId: p.profileId }] : []),
  ].filter((p, i, all) => all.findIndex((q) => q.key === p.key) === i);
  const text = wanted.toLowerCase();
  let key: string | undefined;
  try { key = repoKeyOf(wanted); } catch { /* a name */ }
  const byKey = known.find((p) => p.key === key || p.key === text);
  if (byKey) return byKey;
  const byName = known.filter((p) => p.name.toLowerCase() === text);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new UserError(`More than one project is called ${wanted}. Name one by its key: ${byName.map((p) => p.key).join(', ')}.`);
  const names = known.map((p) => p.name).slice(0, 40);
  throw new UserError(`${wanted} is not a project with a repository in Settings → Projects.${names.length ? ` Projects there: ${names.join(', ')}${known.length > names.length ? ', …' : ''}.` : ''}`);
}
