import type { PlaybookRevision } from './playbook';
export type SwarmEvent =
  | { kind: 'session_started'; nativeId: string; model: string }
  | { kind: 'user_text'; text: string }
  | { kind: 'assistant_text'; text: string }
  | { kind: 'tool_call'; toolUseId: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; text: string }
  | { kind: 'turn_done'; isError: boolean; costUsd: number; inputTokens: number; outputTokens: number; errorText?: string; stopped?: boolean; /** Stopped by Crewroom (its work was done), not by the user. */ stoppedBy?: 'crewroom'; accountId?: number | null }
  | { kind: 'rate_limit'; status: 'allowed' | 'allowed_warning' | 'rejected'; limitType?: string; utilization?: number; resetsAt?: number }
  | { kind: 'permission'; requestId: string; toolName: string; input: unknown; decision?: 'allow' | 'deny'; /** Answered by a rule of the user's or the project's level, not by the user. */ by?: 'rule' | 'level' }
  | { kind: 'message_in'; from: string; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'error'; text: string };

/** How QA tests a project: the web build only, or also natively on an iPhone simulator or an Android device. */
export type Testing = 'web' | 'ios' | 'android';
/** How much agents ask (Settings › Projects › Safety); the never-zone (secrets, outside the project) holds at every level. */
export type Safety = 'careful' | 'balanced' | 'handsoff';
/** A permission answer, for the Safety page. */
export interface Decision { at: number; character: string; what: string; decision: string }
/** A git repo in a project. Today every project has exactly one. */
export type RepoKind = 'app' | 'service' | 'library' | 'config';
/** A repo to add to a project: its folder, short name and kind. */
export interface RepoDraft { path: string; name: string; kind: RepoKind }
/** A folder that holds git repos: which of them make up the project? */
export interface RepoChoice { dir: string; repos: RepoDraft[] }
export interface Repo {
  id: number; projectId: number; name: string; path: string; kind: RepoKind;
  /** githubRepo: its name on the host its PRs are on (owner/name), GitLab included. Null: no such remote, work merges locally. */
  defaultBranch: string | null; githubRepo: string | null; startCommand: string | null; testing: Testing; position: number;
  /** The GitLab host its code is on (gitlab.com, or a company's own). Null on GitHub. */
  host: string | null;
  /** Ignored files (or folders) a fresh worktree lacks, copied from the user's checkout: paths inside the repo. */
  copyFiles: string[];
  /** One command Crewroom runs in each new worktree (installs, code generation). */
  setupCommand: string | null;
  /** Commands Crewroom runs at hand-in. Empty: the package.json typecheck, build and test scripts. */
  checks: string[];
  /** Merging a PR here deploys (ArgoCD config and the like): the user is warned before merging. */
  mergingDeploys: boolean;
  /** Other repos of the project its app needs running (their ids): started with it, from their default branch. */
  runsWith: number[];
  /** What its app is told, one NAME=value per line. {api.url} and {api.port} stand for where the repo named api runs. */
  appEnv: string[];
}
/** What the user sets on a repo. */
export type RepoSettings = Partial<Pick<Repo, 'name' | 'kind' | 'copyFiles' | 'setupCommand' | 'checks' | 'mergingDeploys' | 'runsWith' | 'appEnv'>>;
/** path: the project's folder (where the lead, chats and meetings run). The code lives in its repos. */
export interface Project { id: number; path: string; name: string; createdAt: number; maxConcurrent: number; safety: Safety; repos: Repo[] }
/** A package a change adds, as Crewroom found it on npm. flags: what to look at (empty: nothing odd). */
export interface PackageCheck { name: string; downloads: number | null; ageDays: number | null; flags: string[]; note?: string }
/** An "Always for this project" answer: a website agents may reach, or a folder they may read. */
export interface PermissionRule { id: number; projectId: number; kind: 'host' | 'read'; value: string; createdAt: number }
/** Something missing for native testing, and how to get it. */
export interface NativeFix { what: string; how: string; command?: string; link?: string }
/** What this Mac has for native testing (Crewroom checks it itself). */
export interface NativeCheck {
  maestro: string | null;
  ios: { ready: boolean; developerDir: string | null; simulator: { name: string; udid: string } | null; missing: NativeFix[] };
  android: { ready: boolean; device: string | null; missing: NativeFix[] };
}

