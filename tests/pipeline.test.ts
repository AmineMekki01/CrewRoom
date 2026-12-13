import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { crew, fakeGitHub, git } from './harness';
import { handlers } from '../src/core/crew/teamTools';

async function ghCrew(o: { designer?: boolean; /** The repo is on this GitLab host. */ host?: string } = {}) {
  const c = await crew({ designer: o.designer, github: fakeGitHub({ repo: 'me/notes', host: o.host }) });
  /** One ticket for Amine (reviewer Lea, QA Kai or Nora), started, with a commit, then marked done. */
  const done = async (draftKey = 'a', assignee = 'Amine', o: { files?: Record<string, string>; handin?: Record<string, unknown> } = {}) => {
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft(draftKey, assignee)]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, `${draftKey}.txt`), draftKey);
    for (const [f, text] of Object.entries(o.files ?? {})) fs.writeFileSync(path.join(wt, f), text);
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', `work ${draftKey}`]);
    await c.team.setTicketStatus(t.id, 'in_review', '', assignee, { what: 'Built it.', howTested: 'Tested by hand.', ...o.handin });
    return c.store.getTicket(t.id)!;
  };
  const sessionOf = (ticketId: number, role: string) =>
    c.store.listSessions(c.projectId).find((s) => s.ticketId === ticketId && s.role === role);
  const fakeOf = (sessionId: number) => c.opened.find((o) => (o as any).sessionId === sessionId || o.opts.cwd === c.store.getSession(sessionId)!.cwd)!;
  return { ...c, done, sessionOf, fakeOf };
}

const reviewer = (c: any, t: any) => {
  const s = c.sessionOf(t.id, 'reviewer');
  c.team.reviewerRan.add(`${t.id}:${c.store.getTicket(t.id).round}`); // as if the reviewer ran the app
  return { sessionId: s.id, character: s.character, role: 'reviewer' as const };
};
const qa = (c: any, t: any) => {
  const s = c.sessionOf(t.id, 'qa');
  const t2 = c.store.getTicket(t.id);
  const dir = path.join(c.home, 'evidence', String(t2.projectId), String(t2.id), `r${t2.round}-qa`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'qa-pass.png'), 'png');
  return { sessionId: s.id, character: s.character, role: 'qa' as const };
};

test('dev done pushes, opens a PR that closes the issue, and starts the reviewer', async () => {
  const c = await ghCrew();
  const t = await c.done();
  expect(c.github.called('pushBranch')).toEqual([{ method: 'pushBranch', args: [c.proj, t.branch] }]);
  const [pr] = c.github.called('createPr');
  expect(pr.args[1]).toMatchObject({ head: t.branch, base: 'main', title: 'Ticket a' });
  expect((pr.args[1] as any).body).toMatch(/## What changed\nBuilt it[\s\S]*## Acceptance criteria[\s\S]*- \[ \] works[\s\S]*Closes #\d+/);
  expect(t).toMatchObject({ status: 'in_review', pr: expect.any(Number) });
  const r = c.sessionOf(t.id, 'reviewer')!;
  expect(r).toMatchObject({ character: 'Lea', cwd: expect.stringMatching(/-review$/) });
  const ro = c.opened.at(-1)!.opts;
  expect(ro.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit']));
  expect(ro.sandbox!.filesystem!.denyWrite).toContain(t.worktree);
  expect(c.team.inbox(c.projectId)).toEqual([]);
});

test('review approval posts the verdict and starts QA in a detached worktree with Playwright', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'Clean and tested.' });
  expect(c.github.called('comment').at(-1)!.args).toEqual([c.proj, t.pr, '🔍 Review by Lea: ✅ approved\n\nClean and tested.']);
  expect(t.status).toBe('in_qa');
  expect(t.verdicts).toEqual([expect.objectContaining({ by: 'Lea', step: 'review', ok: true })]);
  const q = c.sessionOf(t.id, 'qa')!;
  expect(q.cwd).toMatch(/-qa$/);
  const qo = c.opened.at(-1)!.opts;
  expect(qo.cwd).toBe(q.cwd);
  expect(qo.mcpServers!.playwright).toMatchObject({ command: 'npx', args: expect.arrayContaining(['@playwright/mcp@0.0.86', '--isolated']) }); // this Mac has a browser
  expect(qo.allowedTools).toContain('mcp__playwright');
  expect(qo.env!.PORT).toBe(String(t.port! + 5));
  expect(git(q.cwd!, ['rev-parse', 'HEAD'])).toBe(git(t.worktree!, ['rev-parse', 'HEAD']));
});

test('QA approval makes the ticket ready and tells the user', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'All good.', scenarios: { passed: 5, total: 5 } });
  expect(c.github.called('comment').at(-1)!.args[2]).toMatch(/^🧪 QA by (Kai|Nora): ✅ approved \(5\/5 scenarios\)\n\nAll good\.$/);
  expect(t.status).toBe('ready_to_merge');
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({
    kind: 'review', text: expect.stringMatching(/^PR #\d+ "Ticket a" ready: built by Amine · reviewed by Lea ✅ · QA by (Kai|Nora) ✅ \(5\/5 scenarios\) · 1 file, \+1 −0/),
  })]);
});

test('changes needed goes back to the same dev with the notes', async () => {
  const c = await ghCrew();
  let t = await c.done();
  const dev = c.opened.find((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits')!;
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: 'Missing the empty-note case.' });
  expect(t).toMatchObject({ status: 'changes_needed', failures: 1 });
  expect(c.github.called('comment').at(-1)!.args[2]).toBe('🔍 Review by Lea: ❌ changes needed\n\nMissing the empty-note case.');
  const last = c.opened.filter((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits').at(-1)!;
  expect([...dev.send.mock.calls, ...last.send.mock.calls].flat().join('\n')).toMatch(/Review by Lea asked for changes: Missing the empty-note case\./);
});

test('second round force-pushes and reuses the PR', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: 'fix it' });
  fs.writeFileSync(path.join(t.worktree!, 'fix.txt'), 'fix');
  git(t.worktree!, ['add', '-A']);
  git(t.worktree!, ['commit', '-qm', 'fix']);
  await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Fixed.', howTested: 'checked' });
  expect(c.github.called('createPr')).toHaveLength(1);
  expect(c.github.called('pushBranch')).toHaveLength(2);
  expect(c.store.getTicket(t.id)!.status).toBe('in_review');
});

test('three failures block the ticket and alert', async () => {
  const c = await ghCrew();
  let t = await c.done();
  for (let i = 1; i <= 3; i++) {
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: `round ${i}` });
    if (i < 3) {
      fs.writeFileSync(path.join(t.worktree!, `r${i}.txt`), 'x');
      git(t.worktree!, ['add', '-A']);
      git(t.worktree!, ['commit', '-qm', `r${i}`]);
      await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'again', howTested: 'checked' });
      t = c.store.getTicket(t.id)!;
    }
  }
  expect(t).toMatchObject({ status: 'blocked', failures: 3 });
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({ kind: 'alert', text: expect.stringMatching(/failed review, design check or QA 3 times\. Last notes: round 3/) })]);
});

test('push or PR failure blocks the ticket with the error', async () => {
  const c = await ghCrew();
  c.github.failNext('createPr');
  const t = await c.done();
  expect(t).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/Couldn't push or open the PR: createPr failed/) });
});

test('review and QA start even when the dev limit is full', async () => {
  const c = await ghCrew();
  c.team.setMaxConcurrent(c.projectId, 1);
  const t = await c.done();
  expect(c.sessionOf(t.id, 'reviewer')).toBeDefined();
});

test('dev sessions on GitHub projects get the Playwright server', async () => {
  const c = await ghCrew();
  const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const dev = c.opened.find((o) => o.opts.cwd === c.store.getTicket(t.id)!.worktree)!;
  expect(dev.opts.mcpServers!.playwright).toBeDefined();
});

