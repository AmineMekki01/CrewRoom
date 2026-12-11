import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { SessionManager } from '../src/core/agents/sessionManager';
import { Team } from '../src/core/crew/team';
import type { ClaudeSessionOpts } from '../src/core/agents/claudeSession';
import type { TicketDraft } from '../src/shared/types';
import type { GitHub, PrState } from '../src/core/workspace/github';
import { AppRunner } from '../src/core/workspace/apps';
import { Accounts } from '../src/core/accounts/accounts';
import { CrewMcpHttp } from '../src/core/crew/crewMcpHttp';

/** A recording GitHub. repo null = a project without a GitHub remote. */
export function fakeGitHub(o: { repo?: string | null; /** A GitLab host: the repo is there. */ host?: string } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const failing = new Set<string>();
  let n = 10;
  const prStates = new Map<number, PrState>();
  /** What a failing check printed, by the check's link. */
  const logs = new Map<string, string>();
  /** What teammates wrote on a PR and nobody answered yet. A reply takes its comment out, as on GitHub. */
  const comments = new Map<number, import('../src/shared/types').PrComment[]>();
  const rec = <T>(method: string, args: unknown[], value: () => T): Promise<T> => {
    calls.push({ method, args });
    if (failing.delete(method)) return Promise.reject(new Error(`${method} failed: HTTP 502`));
    return Promise.resolve(value());
  };
  const gh: GitHub = {
    repoOf: (...a) => rec('repoOf', a, () => (o.repo ? { repo: o.repo, host: o.host ?? null } : null)),
    createIssue: (...a) => rec('createIssue', a, () => ++n),
    closeIssue: (...a) => rec('closeIssue', a, () => undefined),
    pushBranch: (...a) => rec('pushBranch', a, () => undefined),
    createPr: (...a) => rec('createPr', a, () => { const pr = ++n; prStates.set(pr, { state: 'OPEN', mergeable: 'MERGEABLE' }); return pr; }),
    comment: (...a) => rec('comment', a, () => undefined),
    prState: (...a) => rec('prState', a, () => prStates.get(a[1] as number) ?? { state: 'OPEN', mergeable: 'UNKNOWN' }),
    mergePr: (...a) => rec('mergePr', a, () => { prStates.set(a[1] as number, { state: 'MERGED', mergeable: 'UNKNOWN' }); }),
    closePr: (...a) => rec('closePr', a, () => { prStates.set(a[1] as number, { state: 'CLOSED', mergeable: 'UNKNOWN' }); }),
    editPr: (...a) => rec('editPr', a, () => undefined),
    review: (...a) => rec('review', a, () => undefined),
    checkLog: (...a) => rec('checkLog', a, () => logs.get(a[1] as string) ?? ''),
    prComments: (...a) => rec('prComments', a, () => comments.get(a[2]) ?? []),
    reply: (...a) => rec('reply', a, () => { comments.set(a[2], (comments.get(a[2]) ?? []).filter((c) => c.id !== a[3].id)); }),
  };
  return { gh, calls, logs, comments, failNext: (m: string) => failing.add(m), setPr: (pr: number, s: PrState) => prStates.set(pr, s),
    called: (m: string) => calls.filter((c) => c.method === m) };
}

export const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
export const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

export interface Fake { opts: ClaudeSessionOpts; send: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }

