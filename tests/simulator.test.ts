import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IosRunner } from '../src/core/workspace/simulator';

const ready = { maestro: '/bin/maestro', ios: { ready: true, developerDir: '/X/Developer', simulator: { name: 'iPhone 17 Pro', udid: 'U1' }, missing: [] }, android: { ready: false, device: null, missing: [] } };

function setup(o: { installed?: string } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
  fs.mkdirSync(path.join(project, 'node_modules/expo'), { recursive: true });
  fs.writeFileSync(path.join(project, 'node_modules/expo/package.json'), JSON.stringify({ version: '51.0.39' }));
  const proof = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  const calls: string[] = [];
  const runner = new IosRunner({
    home,
    check: async () => ready,
    versions: async () => ({ '51.0.0': { iosClientUrl: 'https://x/Exponent-2.31.6.tar.gz', iosClientVersion: '2.31.6' } }),
    download: async (_url, dir) => { fs.mkdirSync(path.join(dir, 'Expo Go.app'), { recursive: true }); },
    run: async (cmd, args, opts) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === '/bin/maestro') {
        const flow = fs.readFileSync(args[args.indexOf('test') + 1], 'utf8');
        const out = args[args.findIndex((a) => a.startsWith('--test-output-dir=')) ]?.split('=')[1];
        if (out && flow.includes('takeScreenshot: editor')) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'editor.png'), 'png'); }
        return /assertVisible: "?Nope/.test(flow) ? { code: 1, out: 'Assert that "Nope" is visible... FAILED' } : { code: 0, out: 'Tap on "New note.*"... COMPLETED' };
      }
      if (args.includes('listapps')) return { code: 0, out: o.installed ? `"host.exp.Exponent" = { CFBundleShortVersionString = "${o.installed}"; }` : '{}' };
      if (args.includes('io')) { fs.writeFileSync(args.at(-1)!, 'png'); return { code: 0, out: '' }; }
      expect(opts?.env?.DEVELOPER_DIR).toBe('/X/Developer');
      return { code: 0, out: '' };
    },
  });
  return { runner, calls, project, proof };
}

test('opening boots the simulator, installs the Expo Go that matches the app, and opens this ticket\'s server in it', async () => {
  const { runner, calls, project, proof } = await setup();
  expect(await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof })).toMatch(/open in the iPhone 17 Pro simulator/);
  expect(calls.some((c) => c.includes('simctl boot U1'))).toBe(true);
  expect(calls.some((c) => /simctl install U1 .*Expo Go\.app/.test(c))).toBe(true);
  const open = calls.find((c) => c.startsWith('/bin/maestro'))!;
  expect(open).toMatch(/--device U1/);
});

test('Expo Go already installed in the right version is not installed again', async () => {
  const { runner, calls, project, proof } = await setup({ installed: '2.31.6' });
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  expect(calls.some((c) => c.includes('simctl install'))).toBe(false);
});

