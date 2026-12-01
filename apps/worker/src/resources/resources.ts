import { join } from 'node:path';
import { narrowestLevel, projectKey, type LevelContext, type McpDefinition, type McpSave, type ResourceScope, type ResourcesState, type Space, type ToolDefinition, type WorkspaceSkill, type SkillEntry } from '@accio/protocol';
import type { McpAccess, ResourceAccess } from '@accio/hub';
import type { Router, Broadcast } from '../rpc/router.js';
import type { Profiles } from '../profiles/profiles.js';
import type { Projects } from '../projects/projects.js';
import { SkillFiles } from './skills.js';
import { inside } from '../paths.js';
import { ManagedTools } from './tools.js';
import type { CommandRunner } from './process.js';
import type { HarnessMcp, TurnResources } from '../threads/harness.js';
import { ACCIO_MCP_SERVER } from '../tools/tools.js';
import { readSkillFile, repositorySkills } from './workspaceSkills.js';
import { enabledLevel, resolveLevels } from './skillLevels.js';
import { cliInstructions, threadClis } from './clis.js';

/** GLOSSARY: Home. The path of this machine's checkout of a space's home by its project key, if it has one; `wait` waits for a clone. */
export type HomeCheckout = (key: string, wait: boolean) => Promise<string | undefined>;

