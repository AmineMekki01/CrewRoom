import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StoredEvent, Ticket } from '../shared/types';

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

/** The errors in one of Playwright's saved console logs. */
function errorsIn(file: string): string[] {
  const found = fs.readFileSync(file, 'utf8').split('\n')
    .map((l) => l.replace(/^\[\s*\d+ms\]\s*/, ''))
    .filter((l) => l.startsWith('[ERROR]') || /^(Uncaught |Unhandled |\w*Error\b:)/.test(l))
    // A failed request (a missing favicon, an expected 401) is the browser's note, not an error in the app.
    .filter((l) => !l.startsWith('[ERROR] Failed to load resource'))
    .map((l) => l.slice(0, 200));
  return [...new Set(found)];
}

const consoleLogs = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^console-.*\.log$/.test(f)).sort() : []);

/** Errors the app logged in the browser console during a session (Playwright's saved console logs), deduplicated. */
export function consoleErrors(dir: string, max = 5): string[] {
  return [...new Set(consoleLogs(dir).flatMap((f) => errorsIn(path.join(dir, f))))].slice(0, max);
}

export interface ConsoleError { errors: string[]; after: string[] }

const BROWSER_ACTION = /^mcp__playwright__browser_(navigate|navigate_back|click|type|fill_form|press_key|select_option|handle_dialog|evaluate|hover|drag|file_upload|run_code)$/;
const cut = (s: string, n: number) => { const one = s.replace(/\s*\n\s*/g, ' ').trim(); return one.length > n ? `${one.slice(0, n)}…` : one; };

/** One browser action in plain words. */
function stepText(name: string, i: Record<string, unknown>): string {
  const el = String(i.element ?? i.ref ?? i.target ?? 'an element');
  switch (name.replace('mcp__playwright__browser_', '')) {
    case 'navigate': return `opened ${i.url}`;
    case 'navigate_back': return 'went back';
    case 'click': return `clicked ${el}`;
    case 'type': return `typed "${cut(String(i.text ?? ''), 60)}" into ${el}${i.submit ? ' and submitted' : ''}`;
    case 'press_key': return `pressed ${i.key}`;
    case 'select_option': return `chose ${JSON.stringify(i.values)} in ${el}`;
    case 'handle_dialog': return `${i.accept ? 'accepted' : 'dismissed'} a dialog`;
    case 'evaluate': return `ran in the page: ${cut(String(i.function ?? ''), 160)}`;
    case 'hover': return `hovered ${el}`;
    case 'fill_form': return 'filled a form';
    default: return name.replace('mcp__playwright__browser_', '');
  }
}

/**
 * Spec §29: each group of console errors with the browser steps that led to it. Playwright names, in each action's
 * result, the console log that action produced: the steps are that action and the two before it.
 */
export function consoleErrorsWithSteps(dir: string, events: StoredEvent[], max = 5): ConsoleError[] {
  const out: ConsoleError[] = [];
  const seen = new Set<string>();
  for (const f of consoleLogs(dir)) {
    const errors = errorsIn(path.join(dir, f));
    const key = errors.join('\n');
    if (!errors.length || seen.has(key)) continue;
    seen.add(key);
    const result = events.find((e) => e.event.kind === 'tool_result' && e.event.text.includes(f));
    const at = result && result.event.kind === 'tool_result'
      ? events.findIndex((e) => e.event.kind === 'tool_call' && e.event.toolUseId === (result.event as { toolUseId: string }).toolUseId) : -1;
    const after = at < 0 ? [] : events.slice(0, at + 1)
      .filter((e) => e.event.kind === 'tool_call' && BROWSER_ACTION.test(e.event.name))
      .slice(-3).map((e) => (e.event.kind === 'tool_call' ? stepText(e.event.name, e.event.input as Record<string, unknown>) : ''));
    out.push({ errors, after });
    if (out.length >= max) break;
  }
  return out;
}

/** Console errors as markdown lines, each with the steps that led to it. */
export function consoleErrorLines(errs: ConsoleError[], who: string): string {
  return errs.map((e) => `- ${e.errors.join('\n  ')}${e.after.length ? `\n  Right after ${who}: ${e.after.map((s, i) => `${i + 1}) ${s}`).join(' ')}` : ''}`).join('\n');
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