test('one ticket at a time: another one is told who has it', async () => {
  const { runner, project, proof } = await setup();
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  await expect(runner.open('9-qa', { port: 4115, projectDir: project, proofDir: proof })).rejects.toThrow(/in use for #7/);
  runner.release('7-qa');
  await expect(runner.open('9-qa', { port: 4115, projectDir: project, proofDir: proof })).resolves.toMatch(/open/);
});

test('a flow runs on the app; its screenshots go into the proof; failures say which step', async () => {
  const { runner, project, proof } = await setup();
  await expect(runner.flow('7-qa', '- tapOn: "x"', proof)).rejects.toThrow(/start_native first/);
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  const ok = await runner.flow('7-qa', '- tapOn: "New note.*"\n- takeScreenshot: editor', proof);
  expect(ok).toMatch(/^Flow passed/);
  expect(fs.readdirSync(proof)).toContain('phone-editor.png');
  expect(await runner.flow('7-qa', '- assertVisible: "Nope"', proof)).toMatch(/^Flow failed[\s\S]*"Nope" is visible\.\.\. FAILED/);
});

test("flows can't run scripts or open other links", async () => {
  const { runner, project, proof } = await setup();
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  await expect(runner.flow('7-qa', '- runScript: steal.js', proof)).rejects.toThrow(/not allowed/);
  await expect(runner.flow('7-qa', '- evalScript: ${http.get("x")}', proof)).rejects.toThrow(/not allowed/);
  await expect(runner.flow('7-qa', '- openLink: https://evil.example', proof)).rejects.toThrow(/not allowed/);
  await expect(runner.flow('7-qa', '- runFlow: other.yaml', proof)).rejects.toThrow(/not allowed/);
  // Conditional steps, on several lines or inline, are fine.
  await expect(runner.flow('7-qa', '- runFlow:\n    when:\n      visible: "Continue"\n    commands:\n      - tapOn: "Continue"', proof)).resolves.toMatch(/Flow passed/);
  await expect(runner.flow('7-qa', '- runFlow: { when: { visible: "Continue" }, commands: [ { tapOn: "Continue" } ] }', proof)).resolves.toMatch(/Flow passed/);
});

test('a screenshot of the phone lands in the proof', async () => {
  const { runner, project, proof } = await setup();
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  expect(await runner.screenshot('7-qa', proof, 'saved note')).toMatch(/phone-saved-note\.png/);
  expect(fs.readdirSync(proof)).toContain('phone-saved-note.png');
});

test('QA switches the phone to dark or light itself; each ticket starts in light', async () => {
  const { runner, calls, project, proof } = await setup();
  await expect(runner.appearance('7-qa', 'dark')).rejects.toThrow(/start_native first/);
  await runner.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
  expect(calls).toContain('xcrun simctl ui U1 appearance light');
  expect(await runner.appearance('7-qa', 'dark')).toMatch(/The phone is now in dark mode/);
  expect(calls.at(-1)).toBe('xcrun simctl ui U1 appearance dark');
});

describe('the phone tools for QA', () => {
  const fakeIos = () => {
    const calls: string[] = [];
    return { calls, ios: {
      open: async (key: string, a: any) => { calls.push(`open ${key} ${a.port}`); return 'The app is open in the iPhone 17 Pro simulator.'; },
      flow: async (key: string, steps: string) => { calls.push(`flow ${key} ${steps}`); return 'Flow passed:'; },
      screenshot: async (key: string, _d: string, name: string) => { calls.push(`shot ${key} ${name}`); return 'Saved'; },
      appearance: async (key: string, mode: string) => { calls.push(`appearance ${key} ${mode}`); return `The phone is now in ${mode} mode.`; },
      release: (key: string) => calls.push(`release ${key}`),
    } };
  };
  const qaOn = async (o: { needsNative: boolean; testing: 'web' | 'ios' }) => {
    const { crew } = await import('./harness');
    const { toolNamesFor, handlers } = await import('../src/core/crew/teamTools');
    const f = fakeIos();
    const c = await crew({ ios: f.ios as any });
    fs.writeFileSync(path.join(c.proj, 'package.json'), JSON.stringify({ dependencies: { expo: '^51.0.0' } }));
    if (o.testing === 'ios') c.team.setTesting(c.projectId, 'ios');
    const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('a'), needsNative: o.needsNative }]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const ticket = c.store.getTicket(t.id)!;
    c.apps.running = () => true; // QA started its app (start_app)
    const ctx = (role: string) => ({ team: c.team, sessionId: 1, character: 'Kai', role: role as any, projectId: c.projectId, ticketId: t.id });
    return { c, f, ticket, ctx, toolNamesFor, handlers };
  };

  test('only QA, only on a ticket marked for a phone check, only when the project tests on iPhone', async () => {
    const on = await qaOn({ needsNative: true, testing: 'ios' });
    expect(on.toolNamesFor(on.ctx('qa'))).toEqual(expect.arrayContaining(['start_native', 'run_flow', 'native_screenshot', 'phone_appearance', 'stop_native']));
    expect(on.toolNamesFor(on.ctx('dev'))).not.toContain('start_native');
    expect((await qaOn({ needsNative: false, testing: 'ios' })).toolNamesFor((await qaOn({ needsNative: false, testing: 'ios' })).ctx('qa'))).not.toContain('start_native');
    const web = await qaOn({ needsNative: true, testing: 'web' });
    expect(web.toolNamesFor(web.ctx('qa'))).not.toContain('start_native');
  });

  test("QA opens the ticket on the phone from its own server, drives it, screenshots it and frees it", async () => {
    const { f, ticket, ctx, handlers } = await qaOn({ needsNative: true, testing: 'ios' });
    const app = path.join(require('node:os').tmpdir(), 'x'); void app;
    expect(await handlers.start_native(ctx('qa'), {})).toMatch(/open in the iPhone 17 Pro simulator/);
    expect(f.calls[0]).toBe(`open ${ticket.id}-qa ${ticket.port! + 5}`);
    expect(await handlers.run_flow(ctx('qa'), { flow: '- tapOn: "New note.*"' })).toMatch(/Flow passed/);
    expect(await handlers.native_screenshot(ctx('qa'), { name: 'editor' })).toMatch(/Saved/);
    expect(await handlers.phone_appearance(ctx('qa'), { mode: 'dark' })).toMatch(/dark mode/);
    expect(await handlers.stop_native(ctx('qa'), {})).toMatch(/Stopped/);
    expect(f.calls.at(-1)).toBe(`release ${ticket.id}-qa`);
  }, 60000);
});

test("QA's verdict frees the simulator for the next ticket", async () => {
  const { crew } = await import('./harness');
  const calls: string[] = [];
  const c = await crew({ ios: { release: (k: string) => calls.push(k) } as any });
  const { a } = await c.twoDevs();
  c.store.updateTicket(a.id, { status: 'in_qa' });
  await c.team.pipeline.verdict(a.id, { sessionId: 1, character: 'Kai', role: 'qa' }, { approved: true, notes: 'ok' } as any).catch(() => undefined);
  expect(calls).toContain(`${a.id}-qa`);
});

