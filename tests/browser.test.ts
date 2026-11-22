import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBrowser, playwrightServer } from '../src/core/browser';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'br-'));
const touch = (p: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ''); return p; };

test('Google Chrome wins when installed', () => {
  const apps = tmp();
  touch(path.join(apps, 'Google Chrome.app/Contents/MacOS/Google Chrome'));
  expect(findBrowser({ apps, cache: tmp() })).toEqual({ channel: 'chrome' });
});

test('otherwise the newest Playwright Chromium in the cache', () => {
  const cache = tmp();
  touch(path.join(cache, 'chromium-1200/chrome-mac/Chromium.app/Contents/MacOS/Chromium'));
  const exe = touch(path.join(cache, 'chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
  touch(path.join(cache, 'chromium_headless_shell-1300/x'));
  expect(findBrowser({ apps: tmp(), cache })).toEqual({ executablePath: exe });
});

test('otherwise Brave or Edge, else nothing', () => {
  const apps = tmp();
  expect(findBrowser({ apps, cache: tmp() })).toBeNull();
  const brave = touch(path.join(apps, 'Brave Browser.app/Contents/MacOS/Brave Browser'));
  expect(findBrowser({ apps, cache: tmp() })).toEqual({ executablePath: brave });
});

test('the Playwright server uses what was found', () => {
  expect(playwrightServer({ channel: 'chrome' }).args).toEqual(['-y', '@playwright/mcp@0.0.86', '--isolated', '--headless', '--browser', 'chrome']);
  expect(playwrightServer({ channel: 'chrome' }, '/tmp/x').env).toEqual({ PWTEST_SOCKETS_DIR: '/tmp/x' });
  expect(playwrightServer({ executablePath: '/x/Chromium' }).args).toEqual(['-y', '@playwright/mcp@0.0.86', '--isolated', '--headless', '--executable-path', '/x/Chromium']);
});
