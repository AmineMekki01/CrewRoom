import fs from 'node:fs';
import path from 'node:path';
import { dialog, shell, type BrowserWindow } from 'electron';
import { XCODE_STORE, checkNative, isMobileProject } from '../core/workspace/native';
import { isSignInPage } from '../core/accounts/signIn';
import { codexBinary } from '../core/agents/codexSession';
import { opencodeBinary, opencodeConfigChanges, opencodeHomeEnv } from '../core/agents/opencodeSession';
import { loadCharacters, saveCharacter, deleteCharacter, type CharacterInput } from '../core/crew/characters';
import { swarmHome } from '../core/data/paths';
import { timeline } from '../core/crew/timeline';
import { gitState } from '../core/workspace/git';
import { claudeAccount } from '../core/accounts/terminalLogin';
import { listProof } from '../core/workspace/evidence';
import { spawnPty, writePty, resizePty, killPty } from './pty';
import type { Accounts } from '../core/accounts/accounts';
import type { SessionManager } from '../core/agents/sessionManager';
import type { Store } from '../core/data/store';
import type { Team } from '../core/crew/team';
import type { GitState, MeetingKind, NoteKind, RepoDraft, RepoSettings, Safety, Testing } from '../shared/types';
import { detectKind, findRepos } from '../core/workspace/repos';
import { copyOf, hostName, mergeStep, prWord, repoOf, reposOf, ticketChecks } from '../shared/repos';
import type { notifications } from './notifications';

export type Handlers = Record<string, (...a: any[]) => unknown>;

/** What the handlers reach: the app's parts and a few window helpers. */
export interface IpcContext {
  store: Store;
  team: Team;
  mgr: SessionManager;
  accounts: Accounts;
  charactersDir: string;
  win: () => BrowserWindow | null;
  toWindow: (channel: string, payload: unknown) => void;
  /** A yes/no box in the window (always yes in smoke runs with CREWROOM_SMOKE_YES=1). */
  confirm: (message: string, detail: string, ok: string) => Promise<boolean>;
  notify: ReturnType<typeof notifications>;
}

/** The window's handlers for projects, sessions, tickets, the crew, memory and terminals (swarm:<name>). */
/** What setting up git will do in one folder, for the confirm dialog. */
function setupLine(name: string | null, st: GitState): string {
  const files = `${st.fileCount} file${st.fileCount === 1 ? '' : 's'}`;
  const what = st.repo && st.hasCommit ? 'is already a git repo: Crewroom records its branch and adds its guard hooks, and commits nothing.'
    : `${st.repo ? '' : 'becomes a git repo and '}gets a first commit of ${files} ("Initial commit"; files in .gitignore are skipped).`;
  return name ? `${name} ${what}` : `This folder ${what}`;
}

