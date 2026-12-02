import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import YAML from 'yaml';
import { checkNative } from './native';
import type { NativeCheck } from '../../shared/types';

type Run = (cmd: string, args: string[], o?: { env?: Record<string, string>; timeoutMs?: number }) => Promise<{ code: number; out: string }>;
type Versions = Record<string, { iosClientUrl?: string; iosClientVersion?: string }>;

const EXPO_GO = 'host.exp.Exponent';
/** A holder idle this long loses the simulator to the next ticket that asks. */
const IDLE_MS = 20 * 60_000;
/** The simulator shuts down this long after its last user, to free the Mac. */
const SHUTDOWN_MS = 10 * 60_000;
/** The Maestro steps QA may use: they only drive the app under test (no scripts, files, other apps, AI or links). */
const STEPS = new Set(['tapOn', 'doubleTapOn', 'longPressOn', 'inputText', 'eraseText', 'hideKeyboard', 'pressKey', 'back', 'swipe', 'scroll',
  'scrollUntilVisible', 'assertVisible', 'assertNotVisible', 'extendedWaitUntil', 'waitForAnimationToEnd', 'copyTextFrom', 'pasteText',
  'takeScreenshot', 'openLink', 'runFlow', 'repeat']);
/** Keys that point outside the flow (another file, environment, an app id, a script), refused at any depth. */
const OUTSIDE = new Set(['file', 'env', 'appId', 'script', 'onFlowStart', 'onFlowComplete', 'path']);

/**
 * QA's Maestro steps, parsed and checked step by step, then written back by Crewroom (agent text never reaches Maestro
 * as is: Maestro runs as the user, outside any sandbox). Throws with what isn't allowed.
 */
export function cleanFlow(text: string, port: number): string {
  let steps: unknown;
  try {
    steps = YAML.parse(text);
  } catch (e) {
    throw new Error(`a flow is one list of steps ("- tapOn: ..."): ${(e as Error).message.split('\n')[0]}`);
  }
  if (!Array.isArray(steps)) throw new Error('a flow is one list of steps ("- tapOn: ..."), nothing else.');
  const no = (what: string) => new Error(`"${what}" is not allowed in a flow: flows drive the app under test only (no scripts, files, other apps or links).`);
  const walk = (v: unknown): void => {
    if (typeof v === 'string') { if (v.includes('${')) throw no('${...}'); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (OUTSIDE.has(k)) throw no(k); walk(x); }
  };
  const step = (s: unknown): unknown => {
    const [name, value] = typeof s === 'string' ? [s, undefined] : s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).length === 1 ? Object.entries(s)[0] : [JSON.stringify(s), undefined];
    if (!STEPS.has(name)) throw no(name);
    walk(value);
    if (name === 'takeScreenshot') {
      if (typeof value !== 'string') throw no('takeScreenshot with options');
      return { takeScreenshot: slug(value) };
    }
    if (name === 'openLink') {
      let u: URL | null = null;
      try { u = typeof value === 'string' ? new URL(value) : null; } catch { /* not a link */ }
      if (!u || u.protocol !== 'exp:' || u.hostname !== '127.0.0.1' || u.port !== String(port) || u.username || u.password) throw no(`openLink: ${String(value)}`);
      return { openLink: `exp://127.0.0.1:${port}${u.pathname === '/' ? '' : u.pathname}` };
    }
    if (name === 'runFlow' || name === 'repeat') {
      if (!value || typeof value !== 'object' || !Array.isArray((value as { commands?: unknown }).commands)) throw no(`${name} without commands`);
      const { commands, ...rest } = value as { commands: unknown[] };
      for (const k of Object.keys(rest)) if (!['when', 'times', 'while'].includes(k)) throw no(`${name}: ${k}`);
      return { [name]: { ...rest, commands: commands.map(step) } };
    }
    return typeof s === 'string' ? s : { [name]: value };
  };
  return YAML.stringify(steps.map(step));
}

const realRun: Run = (cmd, args, o) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: o?.timeoutMs ?? 120_000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`, ...o?.env } },
    (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${stdout}${stderr}` }));
});