test('only the assigned reviewer, at the review step, can give a review verdict', async () => {
  const c = await ghCrew();
  const t = await c.done();
  await expect(c.team.pipeline.verdict(t.id, { sessionId: 999, character: 'Kai', role: 'qa' }, { ok: true, notes: '' }))
    .rejects.toThrow(/isn't waiting for QA/);
});

test('dev and QA run the real app on their own ports from their own folders', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.team.playbook.update(c.projectId, 'start', `node -e "require('http').createServer((q,s)=>s.end(process.cwd())).listen(process.env.PORT)"`, 'you', 'test');
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const q = c.sessionOf(t.id, 'qa')!;
  const base = { team: c.team, projectId: c.projectId, ticketId: t.id };
  const devUrl = (await c.team.startApp({ ...base, sessionId: 1, character: 'Amine', role: 'dev' })).url;
  const qaUrl = (await c.team.startApp({ ...base, sessionId: q.id, character: q.character, role: 'qa' })).url;
  try {
    expect(devUrl).toBe(`http://localhost:${t.port}`);
    expect(qaUrl).toBe(`http://localhost:${t.port! + 5}`);
    expect(fs.realpathSync(await (await fetch(devUrl)).text())).toBe(fs.realpathSync(t.worktree!));
    expect(fs.realpathSync(await (await fetch(qaUrl)).text())).toBe(fs.realpathSync(q.cwd!));
  } finally {
    c.apps.stopAll();
  }
});

async function readyAfter(c: Awaited<ReturnType<typeof ghCrew>>, t: { id: number }) {
  await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  return c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 2, total: 2 } });
}
const readyTicket = async (c: Awaited<ReturnType<typeof ghCrew>>) => readyAfter(c, await c.done());

test('merge merges the PR and closes out the ticket', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  const qaDir = c.sessionOf(t.id, 'qa')!.cwd!;
  const merged = await c.team.merge(t.id);
  expect(c.github.called('mergePr')).toEqual([{ method: 'mergePr', args: [c.proj, t.pr] }]);
  expect(merged).toMatchObject({ status: 'merged', worktree: null, port: null });
  expect(fs.existsSync(t.worktree!)).toBe(false);
  expect(fs.existsSync(qaDir)).toBe(false);
  expect(git(c.proj, ['branch', '--list', t.branch!])).toBe('');
  expect(c.team.inbox(c.projectId).filter((i) => i.kind === 'review')).toEqual([]);
});

test('startup poll closes out a PR merged while the app was closed', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  c.github.setPr(t.pr!, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll();
  expect(c.store.getTicket(t.id)!.status).toBe('merged');
});

test('merge of a conflicting PR sends the ticket back', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'CONFLICTING' });
  await expect(c.team.merge(t.id)).rejects.toThrow(/conflicts with main.*went back to Amine/s);
  expect(c.store.getTicket(t.id)!.status).toBe('changes_needed');
  expect(c.github.called('mergePr')).toEqual([]);
  const dev = c.opened.filter((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits');
  expect(dev.flatMap((o) => o.send.mock.calls.flat()).join('\n')).toMatch(/git rebase origin\/main/);
});

test('a PR closed without merging blocks the ticket', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  c.github.setPr(t.pr!, { state: 'CLOSED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll(c.projectId);
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/PR #\d+ was closed without merging/) });
});

test('close-out updates the local default branch', async () => {
  const c = await ghCrew();
  const origin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'origin-'));
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(c.proj, ['remote', 'add', 'origin', origin]);
  git(c.proj, ['push', '-q', 'origin', 'main']);
  const t = await readyTicket(c);
  git(c.proj, ['push', '-q', 'origin', `${t.branch}:main`]); // GitHub merged the PR into main
  c.github.setPr(t.pr!, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll(c.projectId);
  expect(fs.existsSync(path.join(c.proj, 'a.txt'))).toBe(true);
});

test('a reviewer or QA that stops without a verdict alerts the user with what it said', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const q = c.sessionOf(t.id, 'qa')!;
  const fake = c.opened.find((o) => o.opts.cwd === q.cwd)!;
  fake.opts.onEvent({ kind: 'assistant_text', text: "The browser couldn't start, so I have no verdict." });
  fake.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 0, outputTokens: 0 });
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({
    kind: 'alert', ticketId: t.id, sessionIds: [q.id],
    text: expect.stringMatching(/stopped without a verdict.*browser couldn't start/s),
  })]);
});

test('the browser server gets a short socket folder, and the personal Playwright plugin is off for crew agents', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const qo = c.opened.at(-1)!.opts;
  expect((qo.mcpServers!.playwright as any).env.PWTEST_SOCKETS_DIR).toMatch(/^\/tmp\/crewroom-pw-\d+$/);
  expect(qo.disallowedTools).toContain('mcp__plugin_playwright_playwright');
});

test('reviewer and QA cannot touch shared git data, and the hooks treat them as agents', async () => {
  const c = await ghCrew();
  let t = await c.done();
  const ro = c.opened.at(-1)!.opts; // reviewer
  const common = fs.realpathSync(path.join(c.proj, '.git'));
  expect(ro.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([`${common}/hooks`, `${common}/config`, `${common}/HEAD`, `${common}/refs`]));
  expect(ro.env!.CREWROOM_AGENT_BRANCH).toMatch(/^swarm\/none-/);
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const qo = c.opened.at(-1)!.opts; // QA
  expect(qo.env!.CREWROOM_AGENT_BRANCH).toMatch(/^swarm\/none-/);
  expect(qo.sandbox!.filesystem!.allowWrite).not.toContain(`${common}/refs/heads/swarm`);
  expect(qo.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([`${common}/refs`]));
});

test('abandon during QA stops every session and app, removes both copies and closes the PR', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const q = c.sessionOf(t.id, 'qa')!;
  const qaFake = c.opened.find((o) => o.opts.cwd === q.cwd)!;
  const stopped: string[] = [];
  const orig = c.apps.stop.bind(c.apps);
  c.apps.stop = (k: string) => { stopped.push(k); orig(k); };
  await c.team.abandonTicket(t.id);
  expect(qaFake.close).toHaveBeenCalled();
  expect(stopped).toEqual(expect.arrayContaining([`${t.id}-dev`, `${t.id}-qa`]));
  expect(fs.existsSync(q.cwd!)).toBe(false);
  expect(fs.existsSync(t.worktree!)).toBe(false);
  expect(c.github.called('closePr')).toEqual([{ method: 'closePr', args: [c.proj, t.pr, 'Abandoned in Crewroom.'] }]);
  expect(git(c.proj, ['worktree', 'list'])).not.toMatch(/-qa/);
});

async function blockAfterThree(c: Awaited<ReturnType<typeof ghCrew>>) {
  let t = await c.done();
  for (let i = 1; i <= 3; i++) {
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: `round ${i}` });
    if (i < 3) {
      fs.writeFileSync(path.join(t.worktree!, `r${i}.txt`), 'x');
      git(t.worktree!, ['add', '-A']);
      git(t.worktree!, ['commit', '-qm', `r${i}`]);
      await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'again', howTested: 'checked' });
      t = c.store.getTicket(t.id)!;
    }
  }
  return t;
}

test('a blocked ticket whose PR the user merged on GitHub is closed out', async () => {
  const c = await ghCrew();
  const t = await blockAfterThree(c);
  expect(t.status).toBe('blocked');
  c.github.setPr(t.pr!, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll(c.projectId);
  expect(c.store.getTicket(t.id)!.status).toBe('merged');
});

test('polling a closed PR blocks once, not on every check', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  c.github.setPr(t.pr!, { state: 'CLOSED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll(c.projectId);
  await c.team.pipeline.poll(c.projectId);
  expect(c.team.inbox(c.projectId).filter((i) => i.kind === 'alert')).toHaveLength(1);
});

test('retry after the failure limit starts the count again', async () => {
  const c = await ghCrew();
  const t = await blockAfterThree(c);
  c.team.retryTicket(t.id, 'Try a smaller change.');
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'in_progress', failures: 0 });
});

test('a closed PR is replaced by a new one on the next round', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  c.github.setPr(t.pr!, { state: 'CLOSED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll(c.projectId);
  c.team.retryTicket(t.id);
  fs.writeFileSync(path.join(t.worktree!, 'again.txt'), 'x');
  git(t.worktree!, ['add', '-A']);
  git(t.worktree!, ['commit', '-qm', 'again']);
  await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Second try.', howTested: 'checked' });
  const after = c.store.getTicket(t.id)!;
  expect(after.pr).not.toBe(t.pr);
  expect(after.status).toBe('in_review');
  expect(c.github.called('createPr')).toHaveLength(2);
});

test('a conflict fetches the latest main and has the dev rebase onto it, even when the project folder is on another branch', async () => {
  const c = await ghCrew();
  const origin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'origin-'));
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(c.proj, ['remote', 'add', 'origin', origin]);
  git(c.proj, ['push', '-q', 'origin', 'main']);
  const t = await readyTicket(c);
  const other = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'other-'));
  git(other, ['clone', '-q', origin, '.']);
  fs.writeFileSync(path.join(other, 'App.js'), 'changed on GitHub');
  git(other, ['commit', '-qam', 'gh change']);
  git(other, ['push', '-q', 'origin', 'main']);
  git(c.proj, ['checkout', '-q', '-b', 'my-feature']); // the user works on something else
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'CONFLICTING' });
  await expect(c.team.merge(t.id)).rejects.toThrow(/conflicts/);
  expect(git(c.proj, ['rev-parse', 'origin/main'])).toBe(git(other, ['rev-parse', 'HEAD']));
  const dev = c.opened.filter((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits');
  expect(dev.flatMap((o) => o.send.mock.calls.flat()).join('\n')).toMatch(/git rebase origin\/main/);
});

