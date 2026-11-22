import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Browser = { channel: 'chrome' } | { executablePath: string };

const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.86';

/**
 * A Chromium-family browser QA can drive: Google Chrome; else the newest Chromium Playwright downloaded; else Brave
 * or Edge. Null when there is none (QA then runs without the browser tools).
 */
export function findBrowser(o: { apps?: string; cache?: string } = {}): Browser | null {
  const apps = o.apps ?? '/Applications';
  const cache = o.cache ?? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (fs.existsSync(path.join(apps, 'Google Chrome.app/Contents/MacOS/Google Chrome'))) return { channel: 'chrome' };
  const revisions = (fs.existsSync(cache) ? fs.readdirSync(cache) : [])
    .map((d) => /^chromium-(\d+)$/.exec(d))
    .filter((m): m is RegExpExecArray => !!m)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  for (const m of revisions) {
    const dir = path.join(cache, m[0]);
    for (const platform of fs.readdirSync(dir).filter((d) => d.startsWith('chrome-'))) {
      for (const [app, exe] of [['Google Chrome for Testing.app', 'Google Chrome for Testing'], ['Chromium.app', 'Chromium']]) {
        const p = path.join(dir, platform, app, 'Contents/MacOS', exe);
        if (fs.existsSync(p)) return { executablePath: p };
      }
    }
  }
  for (const [app, exe] of [['Brave Browser.app', 'Brave Browser'], ['Microsoft Edge.app', 'Microsoft Edge']]) {
    const p = path.join(apps, app, 'Contents/MacOS', exe);
    if (fs.existsSync(p)) return { executablePath: p };
  }
  return null;
}

/**
 * The Playwright MCP server for a session: its own in-memory profile, headless, on the browser found. Its socket
 * folder is short and fixed, because Playwright puts sockets under TMPDIR and macOS caps socket paths at 104 bytes.
 */
export function playwrightServer(b: Browser, socketsDir = '/tmp/crewroom-pw', outputDir?: string) {
  const browser = 'channel' in b ? ['--browser', b.channel] : ['--executable-path', b.executablePath];
  // devtools adds video recording; screenshots and videos land in the session's proof folder.
  const output = outputDir ? ['--output-dir', outputDir] : [];
  return {
    type: 'stdio' as const, command: 'npx', args: ['-y', PLAYWRIGHT_MCP, '--isolated', '--headless', '--caps', 'devtools', ...browser, ...output],
    env: { PWTEST_SOCKETS_DIR: socketsDir },
  };
}