/** A real store, session manager and team on a real git repo, with fake agent sessions. */
/** Who a fake session is, from the personality line every prompt starts with. */
const WHO: Record<string, string> = { 'Lea plans': 'Lea', 'Amine builds': 'Amine', 'Nora builds': 'Nora', 'Kai tests': 'Kai', 'Maya designs': 'Maya', 'Sage knows': 'Sage' };
export async function crew(o: {
  github?: ReturnType<typeof fakeGitHub>; browser?: import('../src/core/workspace/browser').Browser | null; codexCharacter?: boolean;
  ios?: import('../src/core/workspace/simulator').IosRunner;
  npm?: import('../src/core/safety/deps').FetchJson;
  /** Where tickets' ports start: a test file that starts real apps takes its own, so files running at once don't clash. */
  portBase?: number;
  /** Adds Maya, a designer. */
  designer?: boolean;
  /** Adds Sage, the chief (knows every project). */
  chief?: boolean;
  /** Adds Ola, a dev and lead on OpenCode. */
  opencodeCharacter?: boolean;
  /** Fake sessions answer by themselves: the reply for (character, message), null = the turn fails. */
  autoReply?: (character: string, text: string) => string | null | Promise<string | null>;
} = {}) {
  /** The note writer's model: learns nothing unless a test says otherwise. */
  const complete = vi.fn(async (_prompt: string) => '{"ops":[]}');
  const proj = tmp('proj-');
  fs.writeFileSync(path.join(proj, 'App.js'), 'app');
  git(proj, ['init', '-q', '-b', 'main']);
  git(proj, ['config', 'user.email', 't@t']);
  git(proj, ['config', 'user.name', 't']);
  const home = tmp('home-');
  const chars = tmp('chars-');
  fs.writeFileSync(path.join(chars, 'Lea.md'), '---\nname: Lea\nroles: [lead, reviewer]\n---\nLea plans and reviews.');
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\nroles: [dev]\n---\nAmine builds.');
  fs.writeFileSync(path.join(chars, 'Nora.md'), '---\nname: Nora\nroles: [dev, qa]\n---\nNora builds.');
  fs.writeFileSync(path.join(chars, 'Kai.md'), '---\nname: Kai\nroles: [qa]\n---\nKai tests thoroughly.');
  if (o.opencodeCharacter) fs.writeFileSync(path.join(chars, 'Ola.md'), '---\nname: Ola\ntool: opencode\nmodel: opencode/deepseek-v4.1-flash-free\nroles: [dev, lead]\n---\nOla is quick.');
  if (o.chief) fs.writeFileSync(path.join(chars, 'Sage.md'), '---\nname: Sage\nroles: [chief]\n---\nSage knows every project.');
  if (o.designer) fs.writeFileSync(path.join(chars, 'Maya.md'), '---\nname: Maya\nroles: [designer]\n---\nMaya designs the product.');
  if (o.codexCharacter) fs.writeFileSync(path.join(chars, 'Lina.md'), '---\nname: Lina\ntool: codex\nroles: [dev, lead]\n---\nLina is quick.');
  /** Codex sessions opened (a fake: no Codex runs in tests). */
  const codexOpened: { opts: import('../src/core/agents/codexSession').CodexSessionOpts; send: any; interrupt: any; close: any }[] = [];
  /** OpenCode sessions opened (a fake). */
  const opencodeOpened: { opts: import('../src/core/agents/opencodeSession').OpencodeSessionOpts; send: any; interrupt: any; close: any }[] = [];
  const crewMcp = new CrewMcpHttp();
  const store = new Store(openDb(':memory:'));
  /** Usage per account config dir (null = the terminal login); unknown = empty. */
  const usage = new Map<string | null, import('../src/shared/types').Usage>();
  const accounts = new Accounts(store.db, { home, usageOf: async (dir) => usage.get(dir) ?? { fiveHour: null, weekly: null, resetsAt: null, at: Date.now() } });
  accounts.ensureDefault();
  accounts.ensureDefault('codex');
  accounts.ensureDefault('opencode');
  const opened: Fake[] = [];
  let team!: Team;
  const mgr = new SessionManager(store, {
    charactersDir: chars, accounts,
    createSession: (opts) => {
      const who = Object.entries(WHO).find(([k]) => opts.systemPromptAppend.startsWith(k))?.[1] ?? '?';
      // Like a real session: interrupting drops the pending answer and ends the turn as stopped.
      let generation = 0;
      let pending = 0;
      const send = o.autoReply
        ? vi.fn((text: string) => {
          const g = generation;
          pending++;
          void Promise.resolve().then(() => o.autoReply!(who, text)).then((reply) => {
            if (g !== generation) return;
            pending--;
            if (reply == null) return opts.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'boom' });
            opts.onEvent({ kind: 'assistant_text', text: reply });
            opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
          });
        })
        : vi.fn();
      const interrupt = vi.fn(async () => {
        generation++;
        if (pending > 0) { pending = 0; opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 0, outputTokens: 0, stopped: true }); }
      });
      const f = { opts, send, interrupt, close: vi.fn() };
      opened.push(f);
      return f as any;
    },
    sessionSetup: (s) => team.sessionSetup(s),
    createCodexSession: (opts) => {
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
      codexOpened.push(f);
      return f as any;
    },
    createOpencodeSession: (opts) => {
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
      opencodeOpened.push(f);
      return f as any;
    },
    opencodeProxy: () => 'http://127.0.0.1:9',
    opencodeHome: path.join(home, 'opencode'),
  });
  const github = o.github ?? fakeGitHub();
  const apps = new AppRunner();
  // Ports away from a Crewroom the user may be running (its tickets use 4100+).
  team = new Team(store, mgr, { portBase: o.portBase ?? 24100, home, charactersDir: chars, github: github.gh, apps, complete, crewMcp, browser: o.browser === undefined ? { channel: 'chrome' } : o.browser, ios: o.ios, npm: o.npm ?? (async () => null), resumeGapMs: 0 });
  const project = store.addProject(proj);
  await team.setupProject(project.id);
  const projectId = project.id;
  const draft = (key: string, assignee = 'Amine', dependsOn: string[] = []): TicketDraft => ({
    key, title: `Ticket ${key}`, spec: 'spec', acceptance: ['works'], dependsOn, assignee,
  });
  /** Approves one ticket for Amine and one for Nora and starts both. */
  const twoDevs = async () => {
    const [a, b] = team.proposePlan(projectId, 0, [draft('a', 'Amine'), draft('b', 'Nora')]);
    team.approvePlan(projectId);
    await team.tick(projectId);
    const fakeFor = (ticketId: number) => opened.find((o) => o.opts.cwd === store.getTicket(ticketId)!.worktree)!;
    return { a, b, amine: fakeFor(a.id), nora: fakeFor(b.id) };
  };
  return { store, mgr, team, opened, codexOpened, opencodeOpened, proj, home, projectId, draft, twoDevs, github, apps, complete, accounts, usage };
}

/** A deterministic embedder for tests: words (after synonyms) hashed into 64 dims, normalised. */
export function fakeEmbedder(synonyms: Record<string, string> = {}) {
  const e = {
    calls: 0,
    async embed(texts: string[]): Promise<Float32Array[]> {
      e.calls++;
      return texts.map((t) => {
        const v = new Float32Array(64);
        for (const w0 of t.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) {
          const w = synonyms[w0] ?? w0;
          let h = 0;
          for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
          v[h % 64] += 1;
        }
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
  return e;
}