test('overlapping GitHub checks share one run', async () => {
  const c = await ghCrew();
  const t = await readyTicket(c);
  const before = c.github.called('prState').length;
  await Promise.all([c.team.pipeline.poll(), c.team.pipeline.poll(), c.team.pipeline.poll(c.projectId)]);
  expect(c.github.called('prState').length - before).toBe(1);
  expect(c.store.getTicket(t.id)!.status).toBe('ready_to_merge');
});

test('dev, reviewer and QA each get their own proof folder for the round', async () => {
  const c = await ghCrew();
  const outDir = (o: any) => { const a = o.opts.mcpServers.playwright.args as string[]; return a[a.indexOf('--output-dir') + 1]; };
  const [t0] = c.team.proposePlan(c.projectId, 0, [c.draft('p')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const dev = c.opened.find((o) => o.opts.cwd === c.store.getTicket(t0.id)!.worktree)!;
  const base = path.join(c.home, 'evidence', String(c.projectId), String(t0.id));
  expect(outDir(dev)).toBe(path.join(base, 'r1-dev'));
  expect(dev.opts.env!.CREWROOM_PROOF_DIR).toBe(path.join(base, 'r1-dev'));
  const t = await c.done('q');
  expect(outDir(c.opened.at(-1)!)).toMatch(/r\d+-review$/);
  await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  expect(outDir(c.opened.at(-1)!)).toMatch(/r\d+-qa$/);
});

describe('the dev proves it works', () => {
  const PROOF_TEXT = /Attach proof: take at least one screenshot/;
  async function started(o: { browser?: null } = {}) {
    const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }), ...o });
    c.team.playbook.update(c.projectId, 'start', 'npx expo start --web --port $PORT', 'you', 'test');
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', 'a']);
    const done = { what: 'Adds the × button.', howTested: 'Typed, tapped ×, list came back.' };
    const proof = (round: number) => {
      const d = path.join(c.home, 'evidence', String(c.projectId), String(t.id), `r${round}-dev`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'after.png'), 'png');
    };
    const sessionOf = (ticketId: number, role: string) => c.store.listSessions(c.projectId).find((s) => s.ticketId === ticketId && s.role === role);
    return { ...c, t, done, proof, sessionOf };
  }

  test('in_review is refused until the dev ran the app', async () => {
    const c = await started();
    c.proof(1);
    await expect(c.team.setTicketStatus(c.t.id, 'in_review', '', 'Amine', c.done)).rejects.toThrow('Run the app first (start_app) and try your change in the browser.');
  });

  test('in_review is refused without a screenshot', async () => {
    const c = await started();
    c.store.updateTicket(c.t.id, { appRound: 1 });
    await expect(c.team.setTicketStatus(c.t.id, 'in_review', '', 'Amine', c.done)).rejects.toThrow(PROOF_TEXT);
  });

  test('on GitHub, in_review needs what changed and how it was tested', async () => {
    const c = await started();
    c.store.updateTicket(c.t.id, { appRound: 1 });
    c.proof(1);
    await expect(c.team.setTicketStatus(c.t.id, 'in_review', 'done', 'Amine')).rejects.toThrow(/what changed \(what\) and how you tested it \(how_tested\)/);
  });

  test('with an app run and a screenshot the PR shows What changed, How I tested and the proof', async () => {
    const c = await started();
    c.store.updateTicket(c.t.id, { appRound: 1 });
    c.proof(1);
    const t = await c.team.setTicketStatus(c.t.id, 'in_review', '', 'Amine', c.done);
    const body = (c.github.called('createPr')[0].args[1] as any).body as string;
    expect(body).toMatch(/^## What changed\nAdds the × button\.\n\n## How I tested\nTyped, tapped ×, list came back\.\n\n## Proof\n`after\.png` \(in Crewroom\)\n\n## Acceptance criteria\n- \[ \] works\n\nCloses #\d+$/);
    expect(t).toMatchObject({ status: 'in_review', round: 1 });
  });

  test('proof from an earlier round doesn\'t count', async () => {
    const c = await started();
    c.store.updateTicket(c.t.id, { appRound: 1 });
    c.proof(1);
    let t = await c.team.setTicketStatus(c.t.id, 'in_review', '', 'Amine', c.done);
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: 'fix x' });
    fs.writeFileSync(path.join(t.worktree!, 'b.txt'), 'b');
    git(t.worktree!, ['add', '-A']);
    git(t.worktree!, ['commit', '-qm', 'b']);
    await expect(c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', c.done)).rejects.toThrow('Run the app first');
    c.store.updateTicket(t.id, { appRound: 2 });
    await expect(c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', c.done)).rejects.toThrow(PROOF_TEXT);
    c.proof(2);
    await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', c.done);
    expect(c.github.called('editPr')).toHaveLength(1);
  });

  test('no browser: no proof gate', async () => {
    const c = await started({ browser: null });
    const t = await c.team.setTicketStatus(c.t.id, 'in_review', '', 'Amine', c.done);
    expect(t.status).toBe('in_review');
  });

  test('starting the app as the dev counts for this round', async () => {
    const c = await started();
    c.team.playbook.update(c.projectId, 'start', `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)"`, 'you', 'test');
    await c.team.startApp({ team: c.team, sessionId: 1, character: 'Amine', role: 'dev', projectId: c.projectId, ticketId: c.t.id });
    c.apps.stopAll();
    expect(c.store.getTicket(c.t.id)!.appRound).toBe(1);
  });
});

describe('a real review', () => {
  const findings = (sev: string[]) => sev.map((severity, i) => ({ severity: severity as any, file: 'App.js', line: 10 + i, text: `issue ${i}` }));

  test('the reviewer gets its own copy and can run the app', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const r = c.sessionOf(t.id, 'reviewer')!;
    expect(fs.existsSync(path.join(r.cwd!, 'a.txt'))).toBe(true);
    expect(git(r.cwd!, ['rev-parse', 'HEAD'])).toBe(git(t.worktree!, ['rev-parse', 'HEAD']));
    const ro = c.opened.at(-1)!.opts;
    const common = fs.realpathSync(path.join(c.proj, '.git'));
    expect(ro.sandbox!.filesystem!.allowWrite).toContain(r.cwd);
    expect(ro.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([t.worktree, `${common}/refs`, `${common}/hooks`]));
    c.team.playbook.update(c.projectId, 'start', `node -e "require('http').createServer((q,s)=>s.end(process.cwd())).listen(process.env.PORT)"`, 'you', 'test');
    const url = (await c.team.startApp({ team: c.team, sessionId: r.id, character: 'Lea', role: 'reviewer', projectId: c.projectId, ticketId: t.id })).url;
    try {
      expect(url).toBe(`http://localhost:${t.port! + 7}`);
      expect(fs.realpathSync(await (await fetch(url)).text())).toBe(fs.realpathSync(r.cwd!));
    } finally { c.apps.stopAll(); }
  });

  test('a review with a blocking finding sends work back; nits alone approve', async () => {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Small and clean.', findings: findings(['nit', 'should_fix']) });
    expect(t.status).toBe('in_qa');
    const c2 = await ghCrew();
    let t2 = await c2.done();
    t2 = await c2.team.pipeline.verdict(t2.id, reviewer(c2, t2), { summary: 'Breaks empty notes.', findings: findings(['blocking']) });
    expect(t2.status).toBe('changes_needed');
  });

  test('the review body follows the format, and findings with a line become line comments', async () => {
    const c = await ghCrew();
    const t = await c.done();
    await c.team.pipeline.verdict(t.id, reviewer(c, t), {
      summary: 'Looks good, one thing before merge.',
      findings: [
        { severity: 'blocking', file: 'App.js', line: 42, text: 'Empty query still shows ×; check trim().' },
        { severity: 'nit', text: 'Name the handler onClearSearch.' },
      ],
      questions: ['Should Reminders get the same button?'],
    });
    const [call] = c.github.called('review');
    const [, repo, pr, r] = call.args as [string, string, number, { body: string; comments: unknown[] }];
    expect([repo, pr]).toEqual(['me/notes', t.pr]);
    expect(r.body).toBe([
      '🔍 Review by Lea: ❌ changes needed',
      'Looks good, one thing before merge.',
      '',
      '**Blocking** · App.js:42 — Empty query still shows ×; check trim().',
      '**Nit** — Name the handler onClearSearch.',
      '',
      '**Questions**',
      '- Should Reminders get the same button?',
    ].join('\n'));
    expect(r.comments).toEqual([{ path: 'App.js', line: 42, body: '**Blocking**: Empty query still shows ×; check trim().' }]);
    expect(c.github.called('comment')).toEqual([]);
  });

  test('review falls back to a plain comment when line comments are rejected', async () => {
    const c = await ghCrew();
    const t = await c.done();
    c.github.failNext('review');
    await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'One issue.', findings: findings(['should_fix']) });
    expect(c.github.called('comment').at(-1)!.args[2]).toMatch(/^🔍 Review by Lea: ✅ approved\nOne issue\.\n\n\*\*Should fix\*\* · App\.js:10 — issue 0/);
  });
});

