/** A line of a change that looks like it holds a secret. The value itself is never kept. */
export interface SecretHit { file: string; line: number; kind: string }

const VENDOR: [string, RegExp][] = [
  ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{30,}/],
  ['OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['Stripe key', /\b[sr]k_live_[A-Za-z0-9]{20,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['password in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:[^\s@'"]{6,}@/i],
  ['Bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
];
/** A value given to a name that says it's secret: NAME = "value", name: value, NAME=value (quoted or not). */
const ASSIGNED = /\b([A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE)[A-Za-z_]*)\b["']?\s*[:=]\s*["'`]?([^"'`\s,;)]{16,})/i;
/** Values that are examples, not secrets ("test" is not one: real tokens contain "latest"). */
const PLACEHOLDER = /example|sample|dummy|placeholder|changeme|your[-_]|xxxx|<[a-z_ ]+>/i;
/** A .env file (not a template): committing one is refused whatever is in it. */
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/;
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/;
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|go\.sum|Cargo\.lock|Podfile\.lock)$|\.min\.(js|css)$|\.(png|jpe?g|gif|ico|svg|woff2?)$/;

/** Bits of information per character: random keys are high, words and repeated characters low. */
function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1);
  return [...n.values()].reduce((e, c) => e - (c / s.length) * Math.log2(c / s.length), 0);
}

/** A generated secret, not a word, regex, hash, env lookup or placeholder: letters and digits, high entropy. */
function looksRandom(v: string): boolean {
  if (PLACEHOLDER.test(v) || /^(process\.|os\.|\$\{|\$2[aby]\$|env\.|import\.)/.test(v) || /[[\]{}\\^()]/.test(v)) return false;
  if (/^[0-9a-f]{32,}$/i.test(v)) return false; // a hash (commit, checksum)
  return /[A-Za-z]/.test(v) && /\d/.test(v) && entropy(v) >= 4;
}

/**
 * Secrets in the lines a change adds (a unified diff, e.g. git diff -U0). A line marked "secret-scan: ignore" (a test
 * fixture) passes, as do lockfiles, documented example keys and placeholders.
 */
export function scanDiff(diff: string): SecretHit[] {
  const hits: SecretHit[] = [];
  let file = '';
  let line = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) {
      file = l.slice(4).replace(/^b\//, '');
      if (ENV_FILE.test(file) && !ENV_TEMPLATE.test(file) && !hits.some((x) => x.file === file && x.kind === 'a .env file')) hits.push({ file, line: 1, kind: 'a .env file' });
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { line = Number(h[1]); continue; }
    if (!l.startsWith('+') || l.startsWith('+++')) continue;
    const text = l.slice(1);
    const at = line++;
    if (!file || SKIP_FILE.test(file) || ENV_FILE.test(file) || /secret-scan:\s*ignore/i.test(text)) continue;
    const vendor = VENDOR.find(([, re]) => { const m = re.exec(text); return m && !PLACEHOLDER.test(m[0]); });
    if (vendor) { hits.push({ file, line: at, kind: vendor[0] }); continue; }
    const a = ASSIGNED.exec(text);
    if (a && looksRandom(a[2])) hits.push({ file, line: at, kind: `secret value in ${a[1]}` });
  }
  // The same line in several commits is one finding.
  return hits.filter((h, i) => hits.findIndex((x) => x.file === h.file && x.line === h.line && x.kind === h.kind) === i);
}