export type TicketStatus =
  | 'planned' | 'approved' | 'in_design' | 'in_progress' | 'changes_needed' | 'in_review' | 'in_design_check' | 'in_qa' | 'ready_to_merge' | 'merged' | 'blocked';

/** A reviewer's or QA's verdict on a ticket's PR. */
export interface Finding { severity: 'blocking' | 'should_fix' | 'nit'; file?: string; line?: number; text: string }
/** Errors the app logged during QA, with the browser steps that led to them (spec §29). */
export interface ConsoleError { errors: string[]; after: string[] }
export interface ProofLink { name: string; kind: 'image' | 'video'; local: string; url: string | null; /** Identical screenshots folded into this one. */ repeats?: number }
export interface ScenarioResult { name: string; ok: boolean; steps?: string; expected?: string; actual?: string }
export interface Verdict {
  by: string; step: 'review' | 'qa' | 'design' | 'checks' | 'comments'; ok: boolean; notes: string; scenarios?: { passed: number; total: number }; at: number;
  summary?: string; findings?: Finding[]; questions?: string[];
  results?: ScenarioResult[]; skipped?: { name: string; reason: string }[]; proof?: ProofLink[];
  /** Spec §28: checks the acceptance criteria need that couldn't be run, each with why. */
  unverified?: string[];
  /** The reviewer's check of each acceptance criterion. */
  criteria?: CriterionCheck[];
  /** Comments that came once everything had passed: where the branch was then. Answered with no new commit, the ticket is ready again. */
  tip?: string;
  /** Errors the app logged in the browser console during QA. */
  consoleErrors?: (string | ConsoleError)[]; // plain strings: verdicts from before the steps were kept
}
/** lead: plans tickets · dev: builds a ticket · ideator: leads an Improve run · helper: explores ideas for the ideator. */
export type Role = 'lead' | 'dev' | 'ideator' | 'helper' | 'reviewer' | 'qa' | 'designer' | 'chat' | 'meeting' | 'chief';

export interface Feature { title: string; problem: string; approach: string; effort: 'S' | 'M' | 'L'; risks: string }

/** The ranked outcome of an Improve run; the user picks features to turn into a plan. */
export interface Proposal {
  id: number;
  projectId: number;
  question: string;
  lead: string;
  features: Feature[];
  picked: number[] | null;
  status: 'open' | 'accepted' | 'dismissed';
  createdAt: number;
}

/** One repo a ticket changes, with its PR there. */
/** One CI check on a PR, as GitHub reports it for the PR's last commit. */
export interface PrCheck { name: string; state: 'pass' | 'fail' | 'pending'; link: string | null }
/**
 * What someone wrote on a PR that nobody answered yet: a comment on a line (id: the first comment of its thread), or
 * a review's own text (id: the review).
 */
export interface PrComment { id: number | string; by: string; text: string; file?: string; line?: number; review?: boolean }
/** Whether the people GitHub asks to approve a PR did: still needed, approved, or one of them asked for changes. */
export type Approval = 'needed' | 'approved' | 'changes';
/**
 * checks: null until GitHub was asked about this PR's last commit. comments: the ones the dev was sent to answer.
 * approval: null where the repo asks for none.
 */
export interface TicketPart { repoId: number; pr: number | null; mergedAt: number | null; checks: PrCheck[] | null; comments: PrComment[] | null; approval: Approval | null }