describe('QA reports', () => {
  async function inQa() {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Fine.', findings: [] });
    return { c, t };
  }
  const results = [
    { name: 'Empty search shows no ×', ok: true },
    { name: 'Tap × clears the field', ok: false, steps: 'Type "zz", tap ×', expected: 'field empty, full list', actual: 'field empty, list stays filtered' },
  ];

  test('QA without a screenshot is refused', async () => {
    const { c, t } = await inQa();
    c.team.playbook.update(c.projectId, 'start', 'npx expo start --web --port $PORT', 'you', 'test');
    const s = c.sessionOf(t.id, 'qa')!;
    await expect(c.team.pipeline.verdict(t.id, { sessionId: s.id, character: s.character, role: 'qa' }, { summary: 'x', results: [] }))
      .rejects.toThrow('Attach proof: screenshots of key passes and every failure, with browser_take_screenshot (no filename).');
  });

  test('QA comment lists failures with steps, passes in one line each, skipped with reasons, and proof', async () => {
    const { c, t } = await inQa();
    await c.team.pipeline.verdict(t.id, qa(c, t), { summary: 'Clearing works, the list does not refresh.', results, skipped: [{ name: 'Reload', reason: 'no data to persist' }] });
    const body = c.github.called('comment').at(-1)!.args[2] as string;
    expect(body).toBe([
      '🧪 QA by ' + c.sessionOf(t.id, 'qa')!.character + ': ❌ changes needed (1/2 scenarios)',
      'Clearing works, the list does not refresh.',
      '',
      '**Failed**',
      '- Tap × clears the field — Type "zz", tap × → expected field empty, full list / got field empty, list stays filtered',
      '',
      '**Passed**',
      '- Empty search shows no ×',
      '',
      '**Skipped**',
      '- Reload — no data to persist',
      '',
      '**Proof**',
      '`qa-pass.png` (in Crewroom)',
    ].join('\n'));
  });

  test('any failed scenario means changes needed; all passing approves with counts', async () => {
    const { c, t } = await inQa();
    const after = await c.team.pipeline.verdict(t.id, qa(c, t), { summary: 'x', results });
    expect(after).toMatchObject({ status: 'changes_needed', round: 2 });
    const { c: c2, t: t2 } = await inQa();
    const ok = await c2.team.pipeline.verdict(t2.id, qa(c2, t2), { summary: 'All good.', results: [results[0]] });
    expect(ok.status).toBe('ready_to_merge');
    expect(ok.verdicts.at(-1)).toMatchObject({ ok: true, scenarios: { passed: 1, total: 1 }, results: [results[0]] });
  });
});

test('a reviewer must run the app before reviewing, when the project can run it', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.team.playbook.update(c.projectId, 'start', `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)"`, 'you', 'test');
  const r = reviewer(c, t);
  c.team.reviewerRan.clear();
  await expect(c.team.pipeline.verdict(t.id, r, { summary: 'Fine.', findings: [] })).rejects.toThrow('Run the app first (start_app) and look at the change, then review.');
  await c.team.startApp({ team: c.team, sessionId: r.sessionId, character: 'Lea', role: 'reviewer', projectId: c.projectId, ticketId: t.id });
  c.apps.stopAll();
  t = await c.team.pipeline.verdict(t.id, r, { summary: 'Fine.', findings: [] });
  expect(t.status).toBe('in_qa');
});

describe('review fixes', () => {
  test('a screenshot saved with a file name in the worktree still counts as proof, and leaves the worktree clean', async () => {
    const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }) });
    c.team.playbook.update(c.projectId, 'start', 'npx expo start --web --port $PORT', 'you', 'test');
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', 'a']);
    fs.writeFileSync(path.join(wt, 'home.png'), 'png'); // browser_take_screenshot({ filename: 'home.png' })
    c.store.updateTicket(t.id, { appRound: 1 });
    const after = await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'x', howTested: 'y' });
    expect(after.status).toBe('in_review');
    expect(fs.existsSync(path.join(wt, 'home.png'))).toBe(false);
    expect(fs.existsSync(path.join(c.home, 'evidence', String(c.projectId), String(t.id), 'r1-dev', 'home.png'))).toBe(true);
  });

  test('QA is not asked for proof when the project has no app command', async () => {
    const c = await ghCrew(); // no app command, browser present
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
    const s = c.sessionOf(t.id, 'qa')!;
    const after = await c.team.pipeline.verdict(t.id, { sessionId: s.id, character: s.character, role: 'qa' }, { summary: 'Code checks only.', results: [{ name: 'reads fine', ok: true }] });
    expect(after.status).toBe('ready_to_merge');
  });

  test('a reviewer session from before Stage 3.5 resumes read-only, never with the dev\'s setup', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const old = c.mgr.start({ projectId: c.projectId, character: 'Lea', role: 'reviewer', ticketId: t.id, cwd: t.worktree!, prompt: 'old review', title: 'old' });
    const o = c.opened.at(-1)!.opts;
    expect(o.sandbox!.filesystem!.denyWrite).toContain(t.worktree);
    expect(o.sandbox!.filesystem!.allowWrite).not.toContain(t.worktree);
    expect(o.env!.CREWROOM_AGENT_BRANCH).toMatch(/^swarm\/none-/);
    expect(o.permissionMode).toBe('default');
    expect(old.role).toBe('reviewer');
  });

  test('the reviewer sandbox also denies the dev\'s worktree admin folder and git objects', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const ro = c.opened.at(-1)!.opts;
    const common = fs.realpathSync(path.join(c.proj, '.git'));
    const devAdmin = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], { cwd: t.worktree! }).toString().trim();
    expect(ro.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([devAdmin, `${common}/objects`]));
  });

  test('crew agents cannot run arbitrary code through the browser, and use their own npm cache and browser folder', async () => {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
    const dev = c.opened.find((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits')!.opts;
    const qaO = c.opened.at(-1)!.opts;
    for (const o of [dev, qaO]) {
      expect(o.disallowedTools).toContain('mcp__playwright__browser_run_code_unsafe');
      expect(o.env!.npm_config_cache).toBe(path.join(c.home, 'agent-cache', 'npm'));
      expect(o.env!.PLAYWRIGHT_BROWSERS_PATH).toBe(path.join(c.home, 'agent-cache', 'ms-playwright'));
      expect(o.sandbox!.filesystem!.allowWrite).not.toContain('~/.npm');
      expect(o.sandbox!.filesystem!.allowWrite).toContain(path.join(c.home, 'agent-cache'));
    }
  });
});

