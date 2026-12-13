import fs from 'node:fs';
import path from 'node:path';
import { gitDirsSync } from '../workspace/git';
import { deniedGitCommand, devSandbox, joinSandboxes, readOnlySandbox, reviewSandbox, toolGuard } from '../safety/sandbox';
import { crewroomSecrets, isSecretPath, secretDenyRead, secretReadRules } from '../safety/secrets';
import { timeline, timelineText } from '../crew/timeline';
import { overview } from '../memory/overview';
import { QA_PORT_OFFSET, REVIEW_PORT_OFFSET, scratchDir as scratchFor } from '../crew/pipeline';
import { buildSystemPrompt, readAgentsMd } from '../crew/prompts';
import { crewServer, type ToolCtx } from '../crew/teamTools';
import { playwrightServer } from '../workspace/browser';
import { evidenceDir, listProof, type ProofRole } from '../workspace/evidence';
import { DEV_HOSTS, PACKAGE_REGISTRIES } from '../safety/registries';
import type { CrewMcpHttp } from '../crew/crewMcpHttp';
import type { SessionSetup } from './sessionManager';
import type { Team } from '../crew/team';
import type { Project, Safety, Session, Ticket } from '../../shared/types';
import { appRepoOf, copyOf, reposOf, wantsProof } from '../../shared/repos';

/** Agents' own npm and Playwright browser cache: ~/.npm holds code Crewroom itself runs (npx), so agents can't write it. */
export function agentCache(home: string): string {
  const dir = path.join(home, 'agent-cache');
  fs.mkdirSync(path.join(dir, 'npm'), { recursive: true });
  return dir;
}

/** The env that points npm and Playwright at the shared agent cache. */
export function agentCacheEnv(home: string): Record<string, string> {
  const dir = agentCache(home);
  return { npm_config_cache: path.join(dir, 'npm'), PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'ms-playwright'),
    // git's automatic clean-up after a commit rewrites packed-refs, which the sandbox protects: it would print an error the agent takes for a failed commit.
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false' };
}

// Claude Code's own cross-session tools reach every Claude session on the machine: crew agents talk through the crew tools only.
// The user's personal Playwright plugin asks permission on every step; crew agents use Crewroom's own browser server.
// browser_run_code_unsafe runs arbitrary code in the (unsandboxed) browser server: crew agents never get it.
const NO_CROSS_SESSION = ['SendMessage', 'ListAgents', 'mcp__plugin_playwright_playwright', 'mcp__playwright__browser_run_code_unsafe'];
const LEAD_NO_EDIT = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', ...NO_CROSS_SESSION];
/** Websites devs and QA reach without asking, by the project's level (Hands-off answers the rest itself). */
const hostsFor = (safety: Safety) => (safety === 'careful' ? PACKAGE_REGISTRIES : [...PACKAGE_REGISTRIES, ...DEV_HOSTS]);

/** Whether the project has a browser-test setup: @playwright/test in package.json. */
function hasPlaywrightTests(projectPath: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    return !!(pkg.dependencies?.['@playwright/test'] || pkg.devDependencies?.['@playwright/test']);
  } catch {
    return false;
  }
}

/**
 * What each session runs with, by role: its folder, sandbox, system prompt, crew tools, browser and env.
 * Read-only roles (lead, chat, meeting, designer, chief) can't write; devs, reviewers and QA write only in their own copy.
 */
export class SessionSetups {
  constructor(private team: Team, private o: { home: string; crewMcp?: CrewMcpHttp }) {}

  /** The browser server for a ticket's session, saving proof to that role's folder for the current round. */
  private browserTools(t: Ticket, role: ProofRole) {
    if (!this.team.browser) return null;
    const proofDir = evidenceDir(this.o.home, t, role);
    fs.mkdirSync(proofDir, { recursive: true });
    return { mcpServers: { playwright: playwrightServer(this.team.browser, `/tmp/crewroom-pw-${t.id}`, proofDir) }, allowedTools: ['mcp__playwright'], proofDir };
  }