export interface Ticket {
  id: number;
  projectId: number;
  /** The repo its work happens in (the first one, for a ticket across several). */
  repoId: number | null;
  /** The repos it changes, in merge order. Nearly always one. */
  parts: TicketPart[];
  title: string;
  spec: string;
  acceptance: string[];
  dependsOn: number[];
  assignee: string;
  status: TicketStatus;
  notes: string;
  branch: string | null;
  worktree: string | null;
  port: number | null;
  issue: number | null;
  pr: number | null;
  reviewer: string | null;
  qa: string | null;
  failures: number;
  verdicts: Verdict[];
  /** Goes up each time the dev's work goes to review. */
  round: number;
  /** The round in which the dev last started the app. */
  appRound: number;
  createdAt: number;
  updatedAt: number;
  /** Where a planned ticket came from: the lead's plan, or a chat (spec §25). */
  origin: 'plan' | 'chat' | 'meeting';
  /** Spec §27: changes what users see, so the designer writes a brief before the build and checks it after review. */
  needsDesign: boolean;
  /** Checked on a phone too (simulator or device), when the project tests natively. */
  needsNative: boolean;
  /** Packages the change adds, checked on npm at hand-in. */
  packages: PackageCheck[] | null;
  designer: string | null;
  designBrief: string | null;
  /** Files or folders the lead expects it to change (tickets sharing some don't run at the same time). */
  touches: string[];
  /** How big the dev's change is (lockfiles and generated files left out), measured when it goes to review. */
  size: ChangeSize | null;
  /** What the dev handed in: what changed, how it was tested, why, what you should check, and decisions made. */
  handin: Handin | null;
}

export interface ChangeSize { files: number; added: number; removed: number }
export interface Handin {
  what: string; howTested: string; why?: string; check?: string; decisions?: string[];
  /** Checks the dev says fail without the change too, with why: Crewroom doesn't run them and shows the reason. */
  skipChecks?: { script: string; why: string }[];
  /** What Crewroom's own check at hand-in found, e.g. "typecheck, build and test passed". */
  checks?: string;
  /** The dev's answer to each comment teammates left on the PR, by the number it was given. */
  replies?: { comment: number; reply: string }[];
}
/** A reviewer's check of one acceptance criterion, with what proves it. */
export interface CriterionCheck { criterion: string; met: boolean | 'unverified'; proof: string }

/** A ticket as the lead proposes it; dependsOn names other drafts' keys in the same batch. */
export interface TicketDraft {
  key: string; title: string; spec: string; acceptance: string[]; dependsOn: string[]; assignee: string; needsDesign?: boolean; needsNative?: boolean;
  /** Files or folders it will likely change: tickets that share some don't run at the same time. */
  touches?: string[];
  /** The name of the repo it changes. Needed when the project has several. */
  repo?: string;
}

export type SessionStatus = 'running' | 'waiting' | 'idle' | 'error' | 'stopped';