describe('the crew learns at merge', () => {
  const learned = JSON.stringify({ ops: [{ op: 'add', scope: 'project', kind: 'convention', text: 'Settings rows use C.muted' }] });

  test('a merged ticket teaches the crew, once', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const work = c.store.listSessions(c.projectId).find((s) => s.ticketId === t.id && s.role === 'dev')!;
    await c.team.userMessage(c.projectId, 'Amine', 'Please keep it to one file.', 'nudge', { sessionId: work.id });
    c.complete.mockResolvedValue(learned);
    await c.team.pipeline.closeOut(t.id);
    await c.team.pipeline.closeOut(t.id);
    await vi.waitFor(() => expect(c.team.memory.listNotes({ projectId: c.projectId })).toHaveLength(1));
    const notes = c.complete.mock.calls.filter(([p]) => !p.startsWith('Summarize'));
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toContain('Please keep it to one file.');
    expect(c.team.memory.listNotes({ projectId: c.projectId })[0].ticketId).toBe(t.id);
    expect(c.store.openInbox(c.projectId).map((i) => [i.kind, i.text])).toContainEqual(['memory', `The crew learned 1 thing from #${t.id}: Ticket a`]);
  });

  test('a PR merged on GitHub gets its summary for the chief', async () => {
    const c = await ghCrew();
    const t = await c.done();
    c.complete.mockImplementation(async (p: string) => (p.startsWith('Summarize') ? 'Built ticket a.' : '{"ops":[]}'));
    await c.team.pipeline.closeOut(t.id);
    await vi.waitFor(() => expect(c.team.memory.getSummary(c.projectId, 'ticket', String(t.id))?.text).toBe('Built ticket a.'));
  });

  test('learning failing never affects the merge', async () => {
    const c = await ghCrew();
    const t = await c.done();
    c.complete.mockRejectedValue(new Error('rate limited'));
    const done = await c.team.pipeline.closeOut(t.id);
    expect(done.status).toBe('merged');
    await vi.waitFor(() => expect(c.complete).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(c.store.openInbox(c.projectId).some((i) => i.kind === 'memory')).toBe(false);
  });

  test('a local merge teaches the crew too', async () => {
    const c = await crew();
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', 'a']);
    await c.team.setTicketStatus(t.id, 'in_review', 'done', 'Amine');
    c.complete.mockResolvedValue(learned);
    await c.team.merge(t.id);
    await vi.waitFor(() => expect(c.team.memory.listNotes({ projectId: c.projectId })).toHaveLength(1));
  });
});

test("an approval with checks the reviewer or QA couldn't run says so on the PR, and once on Ready to merge", async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Small, clean setup.', findings: [], unverified: ['npm run test:e2e: the browser would not start'] });
  expect(t.status).toBe('in_qa');
  expect((c.github.called('review').at(-1)!.args[3] as any).body).toContain("**Couldn't verify**\n- npm run test:e2e: the browser would not start");
  expect(t.verdicts.at(-1)).toMatchObject({ step: 'review', ok: true, unverified: ['npm run test:e2e: the browser would not start'] });
  // No separate alert: the Ready to merge item says it, where the user decides.
  expect(c.team.inbox(c.projectId).filter((i) => /couldn't verify/.test(i.text))).toEqual([]);
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { results: [{ name: 'opens', ok: true }], summary: 'ok', unverified: ['offline mode: no way to cut the network'] });
  expect(c.github.called('comment').at(-1)!.args[2]).toContain("**Couldn't verify**\n- offline mode: no way to cut the network");
  // Ready to merge lists everything nobody could verify, from the review and from QA.
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({ kind: 'review',
    text: expect.stringMatching(/⚠ couldn't verify: npm run test:e2e: the browser would not start \(Lea\); offline mode: no way to cut the network \((Kai|Nora)\)/) })]);
});

test("review and QA copies get the dev's own dependencies, refreshed every round", async () => {
  const c = await ghCrew();
  fs.mkdirSync(path.join(c.proj, 'node_modules', 'old-dep'), { recursive: true }); // the main checkout: before this ticket
  const [t0] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const wt = c.store.getTicket(t0.id)!.worktree!;
  fs.appendFileSync(path.join(c.proj, '.git', 'info', 'exclude'), '\n/node_modules\n'); // as a real project ignores it
  const dep = (dir: string, name: string) => fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'));
  const add = (name: string) => { fs.mkdirSync(path.join(wt, 'node_modules', name), { recursive: true }); fs.writeFileSync(path.join(wt, 'node_modules', name, 'package.json'), '{}'); };
  add('@playwright/test'); // the ticket adds a dependency
  const commit = (f: string) => { fs.writeFileSync(path.join(wt, f), f); git(wt, ['add', f]); git(wt, ['commit', '-qm', f]); };
  commit('a.txt');
  let t = await c.team.setTicketStatus(t0.id, 'in_review', '', 'Amine', { what: 'Built it.', howTested: 'By hand.' }).then(() => c.store.getTicket(t0.id)!);
  const review = c.sessionOf(t.id, 'reviewer')!.cwd!;
  expect(dep(review, '@playwright/test')).toBe(true);
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Needs one more.', findings: [{ severity: 'blocking', text: 'x' }] });
  add('zod-extra'); // round 2 adds another
  commit('b.txt');
  await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Fixed.', howTested: 'By hand.' });
  expect(dep(review, 'zod-extra')).toBe(true);
  t = await c.team.pipeline.verdict(t.id, reviewer(c, c.store.getTicket(t.id)), { summary: 'ok', findings: [] });
  const qaCopy = c.sessionOf(t.id, 'qa')!.cwd!;
  expect(dep(qaCopy, '@playwright/test') && dep(qaCopy, 'zod-extra')).toBe(true);
});

test("errors the app logged during QA are on the QA comment and the ready line, whatever QA concluded", async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
  const q = qa(c, t);
  const dir = path.join(c.home, 'evidence', String(t.projectId), String(t.id), `r${t.round}-qa`);
  fs.writeFileSync(path.join(dir, 'console-1.log'), "[ 95ms] TypeError: Cannot read properties of undefined (reading '0')\n");
  t = await c.team.pipeline.verdict(t.id, q, { results: [{ name: 'opens', ok: true }], summary: 'All good.' });
  expect(c.github.called('comment').at(-1)!.args[2]).toContain("**Errors in the app's console during QA**\n- `TypeError: Cannot read properties of undefined (reading '0')`");
  expect(t.verdicts.at(-1)!.consoleErrors).toEqual([{ errors: ["TypeError: Cannot read properties of undefined (reading '0')"], after: [] }]);
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({ kind: 'review', text: expect.stringContaining("⚠ the app logged errors during QA: TypeError: Cannot read properties of undefined (reading '0')") })]);
});

describe('console errors: review fixes', () => {
  const crash = "[ 95ms] TypeError: Cannot read properties of undefined (reading '0')\n";
  const qaDir = (c: any, t: any) => path.join(c.home, 'evidence', String(t.projectId), String(t.id), `r${t.round}-qa`);

  test('they are reported even when QA answers in the short form', async () => {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
    const q = qa(c, t);
    fs.writeFileSync(path.join(qaDir(c, t), 'console-1.log'), crash);
    t = await c.team.pipeline.verdict(t.id, q, { ok: true, notes: 'fine' });
    expect(c.github.called('comment').at(-1)!.args[2]).toContain("Errors in the app's console during QA");
    expect(t.verdicts.at(-1)!.consoleErrors).toHaveLength(1);
  });

  test('when QA fails, the dev hears about them too', async () => {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
    const q = qa(c, t);
    fs.writeFileSync(path.join(qaDir(c, t), 'console-1.log'), crash);
    t = await c.team.pipeline.verdict(t.id, q, { results: [{ name: 'x', ok: false }], summary: 'one fails' });
    expect(t.notes).toContain("TypeError: Cannot read properties of undefined (reading '0')");
  });
});


test('console errors carry the steps QA took just before them, on the PR, for the dev and in the Inbox', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'ok', findings: [] });
  const q = qa(c, t);
  const dir = path.join(c.home, 'evidence', String(t.projectId), String(t.id), `r${t.round}-qa`);
  fs.writeFileSync(path.join(dir, 'console-2026-11-23T15-06-16-796Z.log'), "[ 95ms] TypeError: Cannot read properties of undefined (reading '0')\n");
  c.store.appendEvent(q.sessionId, { kind: 'tool_call', toolUseId: 'e', name: 'mcp__playwright__browser_evaluate', input: { function: "() => localStorage.setItem('@morrow/notes-v2', '[{\"id\":\"h\"}]')" } } as any);
  c.store.appendEvent(q.sessionId, { kind: 'tool_call', toolUseId: 'n', name: 'mcp__playwright__browser_navigate', input: { url: 'http://localhost:4105' } } as any);
  c.store.appendEvent(q.sessionId, { kind: 'tool_result', toolUseId: 'n', isError: false, text: 'New console entries: ../console-2026-11-23T15-06-16-796Z.log#L1-L3' } as any);
  const steps = `Right after ${q.character}: 1) ran in the page: () => localStorage.setItem('@morrow/notes-v2', '[{"id":"h"}]') 2) opened http://localhost:4105`;
  t = await c.team.pipeline.verdict(t.id, q, { results: [{ name: 'x', ok: false }], summary: 'one fails' });
  expect(c.github.called('comment').at(-1)!.args[2]).toContain(
    `- \`TypeError: Cannot read properties of undefined (reading '0')\`\n  Right after ${q.character}: 1) \`ran in the page: () => localStorage.setItem('@morrow/notes-v2', '[{"id":"h"}]')\` 2) \`opened http://localhost:4105\``);
  expect(t.notes).toContain(steps);
});

