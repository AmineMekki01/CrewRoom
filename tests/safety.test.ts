import fs from 'node:fs';
import path from 'node:path';
import { crew } from './harness';

const proofOf = (c: any, ticketId: number) => path.join(c.home, 'evidence', String(c.projectId), String(ticketId));

describe('step 1: no prompts for what is safe', () => {
  test("a dev reads its own ticket's screenshots without asking", async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    expect(amine.opts.additionalDirectories).toEqual(expect.arrayContaining([proofOf(c, a.id)]));
    expect(fs.existsSync(proofOf(c, a.id))).toBe(true);
    // Read-only: proof can't be edited or replaced (QA's screenshots are evidence).
    const shot = path.join(proofOf(c, a.id), 'r1-qa', 'x.png');
    expect(amine.opts.preCheck!('Write', { file_path: shot })).toMatch(/read-only/);
    expect(amine.opts.preCheck!('Edit', { file_path: shot })).toMatch(/read-only/);
    expect(amine.opts.preCheck!('Read', { file_path: shot })).toBeNull();
  });
});

describe('step 1: read-only work runs without asking', () => {
  test("the lead's and the designer's shell commands run in a read-only sandbox: no prompt, no writes, no network", async () => {
    const c = await crew({ designer: true });
    c.team.startPlan(c.projectId, 'Lea', 'Archive view');
    const lead = c.opened.at(-1)!.opts;
    expect(lead.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } });
    // Claude Code makes the working folder writable on its own: the user's checkout is denied explicitly.
    expect(lead.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([c.proj]));
    expect(lead.sandbox!.filesystem!.allowWrite).toEqual([lead.env!.TMPDIR]);
  });
});

test("Expo's servers are allowed for devs (npx expo install), with the package registries", async () => {
  const c = await crew();
  const { amine } = await c.twoDevs();
  expect(amine.opts.sandbox!.network!.allowedDomains).toEqual(expect.arrayContaining(['registry.npmjs.org', 'api.expo.dev', 'exp.host']));
});
