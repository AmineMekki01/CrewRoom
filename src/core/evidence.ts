import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ConsoleError, StoredEvent, Ticket } from '../shared/types';

export type ProofRole = 'dev' | 'review' | 'qa';
export interface Proof { name: string; kind: 'image' | 'video'; local: string; url: string | null; repeats?: number }

export const EVIDENCE_BRANCH = 'crewroom-evidence';
const IMAGE = /\.(png|jpe?g)$/i;
const VIDEO = /\.(webm|mp4)$/i;

/** Where a session's browser saves its screenshots and videos for this ticket and round. */
export function evidenceDir(home: string, t: Pick<Ticket, 'id' | 'projectId' | 'round'>, role: ProofRole, round = t.round): string {
  return path.join(home, 'evidence', String(t.projectId), String(t.id), `r${round}-${role}`);
}

/** The images and videos in a proof folder, sorted by name (anything else, like traces, is ignored). */
export function listProof(dir: string): Proof[] {
  if (!fs.existsSync(dir)) return [];
  const all = fs.readdirSync(dir)
    .filter((f) => IMAGE.test(f) || VIDEO.test(f))
    .sort()
    .map((name) => ({ name, kind: IMAGE.test(name) ? 'image' as const : 'video' as const, local: path.join(dir, name), url: null }));
  // Identical screenshots (several checks ending on the same screen) are shown once, with how many there were.
  const seen = new Map<string, Proof>();
  const out: Proof[] = [];
  for (const p of all) {
    if (p.kind !== 'image') { out.push(p); continue; }
    const hash = crypto.createHash('md5').update(fs.readFileSync(p.local)).digest('hex');
    const first = seen.get(hash);
    if (first) { first.repeats = (first.repeats ?? 1) + 1; continue; }
    seen.set(hash, p);
    out.push(p);
  }
  return out;
}

/** The errors in one of Playwright's saved console logs, with their line numbers (1-based). */
function errorsIn(file: string): { line: number; text: string }[] {
  return fs.readFileSync(file, 'utf8').split('\n')
    .map((l, i) => ({ line: i + 1, text: l.replace(/^\[\s*\d+ms\]\s*/, '') }))
    .filter((e) => e.text.startsWith('[ERROR]') || /^(Uncaught |Unhandled |\w*Error\b:)/.test(e.text))
    // A failed request (a missing favicon, an expected 401) is the browser's note, not an error in the app.
    .filter((e) => !e.text.startsWith('[ERROR] Failed to load resource'))
    .map((e) => ({ ...e, text: e.text.slice(0, 200) }));
}

const consoleLogs = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^console-.*\.log$/.test(f)).sort() : []);

/** Errors the app logged in the browser console during a session (Playwright's saved console logs), deduplicated. */
export function consoleErrors(dir: string, max = 5): string[] {
  return [...new Set(consoleLogs(dir).flatMap((f) => errorsIn(path.join(dir, f)).map((e) => e.text)))].slice(0, max);
}

export type { ConsoleError } from '../shared/types';

const BROWSER_ACTION = /^mcp__playwright__browser_(navigate|navigate_back|navigate_forward|reload|click|type|press_sequentially|fill_form|press_key|select_option|check|uncheck|handle_dialog|evaluate|hover|drag|drop|file_upload)$/;
const cut = (s: string, n: number) => { const one = s.replace(/\s*\n\s*/g, ' ').trim(); return one.length > n ? `${one.slice(0, n)}…` : one; };
const SECRET = /pass|secret|token|key|otp|card|cvv|pin\b/i;
const MAX_PER_GROUP = 5;

/** One browser action in plain words. What's typed into secret-looking fields and URL queries is left out. */
function stepText(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const el = String(i.element ?? 'an element');
  const str = (v: unknown) => String(v ?? '');
  switch (name.replace('mcp__playwright__browser_', '')) {
    case 'navigate': return `opened ${str(i.url).split(/[?#]/)[0]}`;
    case 'navigate_back': return 'went back';
    case 'navigate_forward': return 'went forward';
    case 'reload': return 'reloaded the page';
    case 'click': return `clicked ${el}`;
    case 'type': case 'press_sequentially':
      return SECRET.test(el) ? `typed (hidden) into ${el}` : `typed "${cut(str(i.text), 60)}" into ${el}${i.submit ? ' and submitted' : ''}`;
    case 'press_key': return `pressed ${str(i.key)}`;
    case 'select_option': return `chose ${JSON.stringify(i.values ?? '')} in ${el}`;
    case 'check': return `checked ${el}`;
    case 'uncheck': return `unchecked ${el}`;
    case 'handle_dialog': return `${i.accept ? 'accepted' : 'dismissed'} a dialog`;
    case 'evaluate': return `ran in the page: ${cut(str(i.function), 160)}`;
    case 'hover': return `hovered ${el}`;
    case 'fill_form': return 'filled a form';
    case 'drag': case 'drop': return 'dragged an element';
    case 'file_upload': return 'uploaded a file';
    default: return name.replace('mcp__playwright__browser_', '');
  }
}

