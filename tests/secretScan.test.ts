import fs from 'node:fs';
import path from 'node:path';
import { scanDiff } from '../src/core/secretScan';
import { crew, git } from './harness';

const diff = (file: string, lines: string[]) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +10,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;

test('finds keys in added lines, with file and line, never the value', () => {
  const hits = scanDiff(diff('src/api.js', [
    'const ok = 1;',
    "const aws = 'AKIA" + "Q3EGRZ5KJ2LXWB7N';",
    "headers: { Authorization: 'Bearer sk-ant-api03-" + 'Zq8xLw2Rk9vTp4Mn7Yc1Hd5Fg3Js6Bb0Nn2Xx4Qq' + "' }",
    '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
    "const STRIPE_SECRET = 'sk_live_" + '51Hh2kLmN8pQr4StUv6WxYz0' + "';",
    "const API_TOKEN = '" + 'f9K2xQ7vL4mN8pR3tW6yZ1bC5dG0hJ' + "';",
  ]));
  expect(hits.map((h) => [h.file, h.line, h.kind])).toEqual([
    ['src/api.js', 11, 'AWS access key'], ['src/api.js', 12, 'Anthropic key'], ['src/api.js', 13, 'private key'],
    ['src/api.js', 14, 'Stripe key'], ['src/api.js', 15, 'secret value in API_TOKEN'],
  ]);
  expect(JSON.stringify(hits)).not.toMatch(/Q3EGRZ|Zq8xLw|51Hh2k|f9K2xQ/);
});

test('placeholders, env lookups, documented examples and marked lines pass', () => {
  expect(scanDiff(diff('src/a.js', [
    "const API_KEY = process.env.API_KEY;", "const API_TOKEN = 'your-token-here';", "const SECRET = 'changeme';",
    "const aws = 'AKIAIOSFODNN7EXAMPLE';", "const k = 'sk-ant-api03-" + 'Zq8xLw2Rk9vTp4Mn7Yc1Hd5Fg3Js6Bb0Nn2Xx4Qq' + "'; // secret-scan: ignore (test fixture)",
  ]))).toEqual([]);
  expect(scanDiff(diff('package-lock.json', ["\"integrity\": \"sha512-" + 'f9K2xQ7vL4mN8pR3tW6yZ1bC5dG0hJf9K2xQ7vL4' + "\""]))).toEqual([]);
});

test("a hand-in that adds a key is refused before anything is pushed, and the user is told where (not the key)", async () => {
  const c = await crew();
  const { a } = await c.twoDevs();
  const wt = c.store.getTicket(a.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'config.js'), "export const key = 'AKIA" + "Q3EGRZ5KJ2LXWB7N';\n");
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'config']);
  await expect(c.team.setTicketStatus(a.id, 'in_review', '', 'Amine', { what: 'x', howTested: 'y' }))
    .rejects.toThrow(/looks like a secret: config\.js:1 \(AWS access key\)/);
  const alert = c.store.openInbox(c.projectId).find((i) => /secret/.test(i.text))!;
  expect(alert.text).toMatch(/config\.js:1/);
  expect(alert.text).not.toMatch(/Q3EGRZ/);
});