export interface Session {
  id: number;
  projectId: number;
  character: string;
  /** The tool this session runs on now (spec §24). */
  provider: Provider;
  nativeId: string | null;
  /** The native session id on each tool it has run on (spec §24: moving back resumes the original). */
  nativeIds: Partial<Record<Provider, string>>;
  model: string | null;
  status: SessionStatus;
  title: string;
  role: Role;
  ticketId: number | null;
  cwd: string | null;
  /** The Claude account it runs on (spec §23); null until it first starts. */
  accountId: number | null;
  /** Chats (spec §25): the last event already read for memory notes. */
  learnedEvent: number;
  /** Meeting sessions (spec §26): the meeting they speak in. */
  meetingId: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredEvent { id: number; sessionId: number; ts: number; event: SwarmEvent }

export type Tool = 'claude-code' | 'codex' | 'opencode';
/** The tools agents can run on (spec §24). */
export type Provider = 'claude-code' | 'codex' | 'opencode';

export interface Character {
  name: string;
  tool: Tool;
  model?: string;
  account?: string;
  roles: string[];
  personality: string;
  file: string;
  unsupported: boolean;
  /** The tool to continue on when every account of the main tool is full (spec §24). */
  backup?: Provider;
  /** The model for chats with this character (spec §25); default: Haiku on Claude, the tool's default on Codex. */
  chatModel?: string;
  /** Back to the main tool as soon as it has room, or only for the next ticket. */
  returnToMain?: 'ticket-end' | 'asap';
}

export interface CharacterError { file: string; message: string }

/** A message between agents, or between an agent and the user ('you'). to = a character name, 'all' or 'you'. */
export interface Message { id: number; projectId: number; ticketId: number | null; from: string; to: string; text: string; at: number; readAt: number | null }

export type InboxKind = 'question' | 'alert' | 'plan' | 'proposal' | 'review' | 'permission' | 'memory' | 'playbook' | 'meeting' | 'stuck' | 'resumed';

/** Something that needs the user: a question, an alert, a plan or work to review, a permission request. */
/** One project on Home: what waits on the user (most urgent first), its tickets in flight, who works now, today's cost. */
export interface HomeProject {
  projectId: number; name: string; waiting: InboxItem[]; inProgress: number; inReview: number;
  working: { character: string; role: Role; ticketId: number | null }[]; costToday: number;
}
/** Home: every project at a glance. `agents`: tickets with an agent at work in all projects, and the cap on them. */
export interface HomeSummary { projects: HomeProject[]; waiting: number; agents: { busy: number; max: number } }
export interface InboxItem {
  id: number;
  projectId: number;
  kind: InboxKind;
  sessionIds: number[];
  ticketId: number | null;
  requestId: string | null;
  text: string;
  options: string[] | null;
  answer: string | null;
  createdAt: number;
  resolvedAt: number | null;
  /** A meeting it is about (a meeting that closed itself). */
  meetingId: number | null;
}

export interface GitState { repo: boolean; hasCommit: boolean; branch: string | null; dirty: boolean; fileCount: number }

export interface PermissionRequest { requestId: string; sessionId: number; toolName: string; input: unknown }

type Unsubscribe = () => void;

/** Exposed by the preload script as `window.swarm`. */
export interface SwarmApi {
  listProjects(): Promise<Project[]>;
  /** Picks a folder. A folder that holds git repos comes back as a choice of repos for addProjectWith; else the project is added. */
  pickAndAddProject(): Promise<Project | RepoChoice | null>;
  addProjectWith(dir: string, repos: RepoDraft[]): Promise<Project>;
  /** Picks a folder and adds it to the project as a repo. */
  addRepo(projectId: number): Promise<Project | null>;
  updateRepo(repoId: number, patch: RepoSettings): Promise<Project>;
  removeRepo(repoId: number): Promise<Project | null>;
  /** Asks the user to confirm, then removes the project and its history. Resolves true if removed. */
  removeProject(projectId: number): Promise<boolean>;
  claudeAccount(): Promise<ClaudeAccount>;
  listCharacters(): Promise<{ characters: Character[]; errors: CharacterError[] }>;
  openCharactersFolder(): Promise<void>;
  listSessions(projectId: number): Promise<Session[]>;
  listEvents(sessionId: number): Promise<StoredEvent[]>;
  pendingPermissions(): Promise<PermissionRequest[]>;
  startSession(i: { projectId: number; character: string; prompt: string }): Promise<Session>;
  send(sessionId: number, text: string): Promise<void>;
  stop(sessionId: number): Promise<void>;
  resolvePermission(requestId: string, decision: 'allow' | 'deny'): Promise<void>;
  allowAlways(requestId: string): Promise<void>;
  pauseResumed(itemId: number): Promise<void>;
  resumeOnOpen(): Promise<boolean>;
  setResumeOnOpen(on: boolean): Promise<void>;
  listRules(projectId: number): Promise<PermissionRule[]>;
  removeRule(id: number): Promise<void>;
  setSafety(projectId: number, safety: Safety): Promise<Project>;
  recentDecisions(projectId: number): Promise<Decision[]>;
  onEvent(cb: (e: StoredEvent) => void): Unsubscribe;
  onSession(cb: (s: Session) => void): Unsubscribe;
  onPermission(cb: (r: PermissionRequest) => void): Unsubscribe;
  onPermissionResolved(cb: (requestId: string) => void): Unsubscribe;
  // Team (Stage 2)
  projectGit(projectId: number): Promise<GitState>;
  /** Asks to confirm, then makes the first commit and installs the guard hooks. Null if cancelled. */
  setupProject(projectId: number): Promise<{ project: Project; hookNote?: string } | null>;
  startPlan(i: { projectId: number; lead: string; spec: string }): Promise<Session>;
  listTickets(projectId: number): Promise<Ticket[]>;
  approvePlan(projectId: number): Promise<Ticket[]>;
  discardPlan(projectId: number): Promise<void>;
  editTicket(id: number, patch: Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee' | 'needsDesign' | 'needsNative' | 'repoId'>> & { repoIds?: number[] }): Promise<Ticket>;
  deleteTicket(id: number): Promise<void>;
  setMaxConcurrent(projectId: number, n: number): Promise<Project>;
  /** Asks to confirm, then merges the ticket branch into the project's branch. False if cancelled. */
  merge(ticketId: number): Promise<boolean>;
  /** Opens a GitHub link in the browser (only https://github.com/ links). */
  openExternal(url: string): Promise<void>;
  /** Checks GitHub now for merged or closed PRs. */
  pollGitHub(projectId: number): Promise<void>;
  /** A character's work in a project (spec §25): their tickets, newest first, and their sessions running now. */
  characterTimeline(projectId: number, name: string): Promise<{ items: TimelineItem[]; running: { sessionId: number; title: string; role: Role }[] }>;
  /** Today's chat with a character in this project (created when missing). */
  characterChat(projectId: number, name: string, create?: boolean): Promise<Session | null>;
  /** Today's chat with the chief (spec 2026-12-02); null when no character has the chief role. */
  chiefChat(create?: boolean): Promise<Session | null>;
  /** The user writing to the chief (starts today's chat if needed). */
  chiefSend(text: string): Promise<Session>;
  /** Meetings (spec §26). */
  listMeetings(projectId: number): Promise<Meeting[]>;
  getMeeting(id: number): Promise<{ meeting: Meeting; messages: MeetingMessage[]; busy: boolean }>;
  startMeeting(projectId: number, o: { title: string; kind: MeetingKind; participants: string[]; host?: string; maxReplies?: number }): Promise<Meeting>;
  meetingSay(id: number, text: string): Promise<MeetingMessage>;
  meetingWrapUp(id: number): Promise<Meeting>;
  meetingApply(id: number, choice: { tickets: number[]; plan: boolean; decisions: boolean; help: number[] }): Promise<Meeting>;
  onMeeting(cb: (m: Meeting) => void): Unsubscribe;
  /** The project playbook (how the crew works on a project): each section's latest version (a cleared one too), its history, your edits. */
  /** repoId: the page. Left out = the project's first repo (a one-repo project's whole playbook); null = the project page. */
  playbookGet(projectId: number, repoId?: number | null): Promise<PlaybookRevision[]>;
  playbookHistory(projectId: number, section: string, repoId?: number | null): Promise<PlaybookRevision[]>;
  playbookUpdate(projectId: number, section: string, text: string, baseId: number | null, repoId?: number | null): Promise<PlaybookRevision>;
  playbookRestore(projectId: number, revisionId: number): Promise<PlaybookRevision>;
  onPlaybook(cb: (projectId: number) => void): Unsubscribe;
  onMeetingMessage(cb: (m: MeetingMessage) => void): Unsubscribe;
  onMeetingTyping(cb: (t: { meetingId: number; speaker: string | null }) => void): Unsubscribe;
  /** Open tickets whose branches change the same files (spec §25). */
  overlaps(projectId: number): Promise<{ ticketId: number; with: number; files: string[] }[]>;
  /** The models each tool offers, as the tool names them (no tokens; cached for the app run). */
  listModels(): Promise<Record<Provider, ModelChoice[]>>;
  /** Claude accounts with their latest usage (spec §23). */
  listAccounts(): Promise<(Account & { usage: Usage | null; notice?: string | null })[]>;
  /** OpenCode: a terminal tab to sign the agents' OpenCode in. Claude Code and Codex: the browser sign-in (see signIn). */
  addAccount(provider?: Provider, o?: { sso?: boolean; email?: string; terminal?: boolean }): Promise<{ account: Account; ptyId?: string; title?: string }>;
  /** The tool's own browser sign-in for one of Crewroom's accounts, in its own folder; progress through onSignIn. */
  signIn(accountId: number, o?: { sso?: boolean; email?: string }): Promise<{ account: Account }>;
  /** A code the sign-in page showed, when the tool asks for one. */
  signInCode(accountId: number, code: string): Promise<void>;
  cancelSignIn(accountId: number): Promise<void>;
  onSignIn(cb: (e: { accountId: number; waiting?: boolean; url?: string; done?: boolean; error?: string }) => void): Unsubscribe;
  /** A Claude account billed per use: the key is checked with Anthropic, then kept encrypted. */
  addApiKey(key: string): Promise<Account>;
  /** The login tab is done: closes it and reads the account's email, plan and usage. */
  loginDone(accountId: number, ptyId: string): Promise<void>;
  updateAccount(id: number, patch: { cap?: number; enabled?: boolean; label?: string; dailyUsd?: number | null }): Promise<Account>;
  /** Asks, then stops using an account (not the terminal login). */
  removeAccount(id: number): Promise<void>;
  refreshAccounts(): Promise<void>;
  onAccounts(cb: () => void): Unsubscribe;
  /** Creates or edits a character file from Settings (spec §23); the name can't change. */
  saveCharacter(c: { name: string; tool?: Provider; model?: string; chatModel?: string; roles: string[]; personality: string; account?: number | null; backup?: Provider | null; returnToMain?: 'ticket-end' | 'asap' }, originalName?: string): Promise<Character>;
  /** Asks, then removes a character's file; refused while they work on an open ticket. */
  deleteCharacter(name: string): Promise<void>;
  /** Memory notes for a project: its notes, every character's and the user's (spec §22). */
  memoryList(projectId: number, includeReplaced?: boolean): Promise<MemoryNote[]>;
  /** Hybrid search over notes and this project's history. */
  memorySearch(projectId: number, query: string): Promise<RecallResult>;
  memoryUpdate(id: number, text: string): Promise<MemoryNote>;
  /** Your Mac notification choices, by group (missing = the default). */
  notifyGet(): Promise<Record<string, boolean>>;
  /** True when macOS refused the last notification (they're off for the app in System Settings). */
  notifyBlocked(): Promise<boolean>;
  openNotificationSettings(): Promise<void>;
  notifySet(prefs: Record<string, boolean>): Promise<Record<string, boolean>>;
  /** A character's own notes (they follow them across projects). */
  memoryCharacter(name: string): Promise<MemoryNote[]>;
  /** A note you add for a character. */
  memoryAdd(n: { character: string; kind: NoteKind; text: string }): Promise<MemoryNote>;
  memoryDelete(id: number): Promise<void>;
  /** The session an event belongs to (to open a note's source). */
  eventSession(eventId: number): Promise<{ sessionId: number; projectId: number } | null>;
  /** Proof files of a ticket, per round and role folder (e.g. r1-dev). */
  ticketProof(ticketId: number): Promise<{ folder: string; proofs: ProofLink[] }[]>;
  /** Try a blocked ticket again (wakes its dev with the note, or puts it back in the queue). */
  retryTicket(ticketId: number, note?: string): Promise<Ticket>;
  /** Asks to confirm, then removes the ticket's worktree, branch and session and frees its dependents. */
  abandonTicket(ticketId: number): Promise<boolean>;
  onTicket(cb: (t: Ticket) => void): Unsubscribe;
  onTicketDeleted(cb: (id: number) => void): Unsubscribe;
  onProject(cb: (p: Project) => void): Unsubscribe;
  // Team talk (Stage 2b)
  inbox(projectId: number): Promise<InboxItem[]>;
  /** Home: every project at a glance, with what waits on the user in each. */
  home(): Promise<HomeSummary>;
  /** "Agents at once, all projects" (1 to 24); returns what was kept. */
  setMaxAgents(n: number): Promise<number>;
  /** Command 0 was pressed (the app menu would otherwise take it for the zoom). */
  onGoHome(cb: () => void): Unsubscribe;
  answer(itemId: number, answer: string): Promise<void>;
  dismiss(itemId: number): Promise<void>;
  resume(itemId: number): Promise<void>;
  ticketCosts(projectId: number): Promise<Record<number, TicketSpend>>;
  setTesting(projectId: number, testing: Testing): Promise<Project>;
  nativeCheck(projectId: number): Promise<NativeCheck & { mobile: boolean }>;
  listMessages(projectId: number): Promise<Message[]>;
  /** The user messages an agent from the team chat. */
  userMessage(i: { projectId: number; to: string; text: string; mode: 'nudge' | 'redirect'; target?: { sessionId: number } }): Promise<Message>;
  /** Interrupt the session now, then send this message. */
  redirect(sessionId: number, text: string): Promise<void>;
  onInbox(cb: (i: InboxItem) => void): Unsubscribe;
  onMessage(cb: (m: Message) => void): Unsubscribe;
  /** A notification was clicked: show this project, ticket or session. */
  startImprove(i: { projectId: number; lead: string; helpers: string[]; question: string }): Promise<Session>;
  listProposals(projectId: number): Promise<Proposal[]>;
  acceptProposal(proposalId: number, picked: number[], note?: string): Promise<Session>;
  dismissProposal(proposalId: number): Promise<void>;
  onProposal(cb: (p: Proposal) => void): Unsubscribe;
  onOpen(cb: (target: { projectId: number; ticketId: number | null; sessionId: number | null }) => void): Unsubscribe;
  /** Stops the agent and opens its Claude session in a terminal; returns that terminal. */
  takeOver(sessionId: number): Promise<{ ptyId: string; title: string }>;
  /** Closes the take-over terminal and lets the agent continue. */
  handBack(sessionId: number, ptyId: string): Promise<void>;
  pty: {
    spawn(cwd: string): Promise<string>;
    write(id: string, data: string): Promise<void>;
    resize(id: string, cols: number, rows: number): Promise<void>;
    kill(id: string): Promise<void>;
    onData(cb: (id: string, data: string) => void): Unsubscribe;
    onExit(cb: (id: string, code: number) => void): Unsubscribe;
  };
}

export type ClaudeAccount = { email?: string; subscriptionType?: string } | { error: string };

export type NoteScope = 'project' | 'character' | 'user';
export type NoteKind = 'work' | 'fix' | 'decision' | 'convention' | 'preference' | 'lesson';

/** How a note was made: written by Crewroom after the work, saved by an agent, decided in a meeting, or added by you. */
export type NoteOrigin = 'auto' | 'agent' | 'meeting' | 'you';
/** A memory note (spec §22): one fact, where it came from, and whether a newer note replaced it. */
export interface MemoryNote {
  id: number; projectId: number | null; character: string | null; scope: NoteScope; kind: NoteKind; text: string;
  sources: number[]; ticketId: number | null; supersededBy: number | null; createdAt: number; updatedAt: number;
  origin: NoteOrigin; /** The character who saved it (origin 'agent'). */ author: string | null; /** When you last edited it. */ editedAt: number | null;
  /** Where it reached agents (in their instructions or through recall); filled by listNotes. */
  uses?: { sessions: number; tickets: number[]; lastAt: number | null };
}
export interface NoteInput {
  scope: NoteScope; kind: NoteKind; text: string; projectId?: number | null; character?: string | null; sources?: number[]; ticketId?: number | null;
  origin?: NoteOrigin; author?: string | null;
}
/** A piece of a session's history: events firstEvent..lastEvent. */
export interface HistoryHit { chunkId: number; sessionId: number; character: string; firstEvent: number; lastEvent: number; text: string }
export interface RecallResult { notes: MemoryNote[]; history: HistoryHit[] }
/** A summary (spec 2026-12-02): of a merged ticket (ref = ticket id), a chat (ref = session id) or a month (ref = YYYY-MM). */
export type SummaryKind = 'ticket' | 'chat' | 'month';
export interface Summary { id: number; projectId: number; kind: SummaryKind; ref: string; periodStart: number; periodEnd: number; text: string }
/** A search hit for the chief: anything, in any project, with where and when it is from. */
export interface ChiefHit {
  kind: 'note' | 'summary' | 'history'; id: number; projectId: number | null; projectName: string | null; at: number;
  sessionId: number | null; ticketId: number | null; character: string | null; firstEvent?: number; text: string;
}

/** A Claude Code login Crewroom can run agents on (spec §23). configDir null = the terminal login (~/.claude). */
export interface Account {
  id: number; provider: Provider; label: string; configDir: string | null; cap: number; enabled: boolean; email: string | null; plan: string | null; createdAt: number;
  /** A terminal login Crewroom no longer uses (replaced by an account of its own); kept to find old conversations. */
  retired?: boolean;
  /** Billed per use with an API key instead of a subscription login (no usage limits to poll). */
  apiKey?: boolean;
  /** For an API-key account: at most this many $ a day (null = no limit). */
  dailyUsd?: number | null;
  /** For an API-key account: $ spent today, at the time it was read. */
  spentToday?: number;
}
/** What one person spent on a ticket: $ at API prices (tokensOnly: the tool reports tokens, not $). */
export interface PersonSpend { character: string; role: string; usd: number; inputTokens: number; outputTokens: number; tokensOnly: boolean }
/** A ticket's spend. billed: some of it ran on a pay-per-use account; otherwise a subscription covered it. */
export interface TicketSpend { usd: number; inputTokens: number; outputTokens: number; billed: boolean; tokensOnly: boolean; by: PersonSpend[] }
/** Percent used of the 5-hour and weekly windows (0-100, null = unknown), and the earliest reset (ms). */
export interface Usage { fiveHour: number | null; weekly: number | null; resetsAt: number | null; at: number }

/** One ticket in a character's work, as the character page and their chat show it (spec §25). */
export interface TimelineItem {
  ticketId: number; title: string; role: 'dev' | 'reviewer' | 'qa' | 'designer'; status: Ticket['status'];
  pr: number | null; result: string | null; updatedAt: number;
}

/** A model a tool offers, as the tool names it (Settings → Characters). value '' = the tool's default. */
export interface ModelChoice { value: string; name: string; description: string; more: boolean }

/** Spec §26: a meeting the user holds with some characters. */
export type MeetingKind = 'progress' | 'discuss' | 'audit' | 'free';
export interface MeetingAction { kind: 'ticket' | 'help'; title: string; detail: string; assignee?: string; helper?: string; ticket?: number }
export interface MeetingOutcome { summary: string; decisions: string[]; openQuestions: string[]; actions: MeetingAction[] }
export interface Meeting {
  id: number; projectId: number; title: string; kind: MeetingKind; host: string; participants: string[]; maxReplies: number;
  status: 'open' | 'wrapping' | 'ended'; outcome: MeetingOutcome | null; applied: string[]; createdAt: number; endedAt: number | null;
}
export interface MeetingMessage { id: number; meetingId: number; speaker: string; text: string; at: number }