/**
 * Spec §29: each group of console errors with the browser steps that led to it. Playwright keeps one console log per
 * page and names, in each action's result, the lines that action added ("console-X.log#L2-L5"): an error belongs to
 * the action whose range holds its line. The steps are that action and the two browser actions before it.
 */
export function consoleErrorsWithSteps(dir: string, events: StoredEvent[], max = 5): ConsoleError[] {
  const ranges: { file: string; from: number; to: number; toolUseId: string }[] = [];
  for (const e of events) {
    if (e.event.kind !== 'tool_result' || !e.event.text.includes('New console entries:')) continue;
    for (const m of e.event.text.matchAll(/(console-[^\s/)#]+\.log)#L(\d+)(?:-L(\d+))?/g)) {
      ranges.push({ file: m[1], from: Number(m[2]), to: Number(m[3] ?? m[2]), toolUseId: e.event.toolUseId });
    }
  }
  const stepsFor = (toolUseId: string | undefined) => {
    const at = toolUseId ? events.findIndex((e) => e.event.kind === 'tool_call' && e.event.toolUseId === toolUseId) : -1;
    return at < 0 ? [] : events.slice(0, at + 1)
      .filter((e) => e.event.kind === 'tool_call' && BROWSER_ACTION.test(e.event.name))
      .slice(-3).map((e) => (e.event.kind === 'tool_call' ? stepText(e.event.name, e.event.input) : ''));
  };
  const out: ConsoleError[] = [];
  const seen = new Set<string>();
  for (const f of consoleLogs(dir)) {
    // Errors grouped by the action that produced them; any no action claims form one group without steps.
    const groups = new Map<string | undefined, string[]>();
    for (const err of errorsIn(path.join(dir, f))) {
      const owner = ranges.find((r) => r.file === f && err.line >= r.from && err.line <= r.to)?.toolUseId;
      const list = groups.get(owner) ?? [];
      if (!list.includes(err.text)) list.push(err.text);
      groups.set(owner, list);
    }
    for (const [owner, all] of groups) {
      const key = all.join('\n');
      if (seen.has(key)) continue;
      seen.add(key);
      const errors = all.length > MAX_PER_GROUP ? [...all.slice(0, MAX_PER_GROUP), `(+${all.length - MAX_PER_GROUP} more)`] : all;
      out.push({ errors, after: stepsFor(owner) });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Inline code that shows any text as written on GitHub (tags, @names, markdown): a fence longer than any backtick run inside. */
const code = (s: string) => {
  const fence = '`'.repeat(Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  return fence.length > 1 || s.startsWith('`') || s.endsWith('`') ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
};

/** Console errors as lines, each with the steps that led to it; as inline code for a PR comment, plain otherwise. */
export function consoleErrorLines(errs: ConsoleError[], who: string, o: { markdown?: boolean } = {}): string {
  const show = o.markdown ? code : (x: string) => x;
  return errs.map((e) => `- ${e.errors.map(show).join('\n  ')}${e.after.length ? `\n  Right after ${who}: ${e.after.map((x, i) => `${i + 1}) ${show(x)}`).join(' ')}` : ''}`).join('\n');
}

let ffmpeg: Promise<string | null> | undefined;
/** A full ffmpeg (with the mpdecimate filter) on this machine, or null. Playwright's bundled one can't trim. */
export function findFfmpeg(): Promise<string | null> {
  ffmpeg ??= (async () => {
    for (const bin of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']) {
      const filters = await promisify(execFile)(bin, ['-hide_banner', '-filters'], { timeout: 10_000 }).then((r) => r.stdout, () => '');
      if (filters.includes('mpdecimate')) return bin;
    }
    return null;
  })();
  return ffmpeg;
}

/**
 * Videos of agents driving the app are mostly still (the agent thinking) with changes in bursts. Keeps every change and
 * fast-forwards the still stretches: video-x.webm becomes video-x-short.webm. Without a full ffmpeg, videos stay as they are.
 */
export async function shortenVideos(dir: string): Promise<void> {
  if (!fs.existsSync(dir)) return;
  // Not one written in the last seconds: Playwright may still be recording it (the agent hasn't stopped the video).
  const videos = fs.readdirSync(dir).filter((f) => f.endsWith('.webm') && !f.endsWith('-short.webm')
    && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 5000);
  const bin = videos.length ? await findFfmpeg() : null;
  if (!bin) return;
  for (const v of videos) {
    const out = path.join(dir, v.replace(/\.webm$/, '-short.webm'));
    try {
      await promisify(execFile)(bin, ['-v', 'error', '-y', '-i', path.join(dir, v), '-vf', 'mpdecimate=max=8,setpts=N/FRAME_RATE/TB', '-an',
        '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', out], { timeout: 180_000 });
      if (!(fs.statSync(out).size > 1000)) throw new Error('the shortened video came out empty');
      fs.rmSync(path.join(dir, v));
    } catch (e) {
      fs.rmSync(out, { force: true }); // keep the original
      console.error('shortening a proof video failed:', (e as Error).message);
    }
  }
}

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (await exec('git', args, { cwd, env: { ...process.env, CREWROOM_APP: '1', GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000, killSignal: 'SIGKILL' })).stdout.trim();

/**
 * Pushes proof files to the project's `crewroom-evidence` branch (an orphan branch with only proof) through a worktree
 * of its own, and returns them with GitHub URLs. Best effort: on any failure the proof comes back local-only.
 * The caller holds the project's git lock.
 */
export async function publishProof(o: {
  home: string; projectId: number; projectPath: string; repo: string; ticketId: number; round: number; role: ProofRole; proofs: Proof[];
}): Promise<Proof[]> {
  if (!o.proofs.length) return [];
  const rel = `t${o.ticketId}/r${o.round}-${o.role}`;
  try {
    const wt = path.join(o.home, 'evidence-wt', String(o.projectId));
    await openEvidenceWorktree(o.projectPath, wt);
    fs.mkdirSync(path.join(wt, rel), { recursive: true });
    for (const p of o.proofs) fs.copyFileSync(p.local, path.join(wt, rel, p.name));
    await git(wt, ['add', '-A', rel]);
    if (await git(wt, ['status', '--porcelain'])) {
      const who = (await git(wt, ['config', 'user.email']).catch(() => '')) ? [] : ['-c', 'user.name=Crewroom', '-c', 'user.email=crewroom@localhost'];
      await git(wt, [...who, 'commit', '-q', '-m', `Proof for #${o.ticketId} round ${o.round} (${o.role})`]);
    }
    await git(wt, ['push', '-q', '-u', 'origin', EVIDENCE_BRANCH]);
    return o.proofs.map((p) => ({ ...p, url: `https://github.com/${o.repo}/blob/${EVIDENCE_BRANCH}/${rel}/${p.name}?raw=true` }));
  } catch (e) {
    console.error('publishing proof failed:', (e as Error).message);
    return o.proofs.map((p) => ({ ...p, url: null }));
  }
}

/** The evidence worktree: reused if there, else on the local branch, the one on GitHub, or a new orphan branch. */
async function openEvidenceWorktree(repo: string, wt: string): Promise<void> {
  if (fs.existsSync(path.join(wt, '.git'))) return;
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  await git(repo, ['worktree', 'prune']);
  const has = (ref: string) => git(repo, ['rev-parse', '--verify', '-q', ref]).then(() => true, () => false);
  if (!(await has(`refs/heads/${EVIDENCE_BRANCH}`))) {
    await git(repo, ['fetch', '-q', 'origin', `${EVIDENCE_BRANCH}:${EVIDENCE_BRANCH}`]).catch(() => undefined);
  }
  if (await has(`refs/heads/${EVIDENCE_BRANCH}`)) await git(repo, ['worktree', 'add', '-q', wt, EVIDENCE_BRANCH]);
  else await git(repo, ['worktree', 'add', '-q', '--orphan', '-b', EVIDENCE_BRANCH, wt]);
}

/**
 * Screenshots or videos an agent saved with a file name land in its working folder, not its proof folder (Playwright
 * puts only auto-named files in --output-dir). Moves untracked top-level image/video files there.
 */
export async function sweepProof(workdir: string, proofDir: string): Promise<void> {
  const status = await git(workdir, ['status', '--porcelain', '--untracked-files=normal']).catch(() => '');
  const names = status.split('\n').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).replace(/^"|"$/g, ''))
    .filter((f) => !f.includes('/') && (IMAGE.test(f) || VIDEO.test(f)));
  if (!names.length) return;
  fs.mkdirSync(proofDir, { recursive: true });
  for (const f of names) fs.renameSync(path.join(workdir, f), path.join(proofDir, f));
}

/** Proof for a PR comment: images inline, videos as links, local-only ones named. */
export function proofMarkdown(proofs: Proof[]): string {
  return proofs
    .map((p) => (p.url ? (p.kind === 'image' ? `![${p.name}](${p.url})` : `[▶ ${p.name}](${p.url})`) : `\`${p.name}\` (in Crewroom)`)
      + (p.repeats && p.repeats > 1 ? ` (same screen for ${p.repeats} checks)` : ''))
    .join('\n');
}
