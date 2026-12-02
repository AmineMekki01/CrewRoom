import os from 'node:os';
import path from 'node:path';
import { safeStorage, shell } from 'electron';
import { runSignIn, type SignInRun } from '../core/accounts/signIn';
import { claudeBinary } from '../core/agents/claudeSession';
import { codexBinary } from '../core/agents/codexSession';
import { opencodeBinary, opencodeHomeEnv } from '../core/agents/opencodeSession';
import { agentOpencodeModels, claudeModels, codexModels } from '../core/agents/models';
import { swarmHome } from '../core/data/paths';
import { spawnPty, killPty } from './pty';
import type { Accounts } from '../core/accounts/accounts';
import type { Account, ModelChoice, Provider } from '../shared/types';
import type { Handlers, IpcContext } from './ipc';

let claudeList: Promise<ModelChoice[]> | null = null;
let opencodeList: Promise<ModelChoice[]> | null = null;
/** If Claude Code can't be asked (not logged in), the aliases it always accepts. */
const FALLBACK_CLAUDE: ModelChoice[] = [
  { value: '', name: 'Default', description: "Claude Code's recommended model", more: false },
  ...['opus', 'sonnet', 'haiku'].map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1), description: '', more: false })),
];

/** The window's handlers for accounts (spec §23): Crewroom's own logins, API keys and each tool's model list. */
export function accountHandlers({ accounts, toWindow, confirm }: Pick<IpcContext, 'toWindow' | 'confirm'> & { accounts: Accounts }): Handlers {
  const opencodeHome = path.join(swarmHome(), 'opencode');
  /**
   * Signs one of Crewroom's own accounts in, in its own folder, with the tool's own browser sign-in (never the
   * terminal's login). Progress goes to the window as swarm:signIn { accountId, url? | done? | error? }.
   */
  const signIns = new Map<number, SignInRun>();
  const signIn = (account: Account, o: { sso?: boolean; email?: string } = {}) => {
    signIns.get(account.id)?.cancel();
    const codex = account.provider === 'codex';
    // OpenCode: the agents' own OpenCode home signs in to the user's OpenCode Console (its device sign-in, in the
    // browser). OpenCode only prints the page, so Crewroom opens it.
    const opencode = account.provider === 'opencode';
    let opened = false;
    const run = runSignIn({
      command: opencode ? opencodeBinary() : codex ? codexBinary() : claudeBinary(),
      args: opencode ? ['--standalone', 'auth', 'login', 'OpenCode Console', '--method', 'device']
        : codex ? ['login'] : ['auth', 'login', o.sso ? '--sso' : '--claudeai', ...(o.email ? ['--email', o.email] : [])],
      env: opencode ? opencodeHomeEnv(opencodeHome) : codex ? { CODEX_HOME: account.configDir! } : { CLAUDE_CONFIG_DIR: account.configDir! },
      onUrl: (url) => {
        if (opencode && !opened) { opened = true; void shell.openExternal(url); }
        toWindow('swarm:signIn', { accountId: account.id, url });
      },
    });
    signIns.set(account.id, run);
    toWindow('swarm:signIn', { accountId: account.id, waiting: true });
    run.done.then(async () => {
      if (signIns.get(account.id) !== run) return; // a newer sign-in replaced this one
      accounts.update(account.id, { enabled: true });
      if (opencode) opencodeList = null; // its models are now the account's
      await accounts.refreshInfo(account.id);
      await accounts.refresh(account.id);
      toWindow('swarm:signIn', { accountId: account.id, done: true });
    }, (e: Error) => { if (signIns.get(account.id) === run) toWindow('swarm:signIn', { accountId: account.id, error: e.message }); })
      .finally(() => { if (signIns.get(account.id) === run) signIns.delete(account.id); });
    return { account };
  };
  return {
    listAccounts: () => accounts.list().map((a) => ({ ...a, usage: accounts.usage(a.id), notice: accounts.notice(a.id), ...(a.apiKey ? { spentToday: accounts.spentToday(a.id) } : {}) })),
    listModels: async () => {
      // Each tool's own list, read once per run: Claude Code's picker (no tokens) and Codex's model cache.
      const own = accounts.list('claude-code').find((a) => a.configDir && a.email);
      claudeList ??= claudeModels(undefined, own?.configDir ?? undefined).catch((e) => { claudeList = null; console.error('model list unavailable:', e); return FALLBACK_CLAUDE; });
      const codexHome = accounts.list('codex')[0] ? accounts.dirOf(accounts.list('codex')[0]) : path.join(os.homedir(), '.codex');
      opencodeList ??= agentOpencodeModels(path.join(swarmHome(), 'opencode')).catch(() => { opencodeList = null; return [{ value: '', name: "OpenCode's default", description: '', more: false }]; });
      return { 'claude-code': await claudeList, codex: codexModels(codexHome), opencode: await opencodeList };
    },
    addAccount: (provider: Provider = 'claude-code', o: { sso?: boolean; email?: string; terminal?: boolean } = {}) => {
      // OpenCode: one account, the agents' own OpenCode home. Signed in to the OpenCode Console in the browser; other
      // providers (an own API key) through OpenCode's sign-in in a terminal tab. Free models need no sign-in.
      if (provider === 'opencode' && !o.terminal) return signIn(accounts.ensureDefault('opencode'));
      if (provider === 'opencode') {
        const home = path.join(swarmHome(), 'opencode');
        const account = accounts.ensureDefault('opencode');
        signIns.get(account.id)?.cancel(); // one sign-in at a time writes the agents' OpenCode logins
        const ptyId = spawnPty(swarmHome(), (id, data) => toWindow('swarm:ptyData', { id, data }), (id, code) => { opencodeList = null; void accounts.refreshInfo(account.id); toWindow('swarm:ptyExit', { id, code }); },
          `'${opencodeBinary()}' --standalone auth login`, opencodeHomeEnv(home));
        return { account, ptyId, title: 'Sign in OpenCode for agents' };
      }
      return signIn(accounts.add(provider), o);
    },
    signIn: (accountId: number, o?: { sso?: boolean; email?: string }) => signIn(accounts.get(accountId)!, o),
    signInCode: (accountId: number, code: string) => signIns.get(accountId)?.submitCode(code),
    cancelSignIn: (accountId: number) => signIns.get(accountId)?.cancel(),
    addApiKey: async (key: string) => {
      const k = key.trim();
      if (!/^sk-ant-[\w-]{20,}$/.test(k)) throw new Error('That doesn\'t look like an Anthropic API key (it starts with sk-ant-).');
      // Checked with Anthropic before it's saved (listing models costs nothing).
      const r = await fetch('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': k, 'anthropic-version': '2023-06-01' } }).catch(() => null);
      if (!r) throw new Error("Couldn't reach Anthropic to check the key. Check your connection and try again.");
      if (r.status === 401 || r.status === 403) throw new Error('Anthropic refused that key.');
      if (!safeStorage.isEncryptionAvailable()) throw new Error("The keychain isn't available to store the key safely.");
      return accounts.addApiKey('claude-code', safeStorage.encryptString(k).toString('base64'), k);
    },
    loginDone: async (accountId: number, ptyId: string) => {
      accounts.update(accountId, { enabled: true });
      killPty(ptyId);
      await accounts.refreshInfo(accountId);
      await accounts.refresh(accountId);
    },
    updateAccount: (id: number, patch: { cap?: number; enabled?: boolean; label?: string; dailyUsd?: number | null }) => accounts.update(id, patch),
    removeAccount: async (id: number) => {
      const a = accounts.get(id);
      if (a && await confirm(`Remove ${a.label}?`, 'Agents stop using it. Its login folder stays on disk.', 'Remove')) accounts.remove(id);
    },
    refreshAccounts: async () => { await accounts.refreshInfo(); await accounts.refresh(); },
  };
}