test('the reviewer ticks each acceptance criterion; an unmet one sends the ticket back', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Close.', findings: [], criteria: [{ criterion: 'works', met: false, proof: 'an empty note crashes' }] });
  expect(t.status).toBe('changes_needed');
  expect(t.notes).toMatch(/Not met: works — an empty note crashes/);
});

test('met criteria are kept on the verdict and listed on the PR with their proof', async () => {
  const c = await ghCrew();
  let t = await c.done();
  const criteria = [{ criterion: 'works', met: true, proof: 'notes.test.ts: empty note case' }];
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Good.', findings: [], criteria });
  expect(t.status).toBe('in_qa');
  expect(t.verdicts[0].criteria).toEqual(criteria);
  expect((c.github.called('review').at(-1)!.args[3] as any).body).toMatch(/\*\*Acceptance criteria\*\*\n- ✅ works — notes\.test\.ts: empty note case/);
});

test('a change over 400 lines is flagged on the ready card and the reviewer is asked if it should have been split; lockfiles do not count', async () => {
  const c = await ghCrew();
  const big = Array.from({ length: 450 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const t = await c.done('a', 'Amine', { files: { 'big.js': big, 'package-lock.json': big + big } });
  expect(c.store.getTicket(t.id)!.size).toEqual({ files: 2, added: 451, removed: 0 });
  const first = c.store.listEvents(c.sessionOf(t.id, 'reviewer')!.id).find((e: any) => e.event.kind === 'user_text') as any;
  expect(first.event.text).toMatch(/451 changed lines[\s\S]*should have been split/);
  let r = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  r = await c.team.pipeline.verdict(t.id, qa(c, r), { ok: true, notes: 'ok', scenarios: { passed: 1, total: 1 } });
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toMatch(/⚠ large change: 2 files, \+451 −0/);
});

test('the dev says why, what to check and what was decided: on the PR, on the ready card, and kept as decisions when merged', async () => {
  const c = await ghCrew();
  let t = await c.done('a', 'Amine', { handin: { why: 'Users lost drafts.', check: 'Open an empty note.', decisions: ['Drafts stay in localStorage, not on the server'] } });
  expect((c.github.called('createPr')[0].args[1] as any).body).toMatch(/## Why\nUsers lost drafts\.[\s\S]*## What to check\nOpen an empty note\.[\s\S]*## Decisions\n- Drafts stay in localStorage, not on the server/);
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 1, total: 1 } });
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toMatch(/check: Open an empty note\./);
  await c.team.merge(t.id);
  // The note writer sees them as already known, so it doesn't write them a second time.
  await vi.waitFor(() => expect(c.complete).toHaveBeenCalled());
  expect(c.complete.mock.calls.filter(([p]) => !p.startsWith('Summarize')).at(-1)![0]).toContain('Drafts stay in localStorage, not on the server');
  expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'project' })).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'decision', text: 'Drafts stay in localStorage, not on the server', ticketId: t.id, author: 'Amine' }),
  ]));
});

test('the same-model warning shows only when the reviewer ran on the same tool and model as the dev', async () => {
  for (const other of [false, true]) {
    const c = await ghCrew();
    let t = await c.done();
    const r = reviewer(c, t);
    if (other) c.store.db.prepare("UPDATE sessions SET provider = 'codex' WHERE id = ?").run(r.sessionId);
    t = await c.team.pipeline.verdict(t.id, r, { ok: true, notes: 'ok' });
    await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 1, total: 1 } });
    const text = c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text;
    if (other) expect(text).not.toContain('same model');
    else expect(text).toContain('⚠ reviewed on the same model as the dev: another provider would catch different mistakes');
  }
});

test("a criterion the reviewer can't check is not a failure: it goes to couldn't verify", async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { summary: 'Good.', findings: [], criteria: [{ criterion: 'works', met: 'unverified', proof: 'only visible on a phone: QA checks it' }] });
  expect(t.status).toBe('in_qa');
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 1, total: 1 } });
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toMatch(/⚠ couldn't verify: works: only visible on a phone: QA checks it \(Lea\)/);
});

test('the size is measured from where the branch left the remote main, not a stale local main', async () => {
  const c = await ghCrew();
  const [t0] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Amine')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const wt = c.store.getTicket(t0.id)!.worktree!;
  // origin/main moved on (others merged 300 lines), and the dev rebased onto it; local main stayed behind.
  git(wt, ['switch', '-q', '-c', 'tmp-origin']);
  fs.writeFileSync(path.join(wt, 'others.js'), 'x\n'.repeat(300));
  git(wt, ['add', '-A']); git(wt, ['commit', '-qm', 'others']);
  git(wt, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(wt, ['switch', '-q', c.store.getTicket(t0.id)!.branch!]);
  git(wt, ['rebase', '-q', 'origin/main']);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
  git(wt, ['add', '-A']); git(wt, ['commit', '-qm', 'mine']);
  await c.team.setTicketStatus(t0.id, 'in_review', '', 'Amine', { what: 'Built it.', howTested: 'By hand.' });
  expect(c.store.getTicket(t0.id)!.size).toEqual({ files: 1, added: 1, removed: 0 });
});

test("nothing of the hand-in is kept while the dev's work is refused", async () => {
  const c = await ghCrew();
  const [t0] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Amine')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const wt = c.store.getTicket(t0.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
  git(wt, ['add', '-A']); git(wt, ['commit', '-qm', 'mine']);
  await expect(c.team.setTicketStatus(t0.id, 'in_review', '', 'Amine', { what: '', howTested: '' })).rejects.toThrow(/say what changed/);
  expect(c.store.getTicket(t0.id)).toMatchObject({ size: null, handin: null });
});

test("a new ticket starts from GitHub's latest main, even when the project folder's main is behind", async () => {
  const c = await ghCrew();
  const origin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'origin-'));
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(c.proj, ['remote', 'add', 'origin', origin]);
  git(c.proj, ['push', '-q', 'origin', 'main']);
  const other = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'other-'));
  git(other, ['clone', '-q', origin, '.']);
  fs.writeFileSync(path.join(other, 'merged.txt'), 'merged on GitHub');
  git(other, ['add', '.']);
  git(other, ['commit', '-qm', 'merged PR']);
  git(other, ['push', '-q', 'origin', 'main']);
  const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const wt = c.store.getTicket(t.id)!.worktree!;
  expect(fs.existsSync(path.join(wt, 'merged.txt'))).toBe(true);
});