async function realVersions(): Promise<Versions> {
  const r = await fetch('https://api.expo.dev/v2/versions/latest');
  if (!r.ok) throw new Error(`Expo's version list answered ${r.status}`);
  const body = await r.json() as { data?: { sdkVersions: Versions }; sdkVersions?: Versions };
  return (body.data ?? body).sdkVersions!;
}

async function realFetchFile(url: string, file: string): Promise<void> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`downloading Expo Go answered ${r.status}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}

/** The Expo SDK the app uses ("51.0.0"), from its installed expo package or package.json. */
function expoSdk(projectDir: string): string {
  for (const [file, pick] of [['node_modules/expo/package.json', (j: any) => j.version], ['package.json', (j: any) => j.dependencies?.expo ?? j.devDependencies?.expo]] as const) {
    try {
      const v = String(pick(JSON.parse(fs.readFileSync(path.join(projectDir, file), 'utf8')))).match(/\d+/)?.[0];
      if (v) return `${v}.0.0`;
    } catch { /* try the next */ }
  }
  throw new Error("this doesn't look like an Expo app (no expo package): native testing runs Expo apps in Expo Go.");
}

/**
 * The iPhone Simulator for QA (one ticket at a time on this Mac), run by Crewroom itself: headless, with the app in
 * Expo Go, driven by Maestro flows. The app's dev server is QA's own (start_app); only the simulator side is here.
 */
export class IosRunner {
  private holder: { key: string; at: number; udid: string; port: number } | null = null;
  private shutdownTimer: NodeJS.Timeout | null = null;

  constructor(private o: {
    home: string;
    check?: () => Promise<NativeCheck>;
    run?: Run;
    versions?: () => Promise<Versions>;
    /** Puts "Expo Go.app" in dir (tests); by default fetchFile + tar, into a folder renamed only once complete. */
    download?: (url: string, dir: string) => Promise<void>;
    fetchFile?: (url: string, file: string) => Promise<void>;
  }) {}

  /** QA's flows on the device run one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  /** The simulator Crewroom booted (the only one it shuts down). */
  private booted: string | null = null;

  private get run(): Run { return this.o.run ?? realRun; }

  /** Takes the simulator for `key` ("<ticket>-qa"), boots it, puts the matching Expo Go on it and opens the app. */
  async open(key: string, a: { port: number; projectDir: string; proofDir: string }): Promise<string> {
    const h = this.holder;
    if (h && h.key !== key && Date.now() - h.at < IDLE_MS) {
      throw new Error(`the iPhone Simulator is in use for #${h.key.split('-')[0]}. Do your web checks first and try again in a few minutes.`);
    }
    // Taken before anything is awaited: two tickets asking at once can't both get it.
    this.holder = { key, at: Date.now(), udid: '', port: a.port };
    if (this.shutdownTimer) { clearTimeout(this.shutdownTimer); this.shutdownTimer = null; }
    try {
      const env = await (this.o.check ?? checkNative)();
      if (!env.ios.ready) throw new Error(`iPhone testing isn't set up on this Mac: ${env.ios.missing.map((m) => m.what).join(', ')} missing (Settings › Projects).`);
      const { udid, name } = env.ios.simulator!;
      const dev = { DEVELOPER_DIR: env.ios.developerDir! };
      this.holder.udid = udid;
      this.booted = udid;
      await this.run('xcrun', ['simctl', 'boot', udid], { env: dev }); // already booted: an error we don't need
      await this.run('xcrun', ['simctl', 'bootstatus', udid, '-b'], { env: dev, timeoutMs: 180_000 });
      await this.run('xcrun', ['simctl', 'ui', udid, 'appearance', 'light'], { env: dev }); // a dark phone left by the last ticket
      await this.ensureExpoGo(udid, expoSdk(a.projectDir), dev);
      const r = await this.maestro(env, udid, [
        `- openLink: exp://127.0.0.1:${a.port}`,
        '- runFlow:\n    when:\n      visible: "Open"\n    commands:\n      - tapOn: "Open"',
        '- extendedWaitUntil:\n    notVisible: ".*(Downloading|Bundling|Building|Loading|Opening).*"\n    timeout: 180000',
        // Expo Go's developer-menu intro (first open) and the menu it leaves open.
        '- runFlow:\n    when:\n      visible: "Continue"\n    commands:\n      - tapOn: "Continue"',
        '- runFlow:\n    when:\n      visible: "Connected to expo-cli"\n    commands:\n      - tapOn:\n          point: "50%,8%"',
      ].join('\n'), a.proofDir, 'open');
      if (r.code) throw new Error(`the app didn't open in Expo Go:\n${tail(r.out)}`);
      return `The app is open in the ${name} simulator (Expo Go, from your server on port ${a.port}). Use run_flow to drive it and native_screenshot to capture it; stop_native when done.`;
    } catch (e) {
      this.release(key);
      throw e;
    }
  }

  /** Runs QA's Maestro steps on the open app; screenshots it takes go into the proof as phone-<name>.png. */
  async flow(key: string, steps: string, proofDir: string): Promise<string> {
    const h = this.held(key);
    const body = cleanFlow(steps, h.port);
    const run = this.chain.then(async () => {
      const env = await (this.o.check ?? checkNative)();
      const r = await this.maestro(env, h.udid, body, proofDir, `flow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      return `${r.code ? 'Flow failed' : 'Flow passed'}:\n${tail(r.out)}`;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The phone's screen now, saved to the proof. */
  async screenshot(key: string, proofDir: string, name = 'screen'): Promise<string> {
    const h = this.held(key);
    const env = await (this.o.check ?? checkNative)();
    const file = path.join(proofDir, `phone-${slug(name)}.png`);
    fs.mkdirSync(proofDir, { recursive: true });
    const r = await this.run('xcrun', ['simctl', 'io', h.udid, 'screenshot', file], { env: { DEVELOPER_DIR: env.ios.developerDir! } });
    if (r.code) throw new Error(`the screenshot failed: ${tail(r.out)}`);
    return `Saved ${path.basename(file)} to the ticket's proof.`;
  }

  /** Switches the phone's light or dark appearance (the simulator runs hidden: nobody can do it by hand). */
  async appearance(key: string, mode: 'light' | 'dark'): Promise<string> {
    const h = this.held(key);
    const env = await (this.o.check ?? checkNative)();
    const r = await this.run('xcrun', ['simctl', 'ui', h.udid, 'appearance', mode], { env: { DEVELOPER_DIR: env.ios.developerDir! } });
    if (r.code) throw new Error(`couldn't switch the appearance: ${tail(r.out)}`);
    return `The phone is now in ${mode} mode.`;
  }

  /** Frees the simulator (stop_native, a verdict, a ticket closing); it shuts down a while later if nobody takes it. */
  release(key: string): void {
    if (this.holder?.key !== key) return;
    const { udid } = this.holder;
    this.holder = null;
    if (!udid) return; // it never got as far as the simulator
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      void (this.o.check ?? checkNative)().then((env) => { if (env.ios.developerDir && this.holder?.udid !== udid) void this.run('xcrun', ['simctl', 'shutdown', udid], { env: { DEVELOPER_DIR: env.ios.developerDir } }); });
    }, SHUTDOWN_MS);
    this.shutdownTimer.unref?.();
  }

  private held(key: string) {
    if (this.holder?.key !== key) throw new Error('open the app on the phone first: call start_native first.');
    this.holder.at = Date.now();
    return this.holder;
  }

  /** Expo Go in the version the app's SDK needs, downloaded once into Crewroom's cache. */
  private async ensureExpoGo(udid: string, sdk: string, dev: Record<string, string>): Promise<void> {
    const v = (await this.versions())[sdk];
    if (!v?.iosClientUrl || !v.iosClientVersion) throw new Error(`Expo Go has no iOS build for SDK ${sdk}.`);
    const apps = await this.run('xcrun', ['simctl', 'listapps', udid], { env: dev });
    const installed = new RegExp(`"${EXPO_GO.replaceAll('.', '\\.')}"\\s*=\\s*\\{[\\s\\S]*?CFBundleShortVersionString\\s*=\\s*"?([\\d.]+)`).exec(apps.out)?.[1];
    if (installed === v.iosClientVersion) return;
    const dir = path.join(this.o.home, 'cache', 'expo-go', v.iosClientVersion);
    const app = path.join(dir, 'Expo Go.app');
    if (!fs.existsSync(app)) await this.download(v.iosClientUrl, dir);
    const r = await this.run('xcrun', ['simctl', 'install', udid, app], { env: dev, timeoutMs: 180_000 });
    if (r.code) throw new Error(`installing Expo Go failed: ${tail(r.out)}`);
  }

  /** Expo's SDK → Expo Go list, kept on disk so a phone check works offline once Expo Go is installed. */
  private async versions(): Promise<Versions> {
    const file = path.join(this.o.home, 'cache', 'expo-go', 'versions.json');
    try {
      const v = await (this.o.versions ?? realVersions)();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(v));
      return v;
    } catch (e) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw e; }
    }
  }

  /** "Expo Go.app" into dir, unpacked in a side folder and moved in only once complete. */
  private async download(url: string, dir: string): Promise<void> {
    if (this.o.download) return this.o.download(url, dir);
    fs.mkdirSync(dir, { recursive: true });
    const part = fs.mkdtempSync(path.join(dir, '.partial-'));
    try {
      const tar = path.join(part, 'expo-go.tar.gz');
      await (this.o.fetchFile ?? realFetchFile)(url, tar);
      fs.mkdirSync(path.join(part, 'Expo Go.app'));
      const x = await this.run('tar', ['-xzf', tar, '-C', path.join(part, 'Expo Go.app')]);
      if (x.code) throw new Error(`unpacking Expo Go failed: ${tail(x.out)}`);
      fs.renameSync(path.join(part, 'Expo Go.app'), path.join(dir, 'Expo Go.app'));
    } finally {
      fs.rmSync(part, { recursive: true, force: true });
    }
  }

  /** Crewroom is quitting: shut the simulator down now. */
  shutdownNow(): void {
    if (this.shutdownTimer) clearTimeout(this.shutdownTimer);
    this.shutdownTimer = null;
    this.holder = null;
    const udid = this.booted;
    this.booted = null;
    if (udid) void (this.o.check ?? checkNative)().then((env) => { if (env.ios.developerDir) void this.run('xcrun', ['simctl', 'shutdown', udid], { env: { DEVELOPER_DIR: env.ios.developerDir } }); });
  }

  private async maestro(env: NativeCheck, udid: string, steps: string, proofDir: string, name: string): Promise<{ code: number; out: string }> {
    const dir = path.join(this.o.home, 'tmp', 'maestro', name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'flow.yaml');
    fs.writeFileSync(file, `appId: ${EXPO_GO}\n---\n${steps}\n`);
    const out = path.join(dir, 'out');
    const r = await this.run(env.maestro!, ['--device', udid, 'test', file, `--test-output-dir=${out}`], { env: { DEVELOPER_DIR: env.ios.developerDir!, MAESTRO_CLI_NO_ANALYTICS: '1' }, timeoutMs: 6 * 60_000 });
    // takeScreenshot files (and the failure screenshot) become the ticket's proof.
    for (const f of walk(out).filter((x) => x.endsWith('.png') && !x.includes(`${path.sep}screen-hierarchy${path.sep}`))) {
      fs.mkdirSync(proofDir, { recursive: true });
      fs.copyFileSync(f, path.join(proofDir, `phone-${slug(path.basename(f, '.png'))}.png`));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return r;
  }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'screen';

/** Maestro's step lines (COMPLETED / FAILED), the last ones, without JVM noise. */
function tail(out: string): string {
  const lines = out.split('\n').filter((l) => l.trim() && !/^WARNING:/.test(l));
  return lines.slice(-40).join('\n');
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