  /** What a read-only role runs with: its sandbox, its scratch folder and the guard for its tools. */
  private readOnly(s: Session, p: Project, cwd: string, alsoDeny: string[] = []) {
    const tmpDir = path.join(this.o.home, 'tmp', String(p.id), `ro-${s.id}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    return { sandbox: readOnlySandbox({ tmpDir, deny: [...new Set([cwd, p.path, ...alsoDeny])] }), env: { TMPDIR: tmpDir }, preCheck: toolGuard() };
  }

  /** The ticket's proof folder (every round and role), created so agents can be given it to read. */
  private proofRoot(t: Ticket): string {
    const dir = path.dirname(evidenceDir(this.o.home, t, 'dev'));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** How a session runs, with secrets out of reach whatever its role (spec: never read secrets). */
  forSession(s: Session): SessionSetup {
    const setup = this.roleSetup(s);
    const ticket = s.ticketId != null ? this.team.store.getTicket(s.ticketId) : undefined;
    // .env files in the project, this session's folder and the dev's worktree (a reviewer's or QA's copy is elsewhere).
    const p = this.team.project(s.projectId);
    // A project with several repos: every agent can read all of them, and writes only where its role already lets it.
    // Never a repo of its own ticket: the git data of its worktree (or review and QA copy) lives in that repo, and
    // a commit writes there. What it may write in it is the role's own sandbox, as in a one-repo project.
    const ownRepos = ticket ? reposOf(p, ticket).map((r) => r.path) : [];
    const others = p.repos.length > 1 ? p.repos.map((r) => r.path).filter((d) => d !== setup.cwd && !ownRepos.includes(d)) : [];
    const readOnlyDirs = [...(setup.readOnlyDirs ?? []), ...others];
    const otherRepos = toolGuard({ readOnly: others, why: 'another repo of this project' });
    // In a ticket across repos, also each checkout inside this session's folder (a reviewer's or QA's copies).
    const dirs = [...new Set([p.path, ...p.repos.map((r) => r.path), setup.cwd, ...(ticket?.worktree ? reposOf(p, ticket).flatMap((r) => [copyOf(ticket, ticket.worktree!, r), copyOf(ticket, setup.cwd, r)]) : []),
      ...(s.role === 'chief' ? this.team.store.listProjects().map((x) => x.path) : [])])]; // the chief reads every project
    const own = crewroomSecrets(this.o.home);
    const guard = setup.preCheck;
    const fsRules = setup.sandbox?.filesystem;
    return {
      ...setup,
      ...(others.length ? { additionalDirectories: [...(setup.additionalDirectories ?? []), ...others], readOnlyDirs } : {}),
      ...(setup.sandbox ? { sandbox: { ...setup.sandbox, filesystem: { ...fsRules,
        denyRead: [...(fsRules?.denyRead ?? []), ...secretDenyRead(dirs, own)],
        denyWrite: [...(fsRules?.denyWrite ?? []), ...readOnlyDirs] } } } : {}),
      disallowedTools: [...(setup.disallowedTools ?? []), ...secretReadRules(undefined, own)],
      preCheck: (tool, input) => {
        const file = String(input.file_path ?? input.notebook_path ?? input.path ?? '');
        if (tool !== 'Bash' && file && isSecretPath(file, undefined, own)) return `${file} holds secrets: agents never read or change it.`;
        return (tool !== 'Bash' && otherRepos(tool, input)) || (guard?.(tool, input) ?? null);
      },
    };
  }

  private roleSetup(s: Session): SessionSetup {
    const p = this.team.project(s.projectId);
    const ch = this.team.characters().find((c) => c.name === s.character);
    if (!ch) throw new Error(`character not runnable: ${s.character}`);
    const devs = this.team.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    const ticket = s.ticketId != null ? this.team.store.getTicket(s.ticketId) : undefined;
    // Without a ticket (the lead, a chat): what depends on a repo is read from the project's first one. A ticket
    // across repos: from the one that gets started and looked at.
    const repo = ticket ? appRepoOf(p, ticket) : p.repos[0];
    const mine = ticket ? reposOf(p, ticket) : [];
    const ctx: ToolCtx = { team: this.team, sessionId: s.id, character: s.character, role: s.role, projectId: p.id, ticketId: ticket?.id ?? null, playbookSeen: p.repos.length > 1 ? this.team.playbook.seenIds(p.id, p.repos.map((r) => r.id)) : this.team.playbook.seenIds(p.id) };
    if (s.role === 'chief') {
      // Spec 2026-12-02: reads every project, writes none; its tools search and read all of them.
      const folders = this.team.store.listProjects().map((x) => x.path).filter((d) => fs.existsSync(d));
      const crew = this.o.crewMcp ? () => this.o.crewMcp!.register(ctx) : undefined;
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: [...LEAD_NO_EDIT, 'WebFetch', 'WebSearch'], mcpServers: { crew: crewServer(ctx) },
        ...this.readOnly(s, p, p.path, folders), additionalDirectories: folders,
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'chief', project: p, devs, roster: [],
          chief: { overview: overview(this.team.store, this.team.memory, Date.now()), earlier: this.team.chats.earlierChat(s) } }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    const roster = this.team.roster(p.id).filter((r) => r.name !== s.character || !ticket || r.ticket !== `#${ticket.id} "${ticket.title}"`);
    const run = this.team.runs.get(p.id);
    const improve = (s.role === 'ideator' || s.role === 'helper') && run
      ? { question: run.question, lead: run.lead, helpers: run.helpers, notPicked: this.team.notPicked(p.id) }
      : undefined;
    const scratchDir = ticket ? path.join(this.o.home, 'tmp', String(p.id), String(ticket.id)) : undefined;
    const hasBrowserTests = hasPlaywrightTests(repo.path);
    // Proof is only asked for when the agent can make it: an app command and a browser (devs: on GitHub projects).
    const canProve = wantsProof(repo) && !!this.team.browser && (s.role !== 'dev' || !!repo.githubRepo);
    const memory = this.team.memory.forPrompt({ projectId: p.id, character: s.character, text: ticket ? `${ticket.title} ${ticket.spec}` : improve?.question ?? '' });
    this.team.memory.recordUse([...memory.preferences, ...memory.lessons, ...memory.project].map((n) => n.id), { sessionId: s.id, ticketId: ticket?.id ?? null, how: 'prompt' });
    // In the folder of a ticket across repos, each repo's own AGENTS.md is one level down.
    const agentsMd = ticket && mine.length > 1 && s.cwd && s.cwd !== p.path
      ? mine.flatMap((r) => { const text = readAgentsMd(copyOf(ticket, s.cwd!, r)); return text ? [`### ${r.name}\n${text}`] : []; }).join('\n\n') || undefined
      : readAgentsMd(s.cwd ?? p.path);
    // Dev and QA work in sandboxed copies and may try commands; chats and meetings only read the playbook.
    const playbook = this.team.playbook.promptFor(p, s.role === 'dev' || s.role === 'qa' ? 'discover' : 'maintain', ticket ? mine.map((r) => r.id) : undefined);
    const playbookToRead = this.team.playbook.promptFor(p, 'read');
    const designers = this.team.characters().filter((c) => c.roles.includes('designer') && !c.unsupported).map((c) => c.name);
    const phone = s.role === 'qa' && ticket?.needsNative && repo.testing === 'ios' ? ('ios' as const) : undefined;
    const prompt = buildSystemPrompt({ character: ch, role: s.role, project: p, ticket, devs, roster, improve, scratchDir, hasBrowserTests, canProve, memory, agentsMd, playbook, designers, phone });
    const mcpServers = { crew: crewServer(ctx) };
    // The ticket's checkouts in one of its folders (the dev's, the reviewer's, QA's): one, or one per repo side by side.
    const copiesIn = (folder: string) => mine.map((r) => { const worktree = copyOf(ticket!, folder, r); return { worktree, ...gitDirsSync(worktree, r.defaultBranch ?? 'main') }; });
    // Codex reaches the same crew tools over the local MCP server (spec §24).
    const crew = this.o.crewMcp ? () => this.o.crewMcp!.register(ctx) : undefined;
    if (s.role === 'meeting') {
      const m = this.team.store.getMeeting(s.meetingId ?? -1);
      if (!m) throw new Error('this meeting no longer exists');
      const roleOf = (n: string) => this.team.characters().find((c) => c.name === n)?.roles.join(', ') ?? '';
      const meeting = `${m.title} (${m.kind}), hosted by ${m.host}. People: ${m.participants.map((n) => `${n} (${roleOf(n)})`).join(', ')}, and the user.`;
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers, ...this.readOnly(s, p, p.path),
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'meeting', project: p, devs, roster: [], memory, agentsMd, playbook: playbookToRead,
          chat: { work: timelineText(timeline(this.team.store, p.id, s.character)), runningNow: '', earlier: '' }, meeting, host: m.host === s.character }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'chat') {
      const running = this.team.store.listSessions(p.id).filter((x) => x.character === s.character && x.role !== 'chat' && x.status === 'running');
      const chat = {
        work: timelineText(timeline(this.team.store, p.id, s.character)),
        runningNow: running.map((x) => `- ${x.title} (${x.role}): working now. What you know of it is as of its last step.`).join('\n'),
        earlier: this.team.chats.earlierChat(s),
      };
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers, ...this.readOnly(s, p, p.path),
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'chat', project: p, devs, roster: [], memory, agentsMd, playbook: playbookToRead, chat }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'designer') {
      // The check looks at this round's screenshots from the dev and the reviewer.
      const dirs = ticket?.status === 'in_design_check' ? (['dev', 'review'] as const).map((r) => evidenceDir(this.o.home, ticket, r)).filter((d) => fs.existsSync(d)) : [];
      const shots = dirs.flatMap((d) => listProof(d)).filter((x) => x.kind === 'image').map((x) => `- ${x.local}`);
      const seen = shots.length ? `\n\n## Screenshots of this round\n${shots.join('\n')}` : dirs.length || ticket?.status === 'in_design_check' ? '\n\n## Screenshots of this round\n(none: judge from the code and say what you could not see)' : '';
      // The whole ticket's proof (every round and role) is readable: no question to the user per screenshot.
      const proof = ticket ? [path.dirname(evidenceDir(this.o.home, ticket, 'dev'))].filter((d) => fs.existsSync(d)) : [];
      return { cwd: s.cwd ?? p.path, systemPromptAppend: prompt + seen, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        ...this.readOnly(s, p, s.cwd ?? p.path), additionalDirectories: proof, codex: { sandboxMode: 'read-only', writable: [], crew } };
    }
    if (s.role === 'lead' || s.role === 'ideator' || s.role === 'helper') {
      return { cwd: p.path, systemPromptAppend: prompt, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        ...this.readOnly(s, p, p.path), codex: { sandboxMode: 'read-only', writable: [], crew } };
    }
    if (s.role === 'reviewer' && ticket?.worktree) {
      const tmpDir = scratchFor(this.o.home, ticket, '-review');
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofDir = path.dirname(evidenceDir(this.o.home, ticket, 'review'));
      fs.mkdirSync(proofDir, { recursive: true });
      const dev = copiesIn(ticket.worktree);
      // A reviewer from before Stage 3.5 works in the dev's worktree: it resumes read-only (no copy of its own).
      const ownCopy = s.cwd && s.cwd !== ticket.worktree ? s.cwd : null;
      const own = ownCopy ? copiesIn(ownCopy) : null;
      const review = ownCopy ? this.browserTools(ticket, 'review') : null;
      return {
        cwd: ownCopy ?? ticket.worktree, systemPromptAppend: prompt, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        // One rule set per repo of the ticket: its own copy is writable, the dev's worktree and the repo's git data are not.
        sandbox: joinSandboxes(dev.map((d, i) => reviewSandbox({ worktree: d.worktree, ownCopy: own?.[i].worktree ?? tmpDir, ownGitDir: own?.[i].own ?? tmpDir, tmpDir,
          gitDir: d.common, devGitDir: d.own, agentCache: agentCache(this.o.home) }))),
        additionalDirectories: [tmpDir, proofDir],
        preCheck: (tool, input) => (tool === 'Bash' ? deniedGitCommand(String(input.command ?? '')) : null),
        // A branch that never exists: the hooks then refuse every ref change from this session.
        env: {
          PORT: String(ticket.port! + REVIEW_PORT_OFFSET), TMPDIR: tmpDir, CREWROOM_AGENT_BRANCH: `swarm/none-${ticket.id}-review`,
          ...agentCacheEnv(this.o.home), ...(review ? { CREWROOM_PROOF_DIR: review.proofDir } : {}),
        },
        ...(review ? { mcpServers: { ...mcpServers, ...review.mcpServers }, allowedTools: review.allowedTools } : {}),
        // On Codex: writes only in its own copy (cwd), its git data and scratch; an old reviewer reads only.
        codex: own ? { sandboxMode: 'workspace-write', writable: own.map((c) => c.own), crew, browser: review?.mcpServers.playwright }
          : { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'qa' && ticket && s.cwd) {
      const qaBrowser = this.browserTools(ticket, 'qa');
      const tmpDir = scratchFor(this.o.home, ticket, '-qa');
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofRoot = this.proofRoot(ticket);
      const copies = copiesIn(s.cwd);
      return {
        cwd: s.cwd, systemPromptAppend: prompt, permissionMode: 'acceptEdits',
        sandbox: joinSandboxes(copies.map((c) => devSandbox({ worktree: c.worktree, tmpDir, gitDir: c.common, worktreeGitDir: c.own, userBranches: c.userBranches, noRefs: true, agentCache: agentCache(this.o.home), hosts: hostsFor(p.safety) }))),
        additionalDirectories: [tmpDir, proofRoot], readOnlyDirs: [proofRoot],
        preCheck: toolGuard({ readOnly: [proofRoot] }),
        disallowedTools: NO_CROSS_SESSION,
        env: { PORT: String(ticket.port! + QA_PORT_OFFSET), TMPDIR: tmpDir, CREWROOM_AGENT_BRANCH: `swarm/none-${ticket.id}-qa`, ...agentCacheEnv(this.o.home), ...(qaBrowser ? { CREWROOM_PROOF_DIR: qaBrowser.proofDir } : {}) },
        mcpServers: { ...mcpServers, ...qaBrowser?.mcpServers },
        allowedTools: qaBrowser?.allowedTools ?? [],
        codex: { sandboxMode: 'workspace-write', writable: copies.map((c) => c.own), crew, browser: qaBrowser?.mcpServers.playwright },
      };
    }
    if (s.role === 'dev' && ticket?.worktree) {
      // A scratch folder outside the worktree, so quick checks never end up in the commit.
      const tmpDir = scratchDir!;
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofRoot = this.proofRoot(ticket);
      const devBrowser = repo.githubRepo ? this.browserTools(ticket, 'dev') : null;
      const env: Record<string, string> = {
        PORT: String(ticket.port), CREWROOM_AGENT_BRANCH: ticket.branch!, TMPDIR: tmpDir, ...agentCacheEnv(this.o.home), ...(devBrowser ? { CREWROOM_PROOF_DIR: devBrowser.proofDir } : {}),
      };
      for (let i = 1; i <= 9; i++) env[`SWARM_PORT_${i}`] = String(ticket.port! + i);
      // One worktree, or one per repo side by side in the ticket's folder: the dev writes in each and commits in each.
      const copies = copiesIn(ticket.worktree);
      return {
        cwd: ticket.worktree,
        systemPromptAppend: prompt,
        permissionMode: 'acceptEdits',
        sandbox: joinSandboxes(copies.map((c) => devSandbox({ worktree: c.worktree, tmpDir, gitDir: c.common, worktreeGitDir: c.own, userBranches: c.userBranches, agentCache: agentCache(this.o.home), hosts: hostsFor(p.safety) }))),
        // On Codex: commits need the worktree's and the repo's git data; the git hooks still refuse other branches.
        // On Codex (no deny list, and the hooks trust an env var the agent controls): only what a commit on its own
        // branch writes. Never the repo's config, hooks, HEAD or the user's branches (review of 5b, C1).
        codex: { sandboxMode: 'workspace-write', crew, browser: devBrowser?.mcpServers.playwright,
          writable: [...copies.flatMap((c) => [...(mine.length > 1 ? [c.worktree] : []), c.own, `${c.common}/objects`, `${c.common}/refs/heads/swarm`, `${c.common}/logs`]), agentCache(this.o.home)] },
        additionalDirectories: [tmpDir, proofRoot], readOnlyDirs: [proofRoot],
        preCheck: toolGuard({ readOnly: [proofRoot] }),
        disallowedTools: NO_CROSS_SESSION,
        env,
        mcpServers: { ...mcpServers, ...devBrowser?.mcpServers },
        allowedTools: devBrowser?.allowedTools ?? [],
      };
    }
    // A plain chat session (no ticket): Stage 1 behaviour, no crew tools.
    return { cwd: s.cwd ?? p.path, systemPromptAppend: ch.personality, codex: { sandboxMode: 'workspace-write', writable: [] } };
  }
}