describe('a step that never started because Crewroom closed mid-handoff starts when it opens', () => {
  test('a hand-in saved as in review with no reviewer: the review starts', async () => {
    const c = await ghCrew();
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Amine')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    c.store.updateTicket(t.id, { status: 'in_review', pr: 7, reviewer: 'Lea', qa: 'Kai' }); // closed before startReview ran
    await c.team.pipeline.restartStalled();
    expect(c.sessionOf(t.id, 'reviewer')).toMatchObject({ character: 'Lea' });
    expect(c.store.openInbox(c.projectId).find((i: any) => i.kind === 'resumed')!.text).toMatch(/Started the next step that didn't start before Crewroom closed: review of #\d+ by Lea\./);
  });

  test('a review that passed but QA never started: QA starts', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const ok = { by: 'Lea', step: 'review', ok: true, notes: 'ok', at: Date.now() + 1000 };
    c.store.updateTicket(t.id, { verdicts: [ok as any] }); // the verdict saved, then Crewroom closed
    await c.team.pipeline.restartStalled();
    expect(c.store.getTicket(t.id)!.status).toBe('in_qa');
    expect(c.sessionOf(t.id, 'qa')).toBeTruthy();
  });

  test('QA saved with no QA session after the review: QA starts again', async () => {
    const c = await ghCrew();
    let t = await c.done();
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
    const before = c.store.listSessions(c.projectId).filter((s: any) => s.role === 'qa').length;
    c.store.updateTicket(t.id, { verdicts: t.verdicts.map((v: any) => ({ ...v, at: Date.now() + 1000 })) }); // QA's session predates the step
    await c.team.pipeline.restartStalled();
    expect(c.store.listSessions(c.projectId).filter((s: any) => s.role === 'qa').length).toBe(before + 1);
  });

  test('a re-review in progress after an earlier passing review is left alone', async () => {
    const c = await ghCrew();
    const t = await c.done();
    c.store.updateTicket(t.id, { verdicts: [{ by: 'Lea', step: 'review', ok: true, notes: 'ok', at: Date.now() - 60_000 } as any] });
    await c.team.pipeline.restartStalled(); // the reviewer started after that verdict: its review is the current step
    expect(c.store.getTicket(t.id)!.status).toBe('in_review');
    expect(c.sessionOf(t.id, 'qa')).toBeUndefined();
  });

  test('a design check that passed but QA never started: QA starts', async () => {
    const c = await ghCrew({ designer: true });
    const t = await c.done();
    const ok = { by: 'Maya', step: 'design', ok: true, notes: 'ok', at: Date.now() + 1000 };
    c.store.updateTicket(t.id, { status: 'in_design_check', designer: 'Maya', needsDesign: true, verdicts: [ok as any] });
    await c.team.pipeline.restartStalled();
    expect(c.store.getTicket(t.id)!.status).toBe('in_qa');
  });

  test('nothing restarts when "resume on open" is off', async () => {
    const c = await ghCrew();
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Amine')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    c.store.updateTicket(t.id, { status: 'in_review', pr: 7, reviewer: 'Lea', qa: 'Kai' });
    c.store.setSetting('resumeOnOpen', 'false');
    await c.team.pipeline.restartStalled();
    expect(c.sessionOf(t.id, 'reviewer')).toBeUndefined();
  });

  test('a step whose agent is there is left alone', async () => {
    const c = await ghCrew();
    const t = await c.done();
    const n = c.store.listSessions(c.projectId).length;
    await c.team.pipeline.restartStalled();
    expect(c.store.listSessions(c.projectId).length).toBe(n);
    expect(c.store.openInbox(c.projectId).some((i: any) => i.kind === 'resumed')).toBe(false);
    expect(c.store.getTicket(t.id)!.status).toBe('in_review');
  });
});

test("Crewroom's own checks reach the PR and the reviewer", async () => {
  const c = await ghCrew();
  const t = await c.done('a', 'Amine', { files: { 'package.json': JSON.stringify({ scripts: { typecheck: 'true', test: 'true' } }) } });
  expect(t.handin?.checks).toBe('typecheck and test passed');
  expect((c.github.called('createPr')[0].args[1] as any).body).toContain('## Checked by Crewroom\ntypecheck and test passed');
  const r = c.sessionOf(t.id, 'reviewer')!;
  expect(JSON.stringify(c.fakeOf(r.id).send.mock.calls)).toContain('Crewroom already ran the project\'s checks on this branch: typecheck and test passed');
}, 60000);

const RUN = 'https://github.com/me/notes/actions/runs/7/job/9';
const devSaid = (c: any, t: any) => c.opened.filter((o: any) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits').flatMap((o: any) => o.send.mock.calls.flat()).join('\n');

test('a failing check on the PR sends the ticket back to its dev with the log, instead of starting QA', async () => {
  const c = await ghCrew();
  let t = await c.done();
  const checks = [{ name: 'test', state: 'fail' as const, link: RUN }, { name: 'lint', state: 'pass' as const, link: null }];
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks });
  c.github.logs.set(RUN, 'AssertionError: expected 2 to be 3');
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  expect(t).toMatchObject({ status: 'changes_needed', round: 2, failures: 1 });
  expect(c.sessionOf(t.id, 'qa')).toBeUndefined();
  expect(t.verdicts.at(-1)).toMatchObject({ by: 'CI', step: 'checks', ok: false, notes: expect.stringContaining('test') });
  expect(t.parts[0].checks).toEqual(checks);
  const said = devSaid(c, t);
  expect(said).toContain(`The check "test" is failing on PR #${t.pr}`);
  expect(said).toContain('AssertionError: expected 2 to be 3');
  expect(said).toMatch(/call update_ticket with blocked/);
  expect(said).not.toContain('lint');

  // The fix is a new commit: what GitHub said about the old one is forgotten.
  fs.writeFileSync(path.join(t.worktree!, 'fix.txt'), 'fix');
  git(t.worktree!, ['add', '-A']);
  git(t.worktree!, ['commit', '-qm', 'fix the test']);
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE' });
  await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Fixed the test.', howTested: 'Ran it.' });
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'in_review', parts: [expect.objectContaining({ checks: null })] });
});

test('checks still running do not hold a ticket: it is ready and says so. One that then fails sends it back', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'pending', link: RUN }, { name: 'lint', state: 'pass', link: null }] });
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 2, total: 2 } });
  expect(t.status).toBe('ready_to_merge');
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toContain('⏳ checks still running: test');
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'fail', link: RUN }, { name: 'lint', state: 'pass', link: null }] });
  await c.team.pipeline.poll();
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'changes_needed', round: 2 });
  expect(c.team.inbox(c.projectId).filter((i) => i.kind === 'review')).toEqual([]);
  await c.team.pipeline.poll(); // sent back once, not on every check
  expect(c.store.getTicket(t.id)).toMatchObject({ round: 2, failures: 1 });
});

test('passing checks are named on the ready card, and Merge refuses once one fails', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'pass', link: RUN }] });
  t = await readyAfter(c, t);
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toContain('checks ✅');
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'fail', link: RUN }] });
  await expect(c.team.merge(t.id)).rejects.toThrow(new RegExp(`The check "test" is failing on PR #${t.pr}, so it went back to Amine`));
  expect(c.github.called('mergePr')).toEqual([]);
  expect(c.store.getTicket(t.id)!.status).toBe('changes_needed');
});

test('a failed check GitHub still shows for an older commit is not held against the new one', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', head: 'an-older-commit', checks: [{ name: 'test', state: 'fail', link: RUN }] });
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  expect(t.status).toBe('in_qa');
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', head: git(t.worktree!, ['rev-parse', 'HEAD']), checks: [{ name: 'test', state: 'fail', link: RUN }] });
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'ok', scenarios: { passed: 2, total: 2 } });
  expect(t.status).toBe('changes_needed');
});

const LINE = { id: 101, by: 'alice', text: 'Why not reuse the handler?', file: 'a.txt', line: 1 };
const WHOLE = { id: 51, by: 'bob', text: 'Please add a test.', review: true };
const reviews = (c: any, t: any) => c.store.listSessions(c.projectId).filter((s: any) => s.ticketId === t.id && s.role === 'reviewer').length;
const commit = (t: any, file: string) => {
  fs.writeFileSync(path.join(t.worktree!, file), file);
  git(t.worktree!, ['add', '-A']);
  git(t.worktree!, ['commit', '-qm', file]);
};

test("teammates' comments on the PR send a ready ticket back to its dev, and its answers are posted where they were asked", async () => {
  const c = await ghCrew();
  let t = await readyTicket(c);
  c.github.comments.set(t.pr!, [LINE, WHOLE]);
  await c.team.pipeline.poll();
  t = c.store.getTicket(t.id)!;
  // Not a failure of the dev's: a long exchange with a teammate never blocks the ticket.
  expect(t).toMatchObject({ status: 'changes_needed', round: 2, failures: 0, parts: [expect.objectContaining({ comments: [LINE, WHOLE] })] });
  expect(t.verdicts.at(-1)).toMatchObject({ by: 'alice and bob', step: 'comments', ok: false, notes: expect.stringContaining('Why not reuse the handler?') });
  expect(c.team.inbox(c.projectId).filter((i) => i.kind === 'review')).toEqual([]);
  const said = devSaid(c, t);
  expect(said).toContain(`alice and bob left 2 comments on PR #${t.pr}`);
  expect(said).toContain('1. alice on a.txt line 1');
  expect(said).toContain('Why not reuse the handler?');
  expect(said).toContain('2. bob, on the whole change');
  expect(said).toMatch(/replies/);
  await c.team.pipeline.poll(); // sent back once
  expect(c.store.getTicket(t.id)).toMatchObject({ round: 2 });

  commit(t, 'test.txt');
  const handin = { what: 'Reused the handler, added a test.', howTested: 'Ran it.' };
  await expect(c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', handin)).rejects.toThrow(/answer every comment/);
  await expect(c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { ...handin, replies: [{ comment: 1, reply: 'Reused it.' }] })).rejects.toThrow(/no reply for 2/);
  expect(c.github.called('reply')).toEqual([]);
  await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { ...handin, replies: [{ comment: 2, reply: 'Added one.' }, { comment: 1, reply: 'Reused it.' }] });
  expect(c.github.called('reply').map((x) => x.args)).toEqual([
    [c.proj, 'me/notes', t.pr, expect.objectContaining({ id: 101 }), '**Amine**: Reused it.'],
    [c.proj, 'me/notes', t.pr, expect.objectContaining({ id: 51 }), '**Amine**: Added one.'],
  ]);
  // A new commit: it is reviewed again.
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'in_review', parts: [expect.objectContaining({ comments: null })] });
  expect(reviews(c, t)).toBe(2);
});

