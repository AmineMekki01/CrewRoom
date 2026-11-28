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
