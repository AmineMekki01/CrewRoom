import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ConsoleError, Repo, StoredEvent, Ticket } from '../../shared/types';
import { rawUrl } from '../../shared/repos';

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

export type { ConsoleError } from '../../shared/types';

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

const run = (bin: string, args: string[]) => promisify(execFile)(bin, args, { timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });

/** The old way, used when states don't fit: keep every change, fast-forward still stretches about 9 times. */
const fastForward = (bin: string, input: string, out: string) => run(bin, ['-v', 'error', '-y', '-i', input, '-vf', 'mpdecimate=max=8,setpts=N/FRAME_RATE/TB',
  '-an', '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', out]);

/** a+b+c… as a balanced tree: ffmpeg can't parse a flat sum of about 100 terms or more. */
const sum = (a: string[]): string => (a.length === 1 ? a[0] : `(${sum(a.slice(0, a.length >> 1))}+${sum(a.slice(a.length >> 1))})`);

/**
 * One proof video, made readable: an agent acts instantly (a new screen for a frame or two) and then thinks for a long
 * time (a still screen, maybe with a blinking cursor). The short video is built from states: changes are found on a
 * small copy (a caret blink is too small to count, a ticked checkbox isn't), motion keeps its real pace, and every
 * other state shows its settled screen for 1 to 2 seconds. When that wouldn't be shorter, or there are too many
 * changes, it falls back to fast-forwarding.
 */
async function shortenVideo(bin: string, input: string, out: string): Promise<void> {
  const probe = await run(bin, ['-hide_banner', '-i', input, '-vf', 'scale=160:-2,mpdecimate=hi=64*6:lo=64*3:frac=0.05,showinfo', '-an', '-f', 'null', '-']);
  const times = [...probe.stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
  const end = Number(/Duration: (\d+):(\d+):([\d.]+)/.exec(probe.stderr)?.slice(1).reduce((t, x, i) => t + Number(x) * [3600, 60, 1][i], 0) ?? 0);
  if (!times.length || times.length > 1500) return void (await fastForward(bin, input, out));
  const gap = (i: number) => (i + 1 < times.length ? times[i + 1] : end > times[i] ? end : times[i] + 2) - times[i];
  // Motion: one of a run of changes less than a second apart (an animation, scrolling, a ticking timer): real pace.
  const steady = (i: number) => i >= 0 && i < times.length && gap(i) < 1;
  const motion = times.map((_, i) => steady(i) && (steady(i - 1) || steady(i + 1)));
  const hold = times.map((_, i) => (motion[i] ? gap(i) : Math.min(Math.max(gap(i), 1), 2)));
  if (hold.reduce((a, b) => a + b, 0) >= end * 0.9) return void (await fastForward(bin, input, out));
  // A state shows its settled screen (the last frame before the next change), so small changes within it still show.
  const pick = times.map((t, i) => (motion[i] ? t : Math.max(t, t + gap(i) - 0.04)));
  const tmp = fs.mkdtempSync(path.join(path.dirname(out), '.frames-'));
  try {
    await run(bin, ['-v', 'error', '-i', input, '-vf', `select='${sum(pick.map((t) => `lt(abs(t-${t.toFixed(3)}),0.019)`))}'`, '-fps_mode', 'vfr',
      '-pix_fmt', 'rgb24', path.join(tmp, 'f%05d.png')]);
    const frames = fs.readdirSync(tmp).filter((f) => f.endsWith('.png')).sort();
    if (frames.length !== pick.length) return void (await fastForward(bin, input, out)); // timestamps didn't line up
    // Each state's frame repeated for its hold time, at 25 frames a second (hard links: no copies).
    let n = 0;
    frames.forEach((f, i) => {
      for (let k = Math.max(1, Math.round(hold[i] * 25)); k > 0; k--) fs.linkSync(path.join(tmp, f), path.join(tmp, `s${String(++n).padStart(6, '0')}.png`));
    });
    await run(bin, ['-v', 'error', '-y', '-framerate', '25', '-i', path.join(tmp, 's%06d.png'), '-vf', 'format=yuv420p',
      '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', out]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Videos of agents driving the app are mostly still (the agent thinking) with changes in bursts: each becomes a short,
 * readable video-x-short.webm (see shortenVideo); the original moves to full/. Without a full ffmpeg, videos stay as they are.
 */
export async function shortenVideos(dir: string): Promise<void> {
  if (!fs.existsSync(dir)) return;
  // Not one written in the last seconds: Playwright may still be recording it (the agent hasn't stopped the video).
  for (const f of fs.readdirSync(dir)) if (f.startsWith('.frames-')) fs.rmSync(path.join(dir, f), { recursive: true, force: true }); // left by a crash
  const videos = fs.readdirSync(dir).filter((f) => f.endsWith('.webm') && !f.endsWith('-short.webm')
    && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 5000);
  const bin = videos.length ? await findFfmpeg() : null;
  if (!bin) return;
  for (const v of videos) {
    const out = path.join(dir, v.replace(/\.webm$/, '-short.webm'));
    try {
      await shortenVideo(bin, path.join(dir, v), out);
      if (!(fs.statSync(out).size > 1000)) throw new Error('the shortened video came out empty');
      // The original is kept, out of the proof list (top-level files only), in case it's ever needed again.
      fs.mkdirSync(path.join(dir, 'full'), { recursive: true });
      fs.renameSync(path.join(dir, v), path.join(dir, 'full', v));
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
 * of its own, and returns them with their URLs on GitHub or GitLab. Best effort: on any failure the proof comes back local-only.
 * The caller holds the project's git lock.
 */
export async function publishProof(o: {
  home: string; projectId: number; projectPath: string; repo: Pick<Repo, 'githubRepo' | 'host'>; ticketId: number; round: number; role: ProofRole; proofs: Proof[];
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
    return o.proofs.map((p) => ({ ...p, url: rawUrl(o.repo, EVIDENCE_BRANCH, `${rel}/${p.name}`) }));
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
  // The folder of a ticket across repos is not a git repo: there, every file at its top is one the agent saved.
  const status = await git(workdir, ['status', '--porcelain', '--untracked-files=normal']).catch(() => null);
  const untracked = status == null ? fs.readdirSync(workdir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name)
    : status.split('\n').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).replace(/^"|"$/g, ''));
  const names = untracked.filter((f) => !f.includes('/') && (IMAGE.test(f) || VIDEO.test(f)));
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