test('comments answered without a new commit: a ticket that was ready is ready again, with no second review or QA', async () => {
  const c = await ghCrew();
  let t = await readyTicket(c);
  c.github.comments.set(t.pr!, [LINE]);
  await expect(c.team.merge(t.id)).rejects.toThrow(new RegExp(`alice left a comment on PR #${t.pr}, so it went back to Amine to answer`));
  expect(c.github.called('mergePr')).toEqual([]);
  t = await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Nothing: answered.', howTested: 'No change.', replies: [{ comment: 1, reply: 'The handler takes a path; this one has none.' }] });
  expect(t.status).toBe('ready_to_merge');
  expect(reviews(c, t)).toBe(1);
  expect(c.github.called('reply')).toHaveLength(1);
  expect(c.team.inbox(c.projectId).filter((i) => i.kind === 'review')).toHaveLength(1);
  expect((await c.team.merge(t.id)).status).toBe('merged');
});

test('a comment left during the review is picked up when the review ends, before QA starts; it is reviewed again once answered', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.comments.set(t.pr!, [LINE]);
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  expect(t.status).toBe('changes_needed');
  expect(c.sessionOf(t.id, 'qa')).toBeUndefined();
  t = await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Answered.', howTested: 'No change.', replies: [{ comment: 1, reply: 'It has no path.' }] });
  expect(t.status).toBe('in_review');
  expect(reviews(c, t)).toBe(2);
});

test('an answer GitHub refuses blocks the ticket, so the comment does not come back to the dev round after round', async () => {
  const c = await ghCrew();
  let t = await readyTicket(c);
  c.github.comments.set(t.pr!, [LINE]);
  await c.team.pipeline.poll();
  c.github.failNext('reply');
  t = await c.team.setTicketStatus(t.id, 'in_review', '', 'Amine', { what: 'Answered.', howTested: 'No change.', replies: [{ comment: 1, reply: 'It has no path.' }] });
  expect(t).toMatchObject({ status: 'blocked', round: 2, notes: expect.stringMatching(/Couldn't post Amine's answer to alice on PR #\d+: reply failed/) });
});

test("a PR that needs a teammate's approval waits: the ready card says so, Merge refuses, and the approval renews the card", async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', review: 'needed' });
  t = await readyAfter(c, t);
  expect(t).toMatchObject({ status: 'ready_to_merge', parts: [expect.objectContaining({ approval: 'needed' })] });
  const card = () => c.team.inbox(c.projectId).filter((i) => i.kind === 'review');
  expect(card()[0].text).toContain("needs a teammate's approval on GitHub");
  await expect(c.team.merge(t.id)).rejects.toThrow(new RegExp(`PR #${t.pr} needs a teammate's approval on GitHub`));
  expect(c.github.called('mergePr')).toEqual([]);
  expect(c.store.getTicket(t.id)!.status).toBe('ready_to_merge');
  await c.team.pipeline.poll(); // still waiting: nothing new to say
  const first = card()[0].id;
  expect(card()).toHaveLength(1);

  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', review: 'approved' });
  await c.team.pipeline.poll();
  expect(c.store.getTicket(t.id)).toMatchObject({ status: 'ready_to_merge', parts: [expect.objectContaining({ approval: 'approved' })] });
  expect(card()).toHaveLength(1);
  expect(card()[0].id).not.toBe(first);
  expect(card()[0].text).toContain('approved on GitHub ✅');
  expect((await c.team.merge(t.id)).status).toBe('merged');
});

test('a teammate who asked for changes on GitHub stops Merge; a PR merged there by a teammate closes the ticket', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', review: 'changes' });
  t = await readyAfter(c, t);
  expect(c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text).toContain('a teammate asked for changes on GitHub');
  await expect(c.team.merge(t.id)).rejects.toThrow(/A teammate asked for changes on PR #\d+ on GitHub/);
  c.github.setPr(t.pr!, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await c.team.pipeline.poll();
  expect(c.store.getTicket(t.id)!.status).toBe('merged');
});

test('a repo on GitLab goes through the same flow, with its merge request named and linked the GitLab way', async () => {
  const c = await ghCrew({ host: 'gitlab.com' });
  expect(c.store.getProject(c.projectId)!.repos[0]).toMatchObject({ githubRepo: 'me/notes', host: 'gitlab.com' });
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', review: 'needed' });
  t = await readyAfter(c, t);
  const card = c.team.inbox(c.projectId).find((i) => i.kind === 'review')!.text;
  expect(card).toContain(`MR !${t.pr} "Ticket a" ready`);
  expect(card).toContain("needs a teammate's approval on GitLab");
  await expect(c.team.merge(t.id)).rejects.toThrow(new RegExp(`MR !${t.pr} needs a teammate's approval on GitLab`));
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE' });
  expect((await c.team.merge(t.id)).status).toBe('merged');
});

test("the dev's app stops when the work is handed in, and the reviewer's when the review ends, with what they ran with", async () => {
  const c = await ghCrew();
  const stopped: string[] = [];
  const orig = c.apps.stop.bind(c.apps);
  c.apps.stop = (k: string) => { stopped.push(k); orig(k); };
  const t = await c.done();
  expect(stopped).toContain(`${t.id}-dev`);
  expect(stopped).not.toContain(`${t.id}-review`);
  await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  expect(stopped).toContain(`${t.id}-review`);
});

test('a ready card that said checks were still running is renewed once they pass', async () => {
  const c = await ghCrew();
  let t = await c.done();
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'pending', link: RUN }] });
  t = await readyAfter(c, t);
  const card = () => c.team.inbox(c.projectId).filter((i) => i.kind === 'review');
  expect(card()[0].text).toContain('⏳ checks still running: test');
  c.github.setPr(t.pr!, { state: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'test', state: 'pass', link: RUN }] });
  await c.team.pipeline.poll();
  expect(card()).toHaveLength(1);
  expect(card()[0].text).not.toContain('still running');
  expect(card()[0].text).toContain('checks ✅');
  await c.team.pipeline.poll(); // nothing new: the card stays as it is
  expect(card()).toHaveLength(1);
});

test("agents' git doesn't run its automatic clean-up, which the sandbox refuses and reports as an error after each commit", async () => {
  const c = await ghCrew();
  const [t0] = c.team.proposePlan(c.projectId, 0, [c.draft('p')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const dev = c.opened.find((o) => o.opts.cwd === c.store.getTicket(t0.id)!.worktree)!;
  // git reads these as config: the clean-up is off for whatever the agent runs.
  const read = (key: string) => execFileSync('git', ['config', key], { cwd: dev.opts.cwd!, env: { ...process.env, ...dev.opts.env } }).toString().trim();
  expect([read('gc.auto'), read('maintenance.auto')]).toEqual(['0', 'false']);
});

test('QA approving with no scenarios is refused: a QA verdict says what was tried', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  await expect(c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, summary: 'Looks fine', results: [] })).rejects.toThrow(/list the scenarios you tried/);
  expect(c.store.getTicket(t.id)!.status).toBe('in_qa');
});

test('two verdicts sent at the same moment: only the first counts', async () => {
  const c = await ghCrew();
  const t = await c.done();
  const from = reviewer(c, t);
  const both = await Promise.allSettled([
    c.team.pipeline.verdict(t.id, from, { ok: true, notes: 'ok' }),
    c.team.pipeline.verdict(t.id, from, { ok: false, notes: 'no' }),
  ]);
  expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(c.store.getTicket(t.id)!.verdicts.filter((v) => v.step === 'review')).toHaveLength(1);
});

test('only the dev of a ticket can hand it in or block it', async () => {
  const c = await ghCrew();
  const t = await c.done();
  const s = c.sessionOf(t.id, 'reviewer')!;
  const out = await handlers.update_ticket({ team: c.team, sessionId: s.id, character: s.character, role: 'reviewer', projectId: c.projectId, ticketId: t.id } as any, { id: t.id, status: 'blocked', notes: 'x' });
  expect(out).toMatch(/^Error: only the dev/);
  expect(c.store.getTicket(t.id)!.status).toBe('in_review');
});