export class ResourceManager {
  readonly skills: SkillFiles;
  readonly tools: ManagedTools;
  private sourceJobs = new Map<string, Promise<unknown>>();
  private sourceOperations = new Set<Promise<unknown>>();
  private closing = false;
  private localSources = new Map<string, Promise<SkillEntry[]>>();
  /** The hub's spaces, for the Space level. */
  private spaces: () => Space[];
  /** GLOSSARY: Space, Home. This machine's checkout of a space's home; without it no space has skill files. */
  private homeCheckout: HomeCheckout;
  constructor(private home: string, private machineId: string, private store: ResourceAccess, private gateway: McpAccess,
    private profiles: Profiles, private projects: Projects, private broadcast: Broadcast,
    repair: (tool: ToolDefinition, detail: string) => Promise<string>, levels: { spaces: () => Space[]; homeCheckout: HomeCheckout }, run?: CommandRunner) {
    this.spaces = levels.spaces;
    this.homeCheckout = levels.homeCheckout;
    this.skills = new SkillFiles(home, run);
    this.tools = new ManagedTools(home, machineId, store, () => this.announce(), repair, run);
  }
  state(): ResourcesState { return this.store.state(); }
  /** The profile, space and project a thread's levels are matched against. */
  levelContext(profileId?: string, projectId?: string): LevelContext {
    const project = this.projects.state().projects.find(p => p.id === projectId);
    const key = project ? projectKey(project) : undefined;
    return { profileId, projectKey: key, spaceId: key ? this.spaces().find(space => space.projectKeys.includes(key))?.id : undefined };
  }
  /**
   * GLOSSARY: Skill level. Every skill a thread here could get: the repository's (Project),
   * its space's home's (Space), then each library skill at the narrowest level that turns it on, resolved by ADR 0020.
   */
  async workspaceSkills(profileId?: string, projectId?: string, cwd?: string): Promise<WorkspaceSkill[]> {
    return this.levelSkills(this.state(), profileId, projectId, cwd);
  }
  /** GLOSSARY: Space. The space the project is in, if any. */
  spaceOf(projectId?: string): Space | undefined {
    const { spaceId } = this.levelContext(undefined, projectId);
    return spaceId ? this.spaces().find(space => space.id === spaceId) : undefined;
  }
  /**
   * GLOSSARY: Home. The skill files of the home of the project's space, at the Space level. A thread in the home
   * has them as its own Project skills already, and a home not on this machine yet has none here: one missing is
   * cloned in the background, or waited for with `waitForHome`.
   */
  private async homeSkills(key: string | undefined, space: Space | undefined, waitForHome: boolean): Promise<WorkspaceSkill[]> {
    if (!space?.homeProjectKey || space.homeProjectKey === key) return [];
    const home = await this.homeCheckout(space.homeProjectKey, waitForHome).catch(() => undefined);
    // A home not here leaves the space with its library skills only; one here whose files can't be read is an error, like the project's own.
    const files = home ? await repositorySkills(home).catch((error: Error) => { throw new Error(`The skills in the space’s home can’t be read: ${error.message}`); }) : [];
    return files.map(skill => ({ ...skill, id: skill.id.replace(/^repository:/, 'home:'), enabledBy: 'space' as const }));
  }
  /** One state for the whole resolution. Only skills a thread gets need their files here, so a wider source that is overridden can't block a turn. */
  private async levelSkills(state: ResourcesState, profileId?: string, projectId?: string, cwd?: string, waitForHome = false): Promise<WorkspaceSkill[]> {
    const context = this.levelContext(profileId, projectId);
    const space = this.spaceOf(projectId);
    const library: WorkspaceSkill[] = state.skills.map(skill => {
      const enabledBy = enabledLevel(skill.scope, context);
      return { id: skill.id, name: skill.name, description: skill.description, path: join(skill.path, 'SKILL.md'), origin: 'library' as const, enabled: enabledBy !== null, enabledBy, sourceName: state.sources.find(source => source.id === skill.sourceId)?.name, revision: skill.revision };
    });
    const [own, home] = await Promise.all([cwd ? repositorySkills(cwd) : [], this.homeSkills(context.projectKey, space, waitForHome)]);
    const skills = resolveLevels([...own, ...home, ...library]);
    const entries = new Map(state.skills.map(entry => [entry.id, entry]));
    await Promise.all(skills.map(async skill => {
      const entry = skill.origin === 'library' && skill.enabled && !skill.overriddenBy ? entries.get(skill.id) : undefined;
      if (entry) skill.path = join((await this.localSkill(entry)).path, 'SKILL.md');
    }));
    return skills;
  }
  async skillContent(id: string) {
    const skill = this.state().skills.find(skill => skill.id === id);
    if (!skill) throw new Error('No such library skill');
    const local = await this.localSkill(skill);
    return readSkillFile(join(local.path, 'SKILL.md'));
  }
  async setProjectSkill(id: string, projectId: string, on: boolean) {
    const project = this.projects.state().projects.find(project => project.id === projectId);
    if (!project) throw new Error('No such project');
    const skill = this.state().skills.find(skill => skill.id === id);
    if (!skill) throw new Error('Only library skills can be enabled or disabled');
    const key = projectKey(project);
    await this.store.setSkillProject(id, { projectKey: key, enabled: on });
    this.announce();
  }
  /** GLOSSARY: Space. Turns a library skill on or off for one space. */
  async setSpaceSkill(id: string, spaceId: string, on: boolean) {
    if (!this.spaces().some(space => space.id === spaceId)) throw new Error('No such space');
    if (!this.state().skills.some(skill => skill.id === id)) throw new Error('Only library skills can be enabled or disabled');
    await this.store.setSkillSpace(id, { spaceId, enabled: on });
    this.announce();
  }
  skillsChanged() { this.announce(); }
  private announce() { this.broadcast('resources.changed', this.state()); }
  private tool(id: string) { const tool = this.state().tools.find(t => t.id === id); if (!tool) throw new Error('No such tool'); return tool; }
  private local(machineId?: string) { if (machineId && machineId !== this.machineId) throw new Error('This machine must be online locally; remote execution is not available yet'); }
  /** A space or project removed since stays selected harmlessly; only newly chosen ones must exist. */
  private checkScope(scope: ResourceScope, before?: ResourceScope) {
    for (const id of scope.profileIds) this.profiles.require(id);
    const keys = new Set(this.projects.state().projects.map(projectKey));
    if (scope.projectKeys.some(key => !keys.has(key) && !before?.projectKeys.includes(key))) throw new Error('No such project');
    const spaces = new Set(this.spaces().map(space => space.id));
    if (scope.spaceIds.some(id => !spaces.has(id) && !before?.spaceIds.includes(id))) throw new Error('No such space');
  }
  /** Saves a CLI and starts installing it on this machine; other machines start when the hub announces it. */
  async saveTool(tool: ToolDefinition & { scope?: ResourceScope }) {
    if (tool.repairProfileId) this.profiles.require(tool.repairProfileId);
    if (tool.scope) this.checkScope(tool.scope);
    await this.store.saveTool(tool); this.announce();
    const saved = this.tool(tool.id);
    return { saved, check: this.tools.check(saved) };
  }
  /** Saves an MCP server, signing it out when its address or sign-in changes (ADR 0024). */
  async saveMcp(mcp: McpSave) {
    this.validateMcp(mcp);
    const old = this.state().mcps.find(m => m.id === mcp.id);
    if (mcp.scope) this.checkScope(mcp.scope, old?.scope);
    if (old && (old.url !== mcp.url || old.auth !== mcp.auth || old.oauthClientId !== mcp.oauthClientId)) await this.gateway.signOut(mcp.id);
    await this.store.saveMcp(mcp); this.announce();
    return this.state().mcps.find(m => m.id === mcp.id)!;
  }
  /** GLOSSARY: MCP server. Starts the hub's OAuth sign-in for a remote server; the hub finishes it at its callback. */
  beginMcpSignIn(id: string) { return this.gateway.beginSignIn(id); }
  /** Saves a bearer token for a remote server on the hub. */
  async setMcpToken(id: string, token: string) {
    if (!this.state().mcps.some(m => m.id === id && m.auth === 'bearer')) throw new Error('Select a server with bearer authentication');
    await this.store.setCredential(id, { accessToken: token }); this.announce();
  }
  register(router: Router) {
    router.on('resources.get', () => this.state())
      .on('tools.save', async tool => { const { saved, check } = await this.saveTool(tool); void check.catch(console.error); return saved; })
      .on('tools.setScope', async ({ id, scope }) => { this.checkScope(scope, this.tool(id).scope); await this.store.setToolScope(id, scope); this.announce(); return this.tool(id); })
      .on('tools.delete', async ({ id }) => { await this.store.deleteTool(id); this.announce(); return null; })
      .on('tools.check', ({ id, machineId }) => { this.local(machineId); return this.tools.check(this.tool(id)); })
      .on('tools.repair', ({ id, machineId }) => { this.local(machineId); return this.tools.requestRepair(this.tool(id)); })
      .on('skills.addSource', source => this.sourceOperation(source.id, async () => {
        const skills = await this.skills.fetch(source); await this.store.saveSource(source, skills); this.announce(); return source;
      }))
      .on('skills.previewUpdate', ({ id }) => this.sourceOperation(id, async () => {
        const source = this.state().sources.find(s => s.id === id); if (!source) throw new Error('No such skill source');
        const skills = await this.skills.fetch(source); await this.store.stageSkills(id, skills); this.announce(); return skills;
      }))
      .on('skills.applyUpdate', ({ id, revision }) => this.sourceOperation(id, async () => {
        await this.store.applySkills(id, revision); this.announce(); return this.state().skills.filter(s => s.sourceId === id);
      }))
      .on('skills.deleteSource', ({ id }) => this.sourceOperation(id, async () => { await this.store.deleteSource(id); this.announce(); return null; }))
      .on('skills.setScope', async ({ id, scope }) => { this.checkScope(scope, this.state().skills.find(s => s.id === id)?.scope); await this.store.setSkillScope(id, scope); this.announce(); return this.state().skills.find(s => s.id === id)!; })
      .on('skills.copy', async ({ id, checkoutId }) => { const skill = this.state().skills.find(s => s.id === id); if (!skill) throw new Error('No such skill'); const release = this.projects.useCheckout(checkoutId); try { return await this.skills.copy(await this.localSkill(skill), this.projects.checkout(checkoutId).path); } finally { release(); } })
      .on('mcp.save', mcp => this.saveMcp(mcp))
      .on('mcp.delete', async ({ id }) => { await this.gateway.signOut(id); await this.store.deleteMcp(id); this.announce(); return null; })
      .on('mcp.setToken', async ({ id, token }) => { await this.setMcpToken(id, token); return null; })
      .on('mcp.signOut', async ({ id }) => { await this.gateway.signOut(id); this.announce(); return null; })
      .on('mcp.beginSignIn', ({ id }) => this.gateway.beginSignIn(id))
      .on('mcp.completeSignIn', async ({ id, callbackUrl }) => { await this.gateway.completeSignIn(callbackUrl, id); this.announce(); return null; });
  }
  private sourceOperation<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('This machine is shutting down'));
    const pending = this.sourceJobs.get(id) ?? Promise.resolve();
    const job = pending.catch(() => {}).then(operation).finally(() => { if (this.sourceJobs.get(id) === job) this.sourceJobs.delete(id); });
    this.sourceJobs.set(id, job); this.sourceOperations.add(job); void job.finally(() => this.sourceOperations.delete(job)).catch(() => {}); return job;
  }
  private validateMcp(mcp: McpDefinition) {
    if (mcp.id === ACCIO_MCP_SERVER) throw new Error('This MCP name is reserved for built-in tools; choose another name');
    if (mcp.transport === 'http') { if (!mcp.url || !['https:', 'http:'].includes(new URL(mcp.url).protocol)) throw new Error('Remote MCP servers need an HTTP or HTTPS URL'); }
    else { if (!mcp.command) throw new Error('Local MCP servers need a command'); if (mcp.auth !== 'none') throw new Error('Local MCP sign-in is managed by that server; use a remote MCP for hub-owned credentials'); }
  }
  async reconcile() {
    for (const tool of this.state().tools) await this.tools.check(tool);
  }
  /** After any hub change: install CLIs added or changed elsewhere. */
  syncTools() { this.tools.sync(this.state().tools); }
  private async localSkill(skill: SkillEntry): Promise<SkillEntry> {
    try { await this.skills.validate(skill); return skill; }
    catch (error) { if (inside(join(this.home, 'hub', 'skill-sources'), skill.path) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const source = this.state().sources.find(value => value.id === skill.sourceId);
    if (!source) throw new Error('No such skill source');
    const key = `${source.id}:${skill.revision}`;
    let pending = this.localSources.get(key);
    if (!pending) { pending = this.skills.fetch({ ...source, ref: skill.revision }); this.localSources.set(key, pending); void pending.catch(() => this.localSources.delete(key)); }
    const local = (await pending).find(value => value.id === skill.id && value.revision === skill.revision);
    if (!local) throw new Error('The pinned source revision does not contain this skill');
    await this.skills.validate(local); return { ...skill, path: local.path };
  }
  /**
   * The CLIs a thread gets here, each with this machine's status. A broken or still installing CLI
   * doesn't hold the turn up; the turn is told it is unavailable (ADR 0021).
   */
  private async threadClis(at: LevelContext) {
    const clis = threadClis(this.state().tools, at).filter(cli => !cli.overriddenBy);
    this.tools.sync();
    // A check of an installed CLI takes a moment; wait for it rather than call it unavailable.
    await this.tools.settled(clis.map(cli => cli.tool.id), 15_000);
    const statuses = this.state().toolStatuses.filter(status => status.machineId === this.machineId);
    return clis.map(({ tool }) => ({ tool, status: statuses.find(status => status.toolId === tool.id) }));
  }
  async prepare(profileId: string, projectId: string, env: Record<string, string>, options: { repair?: boolean; cwd?: string; waitForHome?: boolean } = {}): Promise<TurnResources> {
    const at = this.levelContext(profileId, projectId);
    const key = at.projectKey;
    const state = this.state();
    if (options.repair) return { env: this.tools.env(state.tools, env), instructions: '', mcps: {}, snapshot: { tools: [], skills: [], mcps: [] }, release: () => {} };
    const clis = await this.threadClis(at);
    const tools = clis.filter(cli => cli.status?.status === 'ready').map(cli => cli.tool);
    // ADR 0020: the turn gets each name's winner; overridden skills stay out, a clash refuses the turn.
    const catalog = (await this.levelSkills(state, profileId, projectId, options.cwd, options.waitForHome)).filter(skill => skill.enabled && !skill.overriddenBy);
    const clash = catalog.find(skill => skill.conflict);
    if (clash) throw new Error(clash.conflict);
    const skills = state.skills.filter(entry => catalog.some(skill => skill.origin === 'library' && skill.id === entry.id));
    for (const skill of skills) await this.skills.validate(await this.localSkill(skill));
    const skillText = catalog.length ? `Skills enabled for this turn:\n${catalog.map(s => `- ${s.name}: ${s.description}\n  Read ${s.path} when relevant.${'revision' in s ? ` Source revision: ${s.revision}` : ''}`).join('\n')}\nRead a skill's SKILL.md before using it. Resolve its relative references against its own folder.` : '';
    const instructions = [skillText, cliInstructions(clis)].filter(Boolean).join('\n\n');
    const releases: (() => void)[] = [];
    const mcps: Record<string, HarnessMcp> = {};
    // ADR 0024: a turn gets only the MCP servers turned on at one of its levels.
    for (const mcp of state.mcps.filter(m => narrowestLevel(m.scope, at))) {
      if (mcp.id === ACCIO_MCP_SERVER) throw new Error('Rename this managed MCP server: that name is reserved for built-in tools');
      if (mcp.transport === 'http') { const grant = await this.gateway.grant(mcp.id, profileId, key); releases.push(grant.release); mcps[mcp.id] = { type: 'http', url: grant.url, headers: { Authorization: `Bearer ${grant.token}` } }; }
      else mcps[mcp.id] = { type: 'stdio', command: mcp.command!, args: mcp.args };
    }
    return { env: this.tools.env(tools, env), instructions, mcps, skills: catalog, snapshot: { tools: tools.map(t => ({ id: t.id, version: t.version })), skills: skills.map(s => ({ id: s.id, revision: s.revision })), mcps: Object.keys(mcps) }, release: () => { releases.forEach(release => release()); } };
  }
  async close() { this.closing = true; await this.tools.close(); await Promise.allSettled([...this.sourceOperations]); }
}
