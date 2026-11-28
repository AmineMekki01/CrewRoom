import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { checkNative } from './native';
import type { NativeCheck } from '../shared/types';

type Run = (cmd: string, args: string[], o?: { env?: Record<string, string>; timeoutMs?: number }) => Promise<{ code: number; out: string }>;
type Versions = Record<string, { iosClientUrl?: string; iosClientVersion?: string }>;

const EXPO_GO = 'host.exp.Exponent';
/** A holder idle this long loses the simulator to the next ticket that asks. */
const IDLE_MS = 20 * 60_000;
/** The simulator shuts down this long after its last user, to free the Mac. */
const SHUTDOWN_MS = 10 * 60_000;
/** Steps a flow may not use: they run code or reach outside the app under test. */
const FORBIDDEN = /\b(runScript|evalScript|launchApp|clearKeychain|addMedia|startRecording|setLocation|travel)\b|\$\{|runFlow:[ \t]*[^\s#{]/;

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

async function realDownload(url: string, dir: string): Promise<void> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`downloading Expo Go answered ${r.status}`);
  fs.mkdirSync(dir, { recursive: true });
  const tar = path.join(dir, 'expo-go.tar.gz');
  fs.writeFileSync(tar, Buffer.from(await r.arrayBuffer()));
  const app = path.join(dir, 'Expo Go.app');
  fs.mkdirSync(app, { recursive: true });
  const x = await realRun('tar', ['-xzf', tar, '-C', app]);
  fs.rmSync(tar, { force: true });
  if (x.code) throw new Error(`unpacking Expo Go failed: ${x.out.slice(-300)}`);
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
    download?: (url: string, dir: string) => Promise<void>;
  }) {}

  private get run(): Run { return this.o.run ?? realRun; }

  /** Takes the simulator for `key` ("<ticket>-qa"), boots it, puts the matching Expo Go on it and opens the app. */
  async open(key: string, a: { port: number; projectDir: string; proofDir: string }): Promise<string> {
    const h = this.holder;
    if (h && h.key !== key && Date.now() - h.at < IDLE_MS) {
      throw new Error(`the iPhone Simulator is in use for #${h.key.split('-')[0]}. Do your web checks first and try again in a few minutes.`);
    }
    const env = await (this.o.check ?? checkNative)();
    if (!env.ios.ready) throw new Error(`iPhone testing isn't set up on this Mac: ${env.ios.missing.map((m) => m.what).join(', ')} missing (Settings › Projects).`);
    const { udid, name } = env.ios.simulator!;
    const dev = { DEVELOPER_DIR: env.ios.developerDir! };
    if (this.shutdownTimer) { clearTimeout(this.shutdownTimer); this.shutdownTimer = null; }
    this.holder = { key, at: Date.now(), udid, port: a.port };
    try {
      await this.run('xcrun', ['simctl', 'boot', udid], { env: dev }); // already booted: an error we don't need
      await this.run('xcrun', ['simctl', 'bootstatus', udid, '-b'], { env: dev, timeoutMs: 180_000 });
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
    const body = steps.split('\n').filter((l) => !/^\s*(appId:|---\s*$)/.test(l)).join('\n');
    const bad = FORBIDDEN.exec(body) ?? [...body.matchAll(/openLink:\s*(\S+)/g)].find((m) => !m[1].replace(/["']/g, '').startsWith(`exp://127.0.0.1:${h.port}`));
    if (bad) throw new Error(`"${bad[0].trim()}" is not allowed in a flow: flows drive the app under test only (no scripts, files or other links).`);
    const env = await (this.o.check ?? checkNative)();
    const r = await this.maestro(env, h.udid, body, proofDir, `flow-${Date.now()}`);
    return `${r.code ? 'Flow failed' : 'Flow passed'}:\n${tail(r.out)}`;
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

  /** Frees the simulator (stop_native, a verdict, a ticket closing); it shuts down a while later if nobody takes it. */
  release(key: string): void {
    if (this.holder?.key !== key) return;
    const { udid } = this.holder;
    this.holder = null;
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      void (this.o.check ?? checkNative)().then((env) => { if (env.ios.developerDir) void this.run('xcrun', ['simctl', 'shutdown', udid], { env: { DEVELOPER_DIR: env.ios.developerDir } }); });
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
    const v = (await (this.o.versions ?? realVersions)())[sdk];
    if (!v?.iosClientUrl || !v.iosClientVersion) throw new Error(`Expo Go has no iOS build for SDK ${sdk}.`);
    const apps = await this.run('xcrun', ['simctl', 'listapps', udid], { env: dev });
    const installed = new RegExp(`"${EXPO_GO.replaceAll('.', '\\.')}"\\s*=\\s*\\{[\\s\\S]*?CFBundleShortVersionString\\s*=\\s*"?([\\d.]+)`).exec(apps.out)?.[1];
    if (installed === v.iosClientVersion) return;
    const dir = path.join(this.o.home, 'cache', 'expo-go', v.iosClientVersion);
    const app = path.join(dir, 'Expo Go.app');
    if (!fs.existsSync(app)) await (this.o.download ?? realDownload)(v.iosClientUrl, dir);
    const r = await this.run('xcrun', ['simctl', 'install', udid, app], { env: dev, timeoutMs: 180_000 });
    if (r.code) throw new Error(`installing Expo Go failed: ${tail(r.out)}`);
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
