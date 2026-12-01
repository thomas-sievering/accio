import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import {
  SIGN_IN_TTL_MS,
  SignInEndedError,
  SignInError,
  beginSignIn,
  exchangeCode,
  needsRefresh,
  readPastedCode,
  refreshAccount,
  type ClaudeAccount,
  type PendingSignIn,
} from './claudeOAuth.js';
import { JsonStore } from './store.js';
import type { AccountLimitsView, AccountView, Fetch, ProviderId } from './types.js';
import { STATE_FILE, emptyState, loadState, type HatState, type StoredHatKey, type StoredHouse } from './state.js';
import { HatError } from './errors.js';
import { OpenAIAuth } from './openaiAuth.js';
import { AccountLimits, LimitsReadError } from './limits.js';
import { anthropicLimits, openaiLimits, retryAfterMs } from './providerLimits.js';
import { chooseAccount } from './accountChoice.js';
import type { Forwarding, HatLimitsView } from './proxy.js';
import { ClaudeModelLists, type AnthropicModel } from './models.js';
import { USAGE_FILE, UsageLedger, type UsageEntry, type UsageQuery, type UsageReport } from './usage.js';

/** Per provider, the accounts a house uses in order; a provider left out keeps its accounts. */
export type AccountSelection = Partial<Record<ProviderId, string[]>>;

/** GLOSSARY: House, as the management API shows it. */
export type HouseView = {
  id: string;
  name: string;
  /** Per provider, the house's account ids in order of use. */
  accounts: Record<ProviderId, string[]>;
  /** Per provider, the account in use, or null when none is signed in. */
  inUse: Record<ProviderId, string | null>;
};
/** Where a sign-in stands, as its status poll and completion answer. */
export type SignInStatus = { status: 'pending' } | { status: 'complete'; account: AccountView };
/** A sign-in in progress, or finished: then `done` holds the account, so a late status poll still sees it. */
type SignIn = { accountId: string; providerId: ProviderId; at: number; claude?: PendingSignIn; done?: AccountView };
/** GLOSSARY: Hat key, without its secret. */
export type HatKeyView = Omit<StoredHatKey, 'hash'>;

const PROVIDERS: ProviderId[] = ['anthropic', 'openai'];
const HOUSE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * GLOSSARY: Sorting Hat. Holds named provider accounts, groups them into houses
 * and issues hat keys; a key only ever unlocks its own house's accounts (ADR
 * 0007, 0018). A house has any number of accounts per provider, in order;
 * chooseAccount picks which signed-in one serves each request.
 */
export class SortingHat implements Forwarding {
  private readonly limits: AccountLimits;
  private readonly claudeModelLists: ClaudeModelLists;
  private readonly usage: UsageLedger;
  private store: JsonStore<HatState>;
  private signIns = new Map<string, SignIn>();
  private refreshing = new Map<string, Promise<ClaudeAccount>>();

  /** `dir` holds the Sorting Hat's state: sorting-hat.json and each ChatGPT account's credential home. */
  constructor(
    dir: string,
    private fetchImpl: Fetch = fetch,
    private openai: OpenAIAuth = new OpenAIAuth(dir),
  ) {
    this.store = new JsonStore(join(dir, STATE_FILE), emptyState);
    this.usage = new UsageLedger(join(dir, USAGE_FILE));
    this.limits = new AccountLimits(() => this.accountViews(), (id, signal) => this.readAccountLimits(id, signal));
    this.claudeModelLists = new ClaudeModelLists(fetchImpl, (id, force) => this.accountAccessToken(id, force));
  }

  private get houses() { return this.store.data.houses; }
  private get hatKeys() { return this.store.data.hatKeys; }
  private get accounts() { return this.store.data.accounts; }

  async load() {
    await this.store.commit(await loadState(this.store.file));
    await this.usage.load();
  }

  // Houses

  houseViews(): HouseView[] {
    return this.houses.map((h) => this.houseView(h.id));
  }