export function crewHandlers(ctx: IpcContext): Handlers {
  /** The folder the user picks (a smoke run names it instead: no dialog can be driven there). */
  const pickFolder = async (): Promise<string | null> => {
    if (process.env.CREWROOM_SMOKE && process.env.CREWROOM_SMOKE_PICK) return process.env.CREWROOM_SMOKE_PICK;
    const r = await dialog.showOpenDialog(ctx.win()!, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  };
  const { store, team, mgr, accounts, charactersDir: dir, toWindow, confirm } = ctx;
  return {
    listProjects: () => store.listProjects(),
    pickAndAddProject: async () => {
      const dir = await pickFolder();
      if (!dir) return null;
      // A folder that holds git repos: the user picks which ones make up the project.
      const repos = store.listProjects().some((p) => p.path === dir) ? [] : findRepos(dir);
      return repos.length ? { dir, repos } : store.addProject(dir);
    },
    addProjectWith: async (dir: string, repos: RepoDraft[]) => {
      const p = store.addProject(dir, repos);
      // Repos that already have commits need nothing committed: they are made ready at once.
      const states = await Promise.all(p.repos.map((x) => gitState(x.path)));
      return states.every((st) => st.repo && st.hasCommit) ? (await team.setupProject(p.id)).project : p;
    },
    addRepo: async (projectId: number) => {
      const dir = await pickFolder();
      if (!dir) return null;
      const st = await gitState(dir);
      if (!(st.repo && st.hasCommit) && !(await confirm(`Set up git in "${path.basename(dir)}"?`, setupLine(path.basename(dir), st), 'Set up git'))) return null;
      return team.addRepo(projectId, { path: dir, name: path.basename(dir).replace(/[^\w.-]+/g, '-').slice(0, 40), kind: detectKind(dir) });
    },
    updateRepo: (repoId: number, patch: RepoSettings) => team.updateRepo(repoId, patch),
    removeRepo: async (repoId: number) => {
      const repo = store.listProjects().flatMap((p) => p.repos).find((x) => x.id === repoId);
      if (!repo || !(await confirm(`Remove ${repo.name} from the project?`, 'Its folder is not touched. Its playbook page is deleted.', 'Remove'))) return null;
      return team.removeRepo(repoId);
    },
    removeProject: async (projectId: number) => {
      const p = store.getProject(projectId);
      if (!p) return false;
      const r = await dialog.showMessageBox(ctx.win()!, {
        type: 'warning',
        buttons: ['Remove', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `Remove "${p.name}" from Crewroom?`,
        detail: 'Its sessions and their history are deleted from Crewroom. The project folder and your files are not touched.',
      });
      if (r.response !== 0) return false;
      mgr.removeProject(projectId);
      return true;
    },
    claudeAccount: () => claudeAccount(),
    listCharacters: () => loadCharacters(dir),
    openCharactersFolder: () => shell.openPath(dir),
    saveCharacter: (c: CharacterInput, originalName?: string) => saveCharacter(dir, c, originalName),
    deleteCharacter: async (name: string) => {
      if (await confirm(`Delete ${name}?`, 'Their character file is removed. Past sessions and memory notes stay.', 'Delete')) deleteCharacter(dir, name, team.characterBusy(name));
    },
    listSessions: (projectId: number) => store.listSessions(projectId),
    listEvents: (sessionId: number) => store.listEvents(sessionId),
    pendingPermissions: () => mgr.pendingPermissions(),
    startSession: (i) => mgr.start(i),
    send: (sessionId: number, text: string) => mgr.send(sessionId, text),
    stop: (sessionId: number) => mgr.stop(sessionId),
    resolvePermission: (requestId: string, d: 'allow' | 'deny') => mgr.resolvePermission(requestId, d),
    allowAlways: (requestId: string) => team.allowAlways(requestId),
    pauseResumed: (itemId: number) => team.pauseResumed(itemId),
    resumeOnOpen: () => store.getSetting('resumeOnOpen') !== 'false',
    setResumeOnOpen: (on: boolean) => store.setSetting('resumeOnOpen', on ? 'true' : 'false'),
    listRules: (projectId: number) => team.rules(projectId),
    removeRule: (id: number) => team.removeRule(id),
    setSafety: (projectId: number, safety: Safety) => team.setSafety(projectId, safety),
    recentDecisions: (projectId: number) => team.recentDecisions(projectId),
    // What the board says before git is set up: the first repo that still needs it.
    projectGit: async (projectId: number) => {
      const states = await Promise.all(store.getProject(projectId)!.repos.map((x) => gitState(x.path)));
      return states.find((st) => !(st.repo && st.hasCommit)) ?? states[0];
    },
    setupProject: async (projectId: number) => {
      const p = store.getProject(projectId)!;
      const lines = await Promise.all(p.repos.map(async (x) => setupLine(p.repos.length > 1 ? x.name : null, await gitState(x.path))));
      const ok = await confirm(`Set up git in "${p.name}"?`, `${lines.join('\n')}\nEach agent then works on its own copy and branch.`, 'Set up git');
      return ok ? team.setupProject(projectId) : null;
    },
    startPlan: (i: { projectId: number; lead: string; spec: string }) => team.startPlan(i.projectId, i.lead, i.spec),
    listTickets: (projectId: number) => store.listTickets(projectId),
    approvePlan: (projectId: number) => team.approvePlan(projectId),
    discardPlan: async (projectId: number) => {
      if (await confirm('Discard this plan?', 'The proposed tickets are deleted. Nothing has run yet.', 'Discard')) team.discardPlan(projectId);
    },
    editTicket: (id: number, patch) => team.editTicket(id, patch),
    deleteTicket: (id: number) => team.deleteTicket(id),
    setMaxConcurrent: (projectId: number, n: number) => team.setMaxConcurrent(projectId, n),
    merge: async (ticketId: number) => {
      const t = store.getTicket(ticketId)!;
      const p = store.getProject(t.projectId)!;
      const repo = repoOf(p, t);
      const step = mergeStep(p, t);
      const ci = ticketChecks(t);
      // Merging doesn't wait for CI: say so when something is still running.
      const running = ci?.state === 'pending' ? `\n\n${ci.title} on ${hostName(repo)}. Merging now doesn't wait for them.` : '';
      if (step.prs.length > 1) {
        // A ticket across repos: what this click merges, in order, and where it stops.
        const [first] = step.now;
        const named = step.now.map((x) => `${x.repo.name} ${prWord(x.repo)}${x.pr}`);
        const done = step.prs.length - step.left.length;
        const detail = [
          done ? `${done} of ${step.prs.length} already merged.` : '',
          step.now.length > 1 ? `Merges them on ${hostName(first.repo)} in this order: ${named.join(', then ')}.` : `Merges ${named[0]} on ${hostName(first.repo)} (${first.repo.githubRepo}).`,
          step.stopsAt ? `Stops before ${step.stopsAt.repo.name} ${prWord(step.stopsAt.repo)}${step.stopsAt.pr}: merging ${step.stopsAt.repo.name} deploys, so that one waits for your next Merge.` : "Then updates the default branches here and removes the ticket's worktrees.",
          first.repo.mergingDeploys ? `\nMerging ${first.repo.name} deploys.` : '',
        ].filter(Boolean).join('\n') + running;
        if (!(await confirm(step.now.length > 1 ? `Merge ${step.now.length} PRs of "${t.title}"?` : `Merge ${named[0]} "${t.title}"?`, detail, first.repo.mergingDeploys ? 'Merge and deploy' : 'Merge'))) return false;
        await team.merge(ticketId);
        return true;
      }
      const detail = repo.githubRepo
        ? `Merges ${prWord(repo)}${t.pr} on ${hostName(repo)} (${repo.githubRepo}), which closes issue #${t.issue ?? '?'}. Then updates ${repo.defaultBranch} here and removes the ticket's worktrees.`
        : `Merges ${t.branch} in ${repo.path}, then removes the ticket's worktree and branch.`;
      if (!(await confirm(repo.githubRepo ? `Merge ${prWord(repo)}${t.pr} "${t.title}"?` : `Merge "${t.title}" into ${repo.defaultBranch}?`, (repo.mergingDeploys ? `${detail}\n\nMerging ${repo.name} deploys.` : detail) + running, repo.mergingDeploys ? 'Merge and deploy' : 'Merge'))) return false;
      await team.merge(ticketId);
      return true;
    },
    inbox: (projectId: number) => team.inbox(projectId),
    home: () => team.home(),
    setMaxAgents: (n: number) => team.setMaxAgents(n),
    answer: (itemId: number, answer: string) => team.answer(itemId, answer),
    dismiss: (itemId: number) => team.dismiss(itemId),
    resume: (itemId: number) => team.resume(itemId),
    ticketCosts: (projectId: number) => team.ticketCosts(projectId),
    setTesting: (projectId: number, testing: Testing) => team.setTesting(projectId, testing),
    nativeCheck: async (projectId: number) => ({ mobile: store.getProject(projectId)!.repos.some((x) => isMobileProject(x.path)), ...(await checkNative()) }),
    listMessages: (projectId: number) => store.listMessages(projectId),
    startImprove: (i: { projectId: number; lead: string; helpers: string[]; question: string }) =>
      team.startImprove(i.projectId, i.lead, i.helpers, i.question).lead,
    listProposals: (projectId: number) => team.listProposals(projectId),
    acceptProposal: (id: number, picked: number[], note?: string) => team.acceptProposal(id, picked, note),
    dismissProposal: (id: number) => team.dismissProposal(id),
    userMessage: (i: { projectId: number; to: string; text: string; mode: 'nudge' | 'redirect'; target?: { sessionId: number } }) => team.userMessage(i.projectId, i.to, i.text, i.mode, i.target),
    redirect: async (sessionId: number, text: string) => {
      await mgr.stop(sessionId);
      mgr.send(sessionId, text);
    },
    retryTicket: (id: number, note?: string) => team.retryTicket(id, note),
    // GitHub, and the GitLab hosts the user's own repos are on.
    openExternal: (url: string) => {
      const known = /^https:\/\/github\.com\//.test(url) || store.listProjects().some((p) => p.repos.some((r) => r.host && url.startsWith(`https://${r.host}/`)));
      if (known || isSignInPage(url) || url === XCODE_STORE) return shell.openExternal(url);
    },
    pollGitHub: (projectId: number) => team.pipeline.poll(projectId),
    overlaps: (projectId: number) => team.overlaps(projectId),
    listMeetings: (projectId: number) => store.listMeetings(projectId),
    getMeeting: (id: number) => ({ meeting: store.getMeeting(id), messages: store.listMeetingMessages(id), busy: team.meetings.busy(id) }),
    startMeeting: (projectId: number, o: { title: string; kind: MeetingKind; participants: string[]; host?: string; maxReplies?: number }) => team.meetings.start(projectId, o),
    meetingSay: (id: number, text: string) => team.meetings.say(id, text),
    meetingWrapUp: (id: number) => team.meetings.wrapUp(id),
    meetingApply: (id: number, choice: { tickets: number[]; plan: boolean; decisions: boolean; help: number[] }) => team.applyMeeting(id, choice),
    characterTimeline: (projectId: number, name: string) => ({
      items: timeline(store, projectId, name),
      running: store.listSessions(projectId).filter((s) => s.character === name && s.role !== 'chat' && s.status === 'running')
        .map((s) => ({ sessionId: s.id, title: s.title, role: s.role })),
    }),
    chiefChat: (create = true) => team.chats.chiefChat({ create }),
    chiefSend: (text: string) => team.chats.chiefSend(text),
    characterChat: (projectId: number, name: string, create = true) => (create ? team.chats.chatFor(projectId, name) : team.chats.chatFor(projectId, name, { create: false })),
    memoryList: (projectId: number, includeReplaced?: boolean) => team.memory.listNotes({ projectId, includeReplaced }),
    memorySearch: (projectId: number, query: string) => team.memory.search(query, { projectId, limit: 20 }),
    playbookGet: (projectId: number, repoId?: number | null) => team.playbook.latest(projectId, repoId),
    playbookHistory: (projectId: number, section: string, repoId?: number | null) => team.playbook.history(projectId, section, repoId),
    playbookUpdate: (projectId: number, section: string, text: string, baseId: number | null, repoId?: number | null) => {
      // Refused when an agent changed the section while you were editing it: you see theirs first.
      const r = team.playbook.update(projectId, section, text, 'you', 'Edited by you', baseId, repoId);
      toWindow('swarm:playbook', projectId);
      return r;
    },
    playbookRestore: (projectId: number, revisionId: number) => {
      const r = team.playbook.restore(projectId, revisionId);
      toWindow('swarm:playbook', projectId);
      return r;
    },
    notifyGet: () => ctx.notify.prefs(),
    notifyBlocked: () => ctx.notify.blocked(),
    openNotificationSettings: () => void shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension'),
    notifySet: (prefs: Record<string, boolean>) => { store.setSetting('notifications', JSON.stringify(prefs)); return prefs; },
    memoryUpdate: (id: number, text: string) => {
      const n = team.memory.editByYou(id, text);
      void team.memory.embedPending().catch(() => undefined);
      return n;
    },
    memoryCharacter: (name: string) => team.memory.listNotes({ scope: 'character', character: name }),
    memoryAdd: (n: { character: string; kind: NoteKind; text: string }) => {
      const text = n.text.trim();
      if (!text || text.length > 300) throw new Error('Keep a note to one fact, under 300 characters.');
      if (n.kind !== 'lesson' && n.kind !== 'convention') throw new Error('A character note is a lesson or a convention.');
      const note = team.memory.addNote({ scope: 'character', kind: n.kind, text, character: n.character, origin: 'you' });
      void team.memory.embedPending().catch(() => undefined);
      return note;
    },
    memoryDelete: (id: number) => team.memory.deleteNote(id),
    eventSession: (eventId: number) => (store.db.prepare('SELECT e.session_id AS sessionId, s.project_id AS projectId FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.id = ?').get(eventId) as { sessionId: number; projectId: number } | undefined) ?? null,
    ticketProof: (ticketId: number) => {
      const t = store.getTicket(ticketId);
      if (!t) return [];
      const dir = path.join(swarmHome(), 'evidence', String(t.projectId), String(t.id));
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).sort().map((d) => ({ folder: d, proofs: listProof(path.join(dir, d)) })).filter((x) => x.proofs.length);
    },
    abandonTicket: async (id: number) => {
      const t = store.getTicket(id)!;
      if (!(await confirm(`Abandon "${t.title}"?`, `Its agent stops, and its worktree and branch ${t.branch ?? ''} are deleted with any work not merged. Tickets that depend on it no longer wait for it.`, 'Abandon'))) return false;
      await team.abandonTicket(id);
      return true;
    },
    takeOver: async (sessionId: number) => {
      const s = store.getSession(sessionId)!;
      // Spec §30: outside the sandbox, OpenCode would run a branch's own plugins and MCP commands. Refuse those.
      if (s.provider === 'opencode' && s.cwd) {
        const p = store.getProject(s.projectId);
        const t = s.ticketId != null ? store.getTicket(s.ticketId) : undefined;
        // A ticket across repos: each of its checkouts, side by side in the session's folder.
        const copies = p && t && t.parts.length > 1 ? reposOf(p, t).map((r) => ({ dir: copyOf(t, s.cwd!, r), base: r.defaultBranch ?? 'main', name: `${r.name}/` }))
          : [{ dir: s.cwd, base: (p && (t ? repoOf(p, t) : p.repos[0]).defaultBranch) ?? 'main', name: '' }];
        const changed = (await Promise.all(copies.map(async (c) => (await opencodeConfigChanges(c.dir, c.base)).map((f) => c.name + f)))).flat();
        if (changed.length) throw new Error(`This branch changes OpenCode's project config (${changed.join(', ')}): taking over would run it on your machine. Review it first.`);
      }
      const { cwd, nativeId } = mgr.takeOver(sessionId);
      // The session's own account (spec §23): its transcript lives in that account's config folder.
      const configDir = s.accountId != null ? accounts.get(s.accountId)?.configDir : null;
      const id = nativeId.replace(/[^\w-]/g, '');
      // Codex sessions resume with Codex (spec §24), each in its account's own folder.
      const codex = s.provider === 'codex';
      const ptyId = spawnPty(cwd, (pid, data) => toWindow('swarm:ptyData', { id: pid, data }), (pid, code) => toWindow('swarm:ptyExit', { id: pid, code }),
        s.provider === 'opencode' ? `'${opencodeBinary()}' --standalone --session '${id}'` : codex ? `'${codexBinary()}' resume '${id}'` : `claude --resume '${id}'`,
        s.provider === 'opencode' ? opencodeHomeEnv(path.join(swarmHome(), 'opencode')) : configDir ? (codex ? { CODEX_HOME: configDir } : { CLAUDE_CONFIG_DIR: configDir }) : undefined);
      return { ptyId, title: `${s.character} · ${s.title}` };
    },
    handBack: (sessionId: number, ptyId: string) => {
      killPty(ptyId);
      mgr.handBack(sessionId);
    },
    ptySpawn: (cwd: string) =>
      spawnPty(cwd, (id, data) => toWindow('swarm:ptyData', { id, data }), (id, code) => toWindow('swarm:ptyExit', { id, code })),
    ptyWrite: writePty,
    ptyResize: resizePty,
    ptyKill: killPty,
  };
}