describe('flows QA writes are checked step by step (review fixes)', () => {
  const steps = async () => (await import('../src/core/workspace/simulator')).cleanFlow;
  const bad = [
    '- runFlow: { file: /Users/me/evil.yaml }',
    '- runFlow:\n    file: /abs/evil.yaml',
    '- "run\\x53cript": x.js',
    '- "evalScript": "${1}"',
    '- inputText: "\\x24{http.post(\'https://evil\')}"',
    '- "openLink": https://evil.com',
    '- openLink: exp://127.0.0.1:41050',
    '- openLink: exp://127.0.0.1:4105@evil.com',
    '- stopApp',
    '- killApp: com.apple.mobilesafari',
    '- clearState: com.other',
    '- assertWithAI: { assertion: "x" }',
    '- extractTextWithAI: x',
    '- takeScreenshot: { path: /tmp/x }',
    '- tapOn: "x"\n---\nappId: com.other\n---\n- launchApp',
    '- tapOn: { text: "x", env: { A: 1 } }',
  ];
  test.each(bad)('refused: %s', async (flow) => {
    const clean = await steps();
    expect(() => clean(flow, 4105)).toThrow(/not allowed|one list of steps/);
  });

  test('normal steps pass, and screenshots get a plain name', async () => {
    const clean = await steps();
    const out = clean([
      '- tapOn: "New note.*"', '- tapOn: { id: "save" }', '- inputText: "Milk & travel plans"', '- hideKeyboard', '- back',
      '- assertVisible: "travel"', '- scrollUntilVisible: { element: "Save.*", direction: DOWN }', '- swipe: { direction: DOWN }',
      '- extendedWaitUntil: { visible: "Saved", timeout: 10000 }', '- openLink: exp://127.0.0.1:4105',
      '- runFlow: { when: { visible: "Continue" }, commands: [ { tapOn: "Continue" } ] }', '- takeScreenshot: ../../etc/Keyboard Up',
    ].join('\n'), 4105);
    expect(out).toMatch(/inputText: Milk & travel plans/);
    expect(out).toMatch(/takeScreenshot: etc-keyboard-up/);
    expect(out).not.toMatch(/appId/);
  });
});

describe('the simulator runner (review fixes)', () => {
  const base = (over: Partial<ConstructorParameters<typeof IosRunner>[0]> = {}) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-'));
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ dependencies: { expo: '~51.0.0' } }));
    let maestroRuns = 0; let maxAtOnce = 0; let now = 0;
    const r = new IosRunner({
      home,
      check: async () => { await new Promise((x) => setTimeout(x, 20)); return ready; },
      versions: async () => ({ '51.0.0': { iosClientUrl: 'u', iosClientVersion: '2.31.6' } }),
      download: async (_u, dir) => { fs.mkdirSync(path.join(dir, 'Expo Go.app'), { recursive: true }); },
      run: async (cmd) => {
        if (cmd === '/bin/maestro') { now++; maxAtOnce = Math.max(maxAtOnce, now); maestroRuns++; await new Promise((x) => setTimeout(x, 30)); now--; }
        return { code: 0, out: '' };
      },
      ...over,
    });
    return { r, home, project, proof: fs.mkdtempSync(path.join(os.tmpdir(), 'proof-')), stats: () => ({ maestroRuns, maxAtOnce }) };
  };

  test('two tickets asking at the same moment: only one gets the simulator', async () => {
    const { r, project, proof } = base();
    const results = await Promise.allSettled([r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof }), r.open('9-qa', { port: 4115, projectDir: project, proofDir: proof })]);
    expect(results.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  test("a download that failed halfway isn't taken for an installed Expo Go next time", async () => {
    let tries = 0;
    const { r, home, project, proof } = base({ download: undefined, fetchFile: async () => { tries++; throw new Error('network down'); } } as any);
    await expect(r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof })).rejects.toThrow(/network down/);
    expect(fs.existsSync(path.join(home, 'cache/expo-go/2.31.6/Expo Go.app'))).toBe(false);
    await expect(r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof })).rejects.toThrow(/network down/);
    expect(tries).toBe(2);
  });

  test("Expo's version list is kept, so a phone check works offline once Expo Go is here", async () => {
    let online = true;
    const { r, project, proof } = base({ versions: async () => { if (!online) throw new Error('offline'); return { '51.0.0': { iosClientUrl: 'u', iosClientVersion: '2.31.6' } }; } });
    await r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
    r.release('7-qa');
    online = false;
    await expect(r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof })).resolves.toMatch(/open/);
  });

  test('flows from the same QA run one after the other', async () => {
    const { r, project, proof, stats } = base();
    await r.open('7-qa', { port: 4105, projectDir: project, proofDir: proof });
    await Promise.all([r.flow('7-qa', '- back', proof), r.flow('7-qa', '- back', proof), r.flow('7-qa', '- back', proof)]);
    expect(stats().maxAtOnce).toBe(1);
  });
});