  houseView(id: string): HouseView {
    const house = this.requireHouse(id);
    const per = <T>(f: (p: ProviderId) => T) => Object.fromEntries(PROVIDERS.map((p) => [p, f(p)])) as Record<ProviderId, T>;
    return { id: house.id, name: house.name, accounts: per((p) => this.selectedIds(id, p)), inUse: per((p) => this.accountIdInUse(id, p)) };
  }

  /** A new house without accounts. Its id is chosen from the name unless given. */
  createHouse(name: string, id?: string) {
    return this.change(async () => {
      name = houseName(name);
      if (id !== undefined && !HOUSE_ID.test(id)) throw new HatError('A house id has 1 to 64 lowercase letters, digits, - or _, starting with a letter or digit.');
      if (id !== undefined && this.houses.some((h) => h.id === id)) throw new HatError(`There is already a house ${id}.`, 409);
      const chosen = id ?? this.freeHouseId(name);
      await this.commit({ houses: [...this.houses, { id: chosen, name, accountIds: [] }] });
      return this.houseView(chosen);
    });
  }

  renameHouse(id: string, name: string) {
    return this.change(async () => {
      this.requireHouse(id);
      name = houseName(name);
      await this.commit({ houses: this.houses.map((h) => h.id === id ? { ...h, name } : h) });
      return this.houseView(id);
    });
  }

  /** Sets the house's accounts at the providers given, in order. */
  setHouseAccounts(id: string, selection: AccountSelection) {
    return this.change(async () => {
      this.requireHouse(id);
      await this.commit({ houses: this.selecting(id, selection) });
      return this.houseView(id);
    });
  }

  /** Deletes the house and every hat key it has. */
  removeHouse(id: string) {
    return this.change(() => this.commit({ houses: this.houses.filter((p) => p.id !== id), hatKeys: this.hatKeys.filter((k) => k.houseId !== id) }));
  }

  private selecting(id: string, selection: AccountSelection): StoredHouse[] {
    for (const [providerId, ids] of Object.entries(selection) as [ProviderId, string[]][]) for (const accountId of ids) this.requireProvider(accountId, providerId);
    const house = { ...this.requireHouse(id) };
    // Each provider keeps its place relative to the others; only its own accounts change.
    for (const [providerId, ids] of Object.entries(selection) as [ProviderId, string[]][]) {
      house.accountIds = [...house.accountIds.filter((a) => this.providerOf(a) !== providerId), ...new Set(ids)];
    }
    return this.houses.map((p) => p.id === id ? house : p);
  }

