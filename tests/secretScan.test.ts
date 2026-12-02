import fs from 'node:fs';
import path from 'node:path';
import { scanDiff } from '../src/core/safety/secretScan';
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

describe('review fixes', () => {
  test('I6: unquoted values, a committed .env, passwords in URLs and Bearer tokens are caught; "latest" in a Slack token is no excuse', () => {
    const kinds = scanDiff([
      diff('config.yml', ['api_key: 9f8Kq2Lx7Vm4Np1Rt6Yw3Zb5']),
      diff('.env', ['STRIPE_SECRET=sk_live_' + '51Hh2kLmN8pQr4StUv6WxYz0']),
      diff('src/db.js', ["const url = 'postgres://admin:" + 'S3cr3tPa55w0rd' + "@db.example.com/app';"]),
      diff('src/http.js', ["headers: { Authorization: 'Bearer " + 'eyJhbGciOiJIUzI1NiJ9.k9Lm2Qx7Vt4Np1Rw6Yz3' + "' }"]),
      diff('src/slack.js', ["const t = 'xoxb-" + '1234567890-latest-AbCdEfGhIjKlMnOp' + "';"]),
    ].join('')).map((h) => [h.file, h.kind]);
    expect(kinds).toEqual(expect.arrayContaining([
      ['config.yml', 'secret value in api_key'], ['.env', 'a .env file'], ['src/db.js', 'password in a URL'],
      ['src/http.js', 'Bearer token'], ['src/slack.js', 'Slack token'],
    ]));
  });

  test('I7: ordinary names, regexes, hashes and words are not secrets', () => {
    expect(scanDiff(diff('src/a.js', [
      "const animationKey = 'fadeInSlideUpFromBottom';",
      "const TOKEN_REGEX = '[A-Za-z0-9_]{16,}';",
      "const commitShaKey = '3f786850e387550fdab836ed7e6dc881de23001b';",
      "const passwordHash = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';",
      "const storageKey = '@morrow/notes-v2-settings-key';",
    ]))).toEqual([]);
    expect(scanDiff(diff('.env.example', ['STRIPE_SECRET=']))).toEqual([]);
  });

  test('I5: a key added in one commit and removed in the next is still in the history: the hand-in is refused', async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const wt = c.store.getTicket(a.id)!.worktree!;
    fs.writeFileSync(path.join(wt, 'config.js'), "export const key = 'AKIA" + "Q3EGRZ5KJ2LXWB7N';\n");
    git(wt, ['add', '.']); git(wt, ['commit', '-qm', 'add']);
    fs.writeFileSync(path.join(wt, 'config.js'), 'export const key = process.env.KEY;\n');
    git(wt, ['add', '.']); git(wt, ['commit', '-qm', 'remove']);
    await expect(c.team.setTicketStatus(a.id, 'in_review', '', 'Amine', { what: 'x', howTested: 'y' })).rejects.toThrow(/looks like a secret: config\.js/);
  });
});
