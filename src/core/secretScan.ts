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
];
/** A literal assigned to a name that says it's secret: NAME = "value", name: 'value'. */
const ASSIGNED = /\b([A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE)[A-Za-z_]*)\b["']?\s*[:=]\s*["'`]([^"'`\s]{16,})["'`]/i;
const PLACEHOLDER = /example|sample|dummy|fake|placeholder|your[-_]|changeme|xxxx|\.\.\.|<|test/i;
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|go\.sum|Cargo\.lock|Podfile\.lock)$|\.min\.(js|css)$|\.(png|jpe?g|gif|ico|svg|woff2?)$/;

/** Bits of information per character: random keys are high, words and repeated characters low. */
function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1);
  return [...n.values()].reduce((e, c) => e - (c / s.length) * Math.log2(c / s.length), 0);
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
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { line = Number(h[1]); continue; }
    if (!l.startsWith('+') || l.startsWith('+++')) continue;
    const text = l.slice(1);
    const at = line++;
    if (!file || SKIP_FILE.test(file) || /secret-scan:\s*ignore/i.test(text)) continue;
    const vendor = VENDOR.find(([, re]) => { const m = re.exec(text); return m && !PLACEHOLDER.test(m[0]); });
    if (vendor) { hits.push({ file, line: at, kind: vendor[0] }); continue; }
    const a = ASSIGNED.exec(text);
    if (a && !PLACEHOLDER.test(a[2]) && entropy(a[2]) >= 3.5) hits.push({ file, line: at, kind: `secret value in ${a[1]}` });
  }
  return hits;
}