  private freeHouseId(name: string) {
    const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'house';
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!this.houses.some((h) => h.id === id)) return id;
    }
  }

  // Hat keys

  hatKeyViews(houseId?: string): HatKeyView[] {
    if (houseId !== undefined) this.requireHouse(houseId);
    return this.hatKeys.filter((k) => houseId === undefined || k.houseId === houseId).map(hatKeyView);
  }

  hatKeyView(id: string): HatKeyView {
    return hatKeyView(this.requireHatKey(id));
  }

  /** Issues a key for the house. Its secret is returned here only; the Sorting Hat keeps a hash. */
  createHatKey(houseId: string, name: string) {
    return this.change(async () => {
      this.requireHouse(houseId);
      const secret = `hat-${randomBytes(32).toString('base64url')}`;
      const key: StoredHatKey = { id: randomUUID(), houseId, name: keyName(name), createdAt: new Date().toISOString(), hash: hashKey(secret), revokedAt: null };
      await this.commit({ hatKeys: [...this.hatKeys, key] });
      return { ...hatKeyView(key), secret };
    });
  }

  renameHatKey(id: string, name: string) {
    return this.change(async () => {
      this.requireHatKey(id);
      name = keyName(name);
      await this.commit({ hatKeys: this.hatKeys.map((k) => k.id === id ? { ...k, name } : k) });
      return this.hatKeyView(id);
    });
  }

  /** From now on the key gets 401. It stays listed, marked revoked. */
  revokeHatKey(id: string) {
    return this.change(async () => {
      if (this.requireHatKey(id).revokedAt) return this.hatKeyView(id);
      await this.commit({ hatKeys: this.hatKeys.map((k) => k.id === id ? { ...k, revokedAt: new Date().toISOString() } : k) });
      return this.hatKeyView(id);
    });
  }

  deleteHatKey(id: string) {
    return this.change(async () => {
      this.requireHatKey(id);
      await this.commit({ hatKeys: this.hatKeys.filter((k) => k.id !== id) });
    });
  }

  /**
   * GLOSSARY: Sign-in. Starts one for the account at its provider: Claude may name
   * the caller's browser callback, ChatGPT uses its browser flow unless asked for
   * the device flow. A new sign-in for an account cancels its earlier one.
   */
  async beginSignIn(accountId: string, opts: { redirectUri?: string; browser?: boolean } = {}): Promise<{ providerId: ProviderId; signInId: string; url: string; userCode?: string }> {
    if (this.providerOf(accountId) !== 'openai') return { providerId: 'anthropic', ...this.beginAccountSignIn(accountId, opts.redirectUri) };
    return this.change(async () => {
      this.requireProvider(accountId, 'openai');
      await this.dropSignIns(accountId);
      const result = await this.openai.begin(opts.browser ?? true);
      this.signIns.set(result.signInId, { accountId, providerId: 'openai', at: Date.now() });
      return { providerId: 'openai' as const, ...result };
    });
  }

  /** Claude's half of beginSignIn, which needs no Codex app-server and so answers at once. */
  beginAccountSignIn(accountId: string, redirectUri?: string): { signInId: string; url: string } {
    this.requireProvider(accountId, 'anthropic');
    this.sweepSignIns();
    for (const [key, s] of this.signIns) if (s.accountId === accountId) this.signIns.delete(key);
    const signInId = randomUUID();
    const claude = beginSignIn(undefined, redirectUri);
    this.signIns.set(signInId, { accountId, providerId: 'anthropic', at: Date.now(), claude });
    return { signInId, url: claude.url };
  }

  /**
   * Where the sign-in stands. Claude's stays pending until completed with its
   * code; ChatGPT's asks Codex, which hears of the browser approval itself. A
   * finished one answers complete for a while, so a late poll still sees it.
   */
  signInStatus(signInId: string): Promise<SignInStatus> {
    return this.change(async () => {
      const s = this.requireSignIn(signInId);
      if (s.done) return { status: 'complete', account: s.done };
      if (s.providerId === 'anthropic') return { status: 'pending' };
      const result = await this.openai.status(signInId);
      if (result.status === 'pending') return result;
      const id = s.accountId;
      const previous = this.requireAccount(id).openai;
      await this.commit({ accounts: this.accounts.map((a) => a.id === id ? { ...a, openai: result.account } : a) });
      this.signInChanged(id);
      await this.openai.finish(signInId);
      if (previous) await this.openai.remove(previous.credentialId);
      return this.finishSignIn(signInId, s);
    });
  }

  /**
   * Finishes a sign-in with what the provider's page gave: Claude's pasted code
   * (`code#state`, a redirect address or a bare code) completes it; ChatGPT's
   * browser callback `code` and `state` reach Codex, and its status then says complete.
   */
  async completeAccountSignIn(signInId: string, code: string, state?: string): Promise<SignInStatus> {
    const s = this.requireSignIn(signInId);
    if (s.done) throw new HatError('This sign-in is already complete.', 409);
    if (!s.claude) {
      if (!state) throw new SignInError('Give the state from the address ChatGPT’s page went to.');
      await this.openai.callback(signInId, code, state);
      return { status: 'pending' };
    }
    const p = s.claude;
    // A code given apart from its state, as a browser callback's address holds them, is checked as `code#state`.
    const pasted = state && !code.includes('#') && !/^https?:\/\//.test(code.trim()) ? `${code}#${state}` : code;
    const account = await exchangeCode(this.fetchImpl, p, readPastedCode(pasted, p));
    return this.change(async () => {
      if (this.signIns.get(signInId) !== s) throw new SignInError('This sign-in was cancelled. Start it again.');
      await this.setAccount(s.accountId, account);
      this.signInChanged(s.accountId);
      return this.finishSignIn(signInId, s);
    });
  }

  cancelAccountSignIn(signInId: string) {
    return this.change(async () => {
      this.signIns.delete(signInId);
      await this.openai.cancel(signInId);
    });
  }

  private requireSignIn(signInId: string) {
    this.sweepSignIns();
    const s = this.signIns.get(signInId);
    if (!s) throw new HatError('This sign-in has expired or was cancelled. Start it again.', 404);
    return s;
  }

  private finishSignIn(signInId: string, s: SignIn): SignInStatus {
    const account = this.accountView(s.accountId);
    this.signIns.set(signInId, { accountId: s.accountId, providerId: s.providerId, at: Date.now(), done: account });
    return { status: 'complete', account };
  }

  /** A sign-in expires SIGN_IN_TTL_MS after it started, or after it finished. */
  private sweepSignIns() {
    const now = Date.now();
    for (const [key, s] of this.signIns) if (now - s.at > SIGN_IN_TTL_MS) {
      this.signIns.delete(key);
      if (s.providerId === 'openai' && !s.done) void this.openai.cancel(key);
    }
  }

  /** Inside a change: forgets the account's sign-ins, finished or not, as when it signs out, is deleted or starts another. */
  private async dropSignIns(accountId: string) {
    for (const [key, s] of this.signIns) if (s.accountId === accountId) {
      this.signIns.delete(key);
      if (s.providerId === 'openai' && !s.done) await this.openai.cancel(key);
    }
  }

  /** The models the house's Claude account in use can use, as Anthropic lists them; empty without a signed-in one. */
  async claudeModels(houseId: string): Promise<AnthropicModel[]> {
    this.requireHouse(houseId);
    const id = this.accountIdInUse(houseId, 'anthropic');
    return id ? this.claudeModelLists.models(id) : [];
  }

  /** The models the house's ChatGPT account in use offers. */
  codexModels(houseId: string) {
    const id = this.accountIdInUse(houseId, 'openai');
    return this.accounts.find((a) => a.id === id)?.openai?.models ?? [];
  }

  /**
   * Asks each signed-in ChatGPT account again which models it offers, since they
   * change over time and older sign-ins stored no effort levels. True when any changed.
   */
  async refreshCodexModels(): Promise<boolean> {
    const results = await Promise.all(this.accounts.flatMap((a) => a.openai ? [{ id: a.id, openai: a.openai }] : []).map(async ({ id, openai }) => {
      let models;
      try { models = await this.openai.models(openai); } catch (error) {
        console.error('[sorting-hat] could not read ChatGPT models', (error as Error).message);
        return false;
      }
      if (JSON.stringify(models) === JSON.stringify(openai.models)) return false;
      return this.change(async () => {
        // A sign-out or new sign-in meanwhile has its own models.
        const current = this.accounts.find((a) => a.id === id)?.openai;
        if (current?.credentialId !== openai.credentialId) return false;
        await this.commit({ accounts: this.accounts.map((a) => a.id === id ? { ...a, openai: { ...current, models } } : a) });
        return true;
      });
    }));
    return results.some(Boolean);
  }

  /** The house's ChatGPT account in use (`accountId`), its token and ChatGPT's own id for it. */
  async openaiCredentials(houseId: string, force = false): Promise<{ accountId: string; accessToken: string; chatgptAccountId: string } | null> {
    this.requireHouse(houseId);
    // An automatic switch while refreshing moves on to the new account, once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = this.accountIdInUse(houseId, 'openai');
      const account = this.accounts.find((a) => a.id === id)?.openai;
      if (!account) return null;
      let credentials;
      try { credentials = await this.endsSignIn(id!, this.openai.credentials(account, force)); }
      // An ended sign-in moves the house to its next account.
      catch (error) { if (error instanceof SignInEndedError) continue; throw error; }
      // A sign-out or account switch during refresh must not unlock the previous account.
      if (this.accountIdInUse(houseId, 'openai') === id && this.accounts.find((a) => a.id === id)?.openai === account) return { accountId: id!, accessToken: credentials.accessToken, chatgptAccountId: credentials.accountId };
    }
    return null;
  }

  /**
   * The house a request's key belongs to, and which hat key it is; undefined
   * for an unknown or revoked key.
   */
  houseForKey(key: string): { id: string; hatKeyId: string } | undefined {
    const hash = Buffer.from(hashKey(key), 'hex');
    const hatKey = this.hatKeys.find((k) => timingSafeEqual(Buffer.from(k.hash, 'hex'), hash));
    if (hatKey) return hatKey.revokedAt || !this.houses.some((h) => h.id === hatKey.houseId) ? undefined : { id: hatKey.houseId, hatKeyId: hatKey.id };
    return undefined;
  }

  /** A usable access token for the house, refreshed first when close to expiry (or when forced). */
  async accessToken(houseId: string, { force = false } = {}): Promise<string | null> {
    return (await this.claudeAccess(houseId, force))?.token ?? null;
  }

  /** The house's Claude account in use and its token. */
  async claudeAccess(houseId: string, force = false): Promise<{ accountId: string; token: string } | null> {
    this.requireHouse(houseId);
    // An ended sign-in moves the house to its next account, once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const accountId = this.accountIdInUse(houseId, 'anthropic');
      if (!accountId) return null;
      try { await this.accountAccessToken(accountId, force); }
      catch (error) { if (error instanceof SignInEndedError) continue; throw error; }
      // Preserve the house's routing if its accounts changed while the token refreshed.
      const currentId = this.accountIdInUse(houseId, 'anthropic');
      const token = this.accounts.find((a) => a.id === currentId)?.account?.accessToken;
      return currentId && token ? { accountId: currentId, token } : null;
    }
    return null;
  }

  private async accountAccessToken(accountId: string, force = false): Promise<string | null> {
    const account = this.accounts.find((a) => a.id === accountId)?.account;
    if (!account) return null;
    if (!force && !needsRefresh(account)) return account.accessToken;
    // One refresh per account at a time; concurrent requests share it.
    let pending = this.refreshing.get(accountId!);
    if (!pending) {
      pending = refreshAccount(this.fetchImpl, account).then(async (fresh) => {
        await this.change(async () => {
          if (this.accounts.find((a) => a.id === accountId)?.account === account) await this.setAccount(accountId!, fresh);
        });
        return fresh;
      });
      this.refreshing.set(accountId!, pending);
      void pending.then(
        () => this.refreshing.delete(accountId!),
        () => this.refreshing.delete(accountId!),
      );
    }
    await this.endsSignIn(accountId, pending);
    return this.accounts.find((a) => a.id === accountId)?.account?.accessToken ?? null;
  }

  /** Marks the account when the provider refused its sign-in, so the dashboard asks to sign in again and houses skip it. */
  private async endsSignIn<T>(accountId: string, work: Promise<T>): Promise<T> {
    try { return await work; } catch (error) {
      if (error instanceof SignInEndedError) this.limits.markSignInRequired(accountId, error.message);
      throw error;
    }
  }

  /** Every account's last known limits. */
  limitViews(): AccountLimitsView[] {
    return this.limits.views();
  }

  /**
   * The last known limits of the house's accounts, in its order, as a hat key
   * may see them, with each account's name and whether the house uses it for its
   * next request at that provider; nothing is read again for it (GET /v1/hat/limits).
   */
  houseLimits(houseId: string): HatLimitsView[] {
    const ids = new Set(this.requireHouse(houseId).accountIds);
    const views = this.limits.views().filter((v) => ids.has(v.accountId));
    const now = Date.now();
    const inUse = new Map<ProviderId, string | null>();
    const idInUse = (p: ProviderId) => {
      if (!inUse.has(p)) inUse.set(p, this.accountIdInUse(houseId, p, now));
      return inUse.get(p);
    };
    return [...ids].flatMap((id) => {
      const view = views.find((v) => v.accountId === id);
      return view ? [{ ...view, name: this.requireAccount(id).name, inUse: idInUse(view.providerId) === id }] : [];
    });
  }

  refreshLimits(ids = this.accounts.map((a) => a.id), force = false) {
    for (const id of ids) this.requireAccount(id);
    return this.limits.refresh(ids, force);
  }

  private async readAccountLimits(id: string, signal: AbortSignal) {
    try { return await this.readAccountLimitsOnce(id, signal); } catch (error) {
      if (error instanceof SignInEndedError) throw new LimitsReadError('signInRequired', error.message);
      throw error;
    }
  }

  private async readAccountLimitsOnce(id: string, signal: AbortSignal) {
    const account = this.requireAccount(id);
    if (account.providerId === 'openai') {
      if (!account.openai) throw new LimitsReadError('signInRequired', 'Sign in to this ChatGPT account to read its limits.');
      return openaiLimits(await this.openai.rateLimits(account.openai, signal));
    }
    const send = async (force = false) => {
      const token = await this.accountAccessToken(id, force);
      signal.throwIfAborted();
      if (!token) throw new LimitsReadError('signInRequired', 'Sign in to this Claude account to read its limits.');
      return this.fetchImpl('https://api.anthropic.com/api/oauth/usage', { signal, headers: {
        authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json',
      } });
    };
    let response = await send();
    if (response.status === 401) { await response.body?.cancel(); response = await send(true); }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new LimitsReadError('signInRequired', 'Claude ended this sign-in. Sign in again.');
      if (response.status === 429) throw new LimitsReadError('rateLimited', 'Anthropic is limiting usage checks. Try again later.', retryAfterMs(response.headers.get('retry-after')));
      throw new LimitsReadError('unavailable', 'Anthropic could not provide this account’s limits. Try again.', retryAfterMs(response.headers.get('retry-after')));
    }
    return anthropicLimits(await response.json());
  }

  /** Counts one model request's tokens; never throws into forwarding. */
  recordUsage(entry: UsageEntry) {
    try { this.usage.record(entry); } catch (error) { console.error('[sorting-hat] could not record usage', (error as Error).message); }
  }

  /** GLOSSARY: Usage, for a time range, grouped and split as asked. */
  usageReport(query?: UsageQuery): UsageReport {
    return this.usage.report(query);
  }

  async close(): Promise<void> {
    await this.limits.close();
    await this.usage.close();
    // A refresh still under way stores its rotated token before the state is final.
    await Promise.allSettled(this.refreshing.values());
    await this.store.idle();
    // Codex's sign-in servers close with it, so no sign-in outlives it.
    this.signIns.clear();
    await this.openai.close();
  }

  /** After an account signed in again, out, or was deleted: what was read with its old sign-in is stale. */
  private signInChanged(id: string) {
    this.limits.invalidate(id);
    this.claudeModelLists.forget(id);
  }

  private requireHouse(id: string): StoredHouse {
    const house = this.houses.find((x) => x.id === id);
    if (!house) throw new HatError(`No house ${id}`, 404);
    return house;
  }

  private requireHatKey(id: string): StoredHatKey {
    const key = this.hatKeys.find((k) => k.id === id);
    if (!key) throw new HatError(`No hat key ${id}`, 404);
    return key;
  }

  accountViews(): AccountView[] {
    return this.accounts.map((a) => this.accountView(a.id));
  }

  accountView(id: string): AccountView {
    const a = this.requireAccount(id);
    if (a.providerId === 'openai') return { id: a.id, name: a.name, providerId: 'openai' as const, signedIn: !!a.openai, email: a.openai?.email ?? null, organization: null };
    return { id: a.id, name: a.name, providerId: 'anthropic' as const, signedIn: !!a.account, email: a.account?.email ?? null, organization: a.account?.organization ?? null };
  }

  /** The signed-in account chosen for the house's next request at this provider (see chooseAccount). */
  accountIdInUse(houseId: string, providerId: ProviderId, now = Date.now()) {
    // An account whose sign-in ended is skipped; noteRequest keeps checking it.
    const usable = this.signedInIds(houseId, providerId).filter((id) => !this.limits.signInRequired(id));
    return chooseAccount(usable.map((id) => ({ id, snapshot: this.limits.snapshot(id) })), now);
  }

  /**
   * Keeps the limits behind the choice current while a house is in use. The
   * cache reads each account at most about every five minutes, and right after a
   * shown reset passes.
   */
  noteRequest(houseId: string, providerId: ProviderId) {
    void this.limits.refresh(this.signedInIds(houseId, providerId)).catch((error) => console.error('[sorting-hat] limits refresh failed', (error as Error).message));
  }

  /**
   * After a provider refused a request for limits: reads this account's limits
   * again, so the next choice can move to another account. True when it would.
   */
  async recheckAfterLimit(houseId: string, providerId: ProviderId, accountId: string) {
    await Promise.race([this.limits.refresh([accountId], true), new Promise((r) => setTimeout(r, 5_000).unref())]);
    const next = this.accountIdInUse(houseId, providerId);
    return next !== null && next !== accountId;
  }

  private signedInIds(houseId: string, providerId: ProviderId) {
    return this.selectedIds(houseId, providerId).filter((id) => {
      const a = this.accounts.find((x) => x.id === id);
      return providerId === 'openai' ? !!a?.openai : !!a?.account;
    });
  }

  private selectedIds(houseId: string, providerId: ProviderId) {
    return (this.houses.find((p) => p.id === houseId)?.accountIds ?? []).filter((id) => this.providerOf(id) === providerId);
  }

  private providerOf(id: string): ProviderId | undefined {
    const account = this.accounts.find((a) => a.id === id);
    return account && (account.providerId ?? 'anthropic');
  }

  saveAccount(name: string, id?: string, providerId?: ProviderId) {
    return this.change(async () => {
      name = name.trim();
      if (!name || name.length > 80) throw new HatError('Account name must have 1 to 80 characters.');
      if (id) this.requireAccount(id);
      if (id && providerId && (this.requireAccount(id).providerId ?? 'anthropic') !== providerId) throw new HatError('An account cannot change provider.');
      const saved = id ?? randomUUID();
      const accounts = id ? this.accounts.map((a) => a.id === id ? { ...a, name } : a) : [...this.accounts, { id: saved, name, providerId: providerId ?? 'anthropic', account: null }];
      await this.commit({ accounts });
      return this.accountView(saved);
    });
  }

  deleteAccount(id: string) {
    return this.change(async () => {
      const account = this.requireAccount(id);
      if (this.houses.some((p) => p.accountIds.includes(id))) throw new HatError('Remove this account from its houses before deleting it.', 409);
      await this.commit({ accounts: this.accounts.filter((a) => a.id !== id) });
      this.signInChanged(id);
      await this.dropSignIns(id);
      if (account.openai) await this.openai.remove(account.openai.credentialId);
    });
  }

  signOutAccount(id: string) {
    return this.change(async () => {
      const account = this.requireAccount(id);
      await this.commit({ accounts: this.accounts.map((a) => a.id === id ? { ...a, account: null, openai: null } : a) });
      this.signInChanged(id);
      await this.dropSignIns(id);
      if (account.openai) await this.openai.remove(account.openai.credentialId);
      return this.accountView(id);
    });
  }

  private requireProvider(id: string, providerId: ProviderId) {
    const account = this.requireAccount(id);
    if ((account.providerId ?? 'anthropic') !== providerId) throw new HatError(`Choose a ${providerId} account.`);
    return account;
  }

  private requireAccount(id: string) {
    const account = this.accounts.find((a) => a.id === id);
    if (!account) throw new HatError(`No account ${id}`, 404);
    return account;
  }

  private setAccount(id: string, account: ClaudeAccount | null) {
    this.requireAccount(id);
    return this.commit({ accounts: this.accounts.map((a) => a.id === id ? { ...a, account } : a) });
  }

  private commit(patch: Partial<Omit<HatState, 'version'>>) {
    return this.store.commit({ ...this.store.data, ...patch });
  }

  private change<T>(run: () => Promise<T>): Promise<T> {
    return this.store.change(run);
  }
}

function hashKey(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

function hatKeyView({ hash: _hash, ...view }: StoredHatKey): HatKeyView {
  return view;
}

function houseName(name: unknown) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > 80) throw new HatError('A house name has 1 to 80 characters.');
  return trimmed;
}

function keyName(name: unknown) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > 80) throw new HatError('A hat key name has 1 to 80 characters.');
  return trimmed;
}
