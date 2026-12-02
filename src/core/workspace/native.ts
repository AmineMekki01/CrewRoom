import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { NativeCheck, NativeFix } from '../../shared/types';

/** Whether the project is a phone app (React Native or Expo): the only kind with native testing. */
export function isMobileProject(projectPath: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return 'react-native' in deps || 'expo' in deps;
  } catch {
    return false;
  }
}

interface Machine {
  exists(p: string): boolean;
  run(cmd: string, args: string[], env?: Record<string, string>): Promise<string>;
}

const XCODE = '/Applications/Xcode.app';
export const XCODE_STORE = 'https://apps.apple.com/app/xcode/id497799835';
const MAESTRO: NativeFix = { what: 'Maestro', how: 'Drives the app in the simulator (taps, typing, screenshots). Needs Java.', command: 'brew tap mobile-dev-inc/tap && brew install maestro' };

const realMachine: Machine = {
  exists: (p) => fs.existsSync(p),
  run: (cmd, args, env) => new Promise((resolve, reject) => {
    // Opened from the Dock, the app's PATH misses Homebrew's folders, where maestro and adb usually are.
    execFile(cmd, args, { timeout: 20_000, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`, ...env } }, (e, out) => (e ? reject(e) : resolve(String(out))));
  }),
};

const ok = (p: Promise<string>) => p.then((x) => x.trim(), () => '');

/**
 * What this Mac has for testing a phone app natively, and how to get what's missing. Run by Crewroom itself (no
 * tokens). Xcode is used where it is installed, even when the command line tools point elsewhere.
 */
export async function checkNative(m: Machine = realMachine): Promise<NativeCheck> {
  const maestro = (await ok(m.run('which', ['maestro']))) || (m.exists(path.join(os.homedir(), '.maestro/bin/maestro')) ? path.join(os.homedir(), '.maestro/bin/maestro') : '') || null;

  // iPhone: Xcode (for its simulators), an iPhone simulator, Maestro.
  const selected = await ok(m.run('xcode-select', ['-p']));
  const developerDir = selected.includes('Xcode') ? selected : m.exists(XCODE) ? `${XCODE}/Contents/Developer` : null;
  let simulator: NativeCheck['ios']['simulator'] = null;
  if (developerDir) {
    try {
      const list = JSON.parse(await m.run('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { DEVELOPER_DIR: developerDir }));
      const phones = Object.entries(list.devices as Record<string, { name: string; udid: string; isAvailable?: boolean }[]>)
        .filter(([runtime]) => runtime.includes('iOS')).flatMap(([, ds]) => ds).filter((d) => d.isAvailable !== false && d.name.startsWith('iPhone'));
      if (phones[0]) simulator = { name: phones[0].name, udid: phones[0].udid };
    } catch { /* simctl unusable: no simulator */ }
  }
  const iosMissing: NativeFix[] = [];
  if (!developerDir) iosMissing.push({ what: 'Xcode', how: 'Install Xcode from the App Store: it brings the iPhone Simulator.', link: XCODE_STORE });
  else if (!simulator) iosMissing.push({ what: 'An iPhone simulator', how: 'In Xcode › Settings › Components, add an iOS simulator.' });
  if (!maestro) iosMissing.push(MAESTRO);

  // Android: adb, a phone with USB debugging or a running emulator, Maestro.
  const adb = await ok(m.run('which', ['adb']));
  const device = adb ? (await ok(m.run('adb', ['devices']))).split('\n').map((l) => l.split('\t')).find((c) => c[1] === 'device')?.[0] ?? null : null;
  const androidMissing: NativeFix[] = [];
  if (!adb) androidMissing.push({ what: 'Android tools (adb)', how: 'Talks to the phone or emulator.', command: 'brew install android-platform-tools' });
  if (!device) androidMissing.push({ what: 'An Android phone or emulator', how: 'Plug in a phone with USB debugging on, or start an emulator from Android Studio.' });
  if (!maestro) androidMissing.push(MAESTRO);

  return {
    maestro,
    ios: { ready: !iosMissing.length, developerDir, simulator, missing: iosMissing },
    android: { ready: !androidMissing.length, device, missing: androidMissing },
  };
}
