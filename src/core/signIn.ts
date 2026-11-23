import { spawn } from 'node:child_process';

/** Where a sign-in page may be: Anthropic's, OpenAI's and OpenCode's own sites only (anything else in the output is ignored). */
const SIGN_IN_SITES = /^https:\/\/([\w-]+\.)*(claude\.ai|claude\.com|anthropic\.com|openai\.com|chatgpt\.com|opencode\.ai)(\/|$)/;

/** Whether an address is one of those sign-in sites (the app opens only these, and GitHub, in the browser). */
export const isSignInPage = (url: string) => SIGN_IN_SITES.test(url);

export interface SignInRun {
  /** Resolves once the tool says it's signed in; rejects with its last words otherwise. */
  done: Promise<void>;
  /** A code the sign-in page showed, for tools that ask for it. */
  submitCode(code: string): void;
  cancel(): void;
}

/**
 * A tool's own browser sign-in (`claude auth login`, `codex login`) run in the background: the tool opens the
 * browser; the sign-in page's address is passed on in case it didn't; a code the page shows can be pasted.
 */
export function runSignIn(o: { command: string; args: string[]; env: Record<string, string>; onUrl: (url: string) => void; timeoutMs?: number }): SignInRun {
  const proc = spawn(o.command, o.args, { env: { ...process.env, ...o.env, BROWSER: process.env.BROWSER ?? '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: string[] = [];
  const seen = new Set<string>();
  let cancelled = false;
  // Output is read in whole lines: an address cut between two pieces of output is only seen once complete.
  const partial = { out: '', err: '' };
  const chunk = (k: 'out' | 'err') => (d: string) => {
    const all = partial[k] + d;
    const cut = all.lastIndexOf('\n');
    partial[k] = all.slice(cut + 1);
    if (cut >= 0) read(all.slice(0, cut));
  };
  const read = (d: string) => {
    // Terminal styling (colors, cursor moves) and OpenCode's frame characters are dropped: only the words are kept.
    for (const raw of d.split('\n')) {
      const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/^[\s│┌└■●◇◒◐◓◑]+/, '').trim();
      if (line) lines.push(line);
      for (const url of line.match(/https:\/\/\S+/g) ?? []) {
        const u = url.replace(/[)\].,'"]+$/, '');
        if (SIGN_IN_SITES.test(u) && !seen.has(u)) { seen.add(u); o.onUrl(u); }
      }
    }
    lines.splice(0, Math.max(0, lines.length - 20));
  };
  proc.stdout.setEncoding('utf8').on('data', chunk('out'));
  proc.stderr.setEncoding('utf8').on('data', chunk('err'));
  proc.stdin.on('error', () => undefined);
  const timer = setTimeout(() => { cancelled = true; proc.kill('SIGKILL'); }, o.timeoutMs ?? 10 * 60_000);
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      read(`${partial.out}\n${partial.err}`);
      if (code === 0 && !cancelled) resolve();
      else reject(new Error(cancelled ? 'Sign-in cancelled.' : lines.slice(-3).join(' ') || `the sign-in stopped (${code})`));
    });
  });
  done.catch(() => undefined);
  return {
    done,
    submitCode: (code) => { proc.stdin.write(`${code.trim()}\n`); },
    cancel: () => { cancelled = true; proc.kill('SIGTERM'); },
  };
}
