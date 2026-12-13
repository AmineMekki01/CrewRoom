import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { crew, fakeGitHub, git, tmp } from './harness';
import { acme } from './acme';
import { waitsFor } from '../src/shared/parallel';
import { handlers } from '../src/core/crew/teamTools';
import { freeOwnPort } from '../src/core/workspace/apps';

/** acme with one ticket across api and web (merged in that order), approved and started. */
async function across(o: { repo?: string; designer?: boolean } = {}) {
  const c = await acme({ browser: null, designer: o.designer });
  const [t0] = c.team.proposePlan(c.acmeId, 0, [c.draft('x', o.repo ?? 'api, web')]);
  await c.team.approvePlan(c.acmeId);
  await c.team.tick(c.acmeId);
  const ticket = () => c.store.getTicket(t0.id)!;
  const dir = (repo: string) => path.join(ticket().worktree!, repo);
  const commit = (repo: string, file = 'new.txt') => {
    fs.writeFileSync(path.join(dir(repo), file), 'x');
    git(dir(repo), ['add', '-A']);
    git(dir(repo), ['commit', '-qm', `change ${repo}`]);
  };
  const handIn = () => c.team.setTicketStatus(t0.id, 'in_review', 'done', 'Amine', { what: 'a field through api and web', howTested: 'ran both' });
  const sessionOf = (role: string) => c.store.listSessions(c.acmeId).filter((x) => x.ticketId === t0.id && x.role === role).at(-1)!;
  const fakeOf = (role: string) => c.opened.filter((x) => x.opts.cwd === sessionOf(role).cwd).at(-1)!;
  const from = (role: 'reviewer' | 'qa') => ({ sessionId: sessionOf(role).id, character: sessionOf(role).character, role });
  const copy = (kind: 'review' | 'qa') => path.join(c.home, 'worktrees', String(c.acmeId), `${t0.id}-${kind}`);
  /** Both repos changed, handed in, reviewed and tested: ready to merge. */
  const ready = async () => {
    commit('api'); commit('web');
    await handIn();
    await c.team.pipeline.verdict(t0.id, from('reviewer'), { summary: 'Both sides agree.', findings: [] });
    await c.team.pipeline.verdict(t0.id, from('qa'), { summary: 'Works end to end.', results: [{ name: 'the page shows the field', ok: true }] });
    expect(ticket().status).toBe('ready_to_merge');
    return ticket().parts.map((x) => x.pr!);
  };
  const merged = () => c.github.called('mergePr').map((x) => [x.args[0], x.args[1]]);
  return { ...c, ticket, dir, commit, handIn, sessionOf, fakeOf, from, copy, ready, merged };
}

test('a ticket can name several repos: they are kept in the order given, which is the merge order', async () => {
  const { team, acmeId, draft, api, web } = await acme();
  const [a, b, c] = team.proposePlan(acmeId, 0, [draft('a', 'api, web'), draft('b', ' Web ,api, web', [], 'Nora'), draft('c', 'web', [], 'Nora')]);
  expect(a.parts.map((x) => x.repoId)).toEqual([api.id, web.id]);
  expect(a.repoId).toBe(api.id);
  expect(b.parts.map((x) => x.repoId)).toEqual([web.id, api.id]);
  expect(c.parts).toEqual([{ repoId: web.id, pr: null, mergedAt: null, checks: null, comments: null, approval: null }]);
  expect(() => team.proposePlan(acmeId, 0, [draft('d', 'api, mobile')])).toThrow(/no repo "mobile" in this project: api or web/);
});

test('a ticket across several repos needs every one of them on GitHub', async () => {
  const { team, acmeId, draft } = await acme({ github: false });
  expect(() => team.proposePlan(acmeId, 0, [draft('a', 'api, web')])).toThrow(/ticket "a": a ticket across several repos opens one PR per repo, and api has no GitHub remote/);
});

test("a ticket across repos starts with one folder holding a worktree per repo, on the same branch, and its dev writes in all of them", async () => {
  const c = await acme({ browser: null });
  fs.writeFileSync(path.join(c.webDir, '.env'), 'KEY=1');
  c.team.updateRepo(c.web.id, { copyFiles: ['.env'] });
  const [t0] = c.team.proposePlan(c.acmeId, 0, [c.draft('x', 'api, web')]);
  await c.team.approvePlan(c.acmeId);
  expect(c.github.called('createIssue').map((x) => x.args[0])).toEqual([c.apiDir]); // one issue, in the first repo
  await c.team.tick(c.acmeId);
  const t = c.store.getTicket(t0.id)!;
  expect(t.status).toBe('in_progress');
  expect(t.worktree).toBe(path.join(c.home, 'worktrees', String(c.acmeId), String(t.id)));
  expect(fs.readdirSync(t.worktree!).sort()).toEqual(['api', 'web']);
  expect(fs.existsSync(path.join(t.worktree!, 'api', 'server.py'))).toBe(true);
  expect(fs.existsSync(path.join(t.worktree!, 'web', 'App.js'))).toBe(true);
  expect(fs.readFileSync(path.join(t.worktree!, 'web', '.env'), 'utf8')).toBe('KEY=1'); // each repo's own setup
  for (const d of [c.apiDir, c.webDir]) expect(git(d, ['branch', '--list', t.branch!])).toContain(t.branch!);
  const dev = c.opened.at(-1)!;
  expect(dev.opts.cwd).toBe(t.worktree);
  const fsRules = dev.opts.sandbox!.filesystem!;
  for (const d of [c.apiDir, c.webDir]) {
    const common = fs.realpathSync(path.join(d, '.git'));
    expect(fsRules.allowWrite).toContain(`${common}/objects`);
    expect(fsRules.allowWrite).toContain(`${common}/refs/heads/swarm`);
    expect(fsRules.denyWrite).toContain(`${common}/refs/heads/main`);
    expect(fsRules.denyWrite).not.toContain(d); // neither repo is "another repo": its commits land there
  }
  expect(fsRules.allowWrite).toContain(path.join(t.worktree!, 'api'));
  expect(fsRules.allowWrite).toContain(path.join(t.worktree!, 'web'));
  expect(dev.opts.systemPromptAppend).toMatch(/Your ticket changes 2 repos\. Your folder holds a worktree of each, all on your branch: api\/, web\//);
  expect(dev.opts.systemPromptAppend).toMatch(/Commit in each repo you change/);
});

test('handing in checks every repo, leaves out one with no change, and opens numbered PRs that name each other, in merge order', async () => {
  const s = await across();
  fs.writeFileSync(path.join(s.dir('web'), 'loose.txt'), 'x');
  s.commit('api');
  await expect(s.handIn()).rejects.toThrow(/web: commit your work first \(uncommitted changes\)/);
  fs.rmSync(path.join(s.dir('web'), 'loose.txt'));
  await s.handIn(); // web has no change: only api gets a PR, with no number
  expect(s.github.called('createPr').map((x) => [x.args[0], (x.args[1] as { title: string }).title])).toEqual([[s.apiDir, 'Ticket x']]);
  expect(s.ticket().parts.map((x) => x.pr != null)).toEqual([true, false]);
  expect(s.ticket().notes).toMatch(/No change in web/);

  const b = await across();
  b.commit('web');
  b.commit('api');
  await b.handIn();
  expect(b.github.called('pushBranch').map((x) => x.args[0])).toEqual([b.apiDir, b.webDir]);
  const prs = b.github.called('createPr').map((x) => ({ dir: x.args[0], ...(x.args[1] as { title: string; body: string; head: string }) }));
  expect(prs.map((x) => [x.dir, x.title, x.head])).toEqual([[b.apiDir, '[1/2] Ticket x', b.ticket().branch], [b.webDir, '[2/2] Ticket x', b.ticket().branch]]);
  const t = b.ticket();
  const [apiPr, webPr] = t.parts.map((x) => x.pr!);
  expect(t.pr).toBe(apiPr);
  // Once both exist, each PR's text names the other and the order.
  const bodies = new Map(b.github.called('editPr').map((x) => [`${x.args[0]}#${x.args[1]}`, x.args[2] as string]));
  expect(bodies.get(`${b.apiDir}#${apiPr}`)).toMatch(new RegExp(`Merge in this order[\\s\\S]*1\\. \\*\\*api\\*\\* \\(this PR\\)[\\s\\S]*2\\. web: me/web#${webPr}`));
  expect(bodies.get(`${b.webDir}#${webPr}`)).toMatch(new RegExp(`1\\. api: me/api#${apiPr}[\\s\\S]*2\\. \\*\\*web\\*\\* \\(this PR\\)`));
  // The issue is in the first repo; it closes when the last PR merges.
  expect(bodies.get(`${b.apiDir}#${apiPr}`)).toContain(`Part of #${t.issue}`);
  expect(bodies.get(`${b.webDir}#${webPr}`)).toContain(`Closes me/api#${t.issue}`);
  expect(t.status).toBe('in_review');
});

test('the reviewer of a ticket across repos works in a folder with its own copy of each repo, and is told to check that they agree', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  fs.mkdirSync(path.join(s.webDir, 'deep', 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(s.webDir, 'deep', 'a', 'b', '.env'), 'KEY=1');
  s.team.updateRepo(s.web.id, { copyFiles: ['deep'] });
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  expect(s.ticket().status).toBe('in_review');
  expect(s.team.inbox(s.acmeId)).toEqual([]); // nothing waits for the user: the review is on
  const r = s.sessionOf('reviewer');
  expect(r).toMatchObject({ character: 'Lea', cwd: s.copy('review') });
  expect(fs.readdirSync(s.copy('review')).sort()).toEqual(['api', 'web']);
  for (const repo of ['api', 'web']) expect(fs.existsSync(path.join(s.copy('review'), repo, 'new.txt'))).toBe(true); // the branch, with the change
  const fake = s.fakeOf('reviewer');
  expect(fake.send.mock.calls[0][0]).toContain(`Review api PR #${apiPr} and web PR #${webPr} (one change across 2 repos) for ticket #${s.ticket().id}`);
  const rules = fake.opts.sandbox!.filesystem!;
  for (const repo of ['api', 'web']) {
    const common = fs.realpathSync(path.join(repo === 'api' ? s.apiDir : s.webDir, '.git'));
    expect(rules.allowWrite).toContain(path.join(s.copy('review'), repo)); // tests and builds run in its copies
    expect(rules.denyWrite).toContain(s.dir(repo)); // never the dev's worktrees
    expect(rules.denyWrite).toContain(`${common}/refs`);
    expect(rules.denyWrite).toContain(`${common}/hooks`);
  }
  // Secrets copied into a repo's copy stay unreadable, as deep as in a ticket with one repo.
  expect(rules.denyRead).toContain(path.join(s.copy('review'), 'web', 'deep', 'a', 'b', '.env'));
  const prompt = fake.opts.systemPromptAppend;
  expect(prompt).toMatch(/Your folder holds a copy of each, on the ticket's branch: api\/, web\//);
  expect(prompt).toMatch(/Run git inside a repo's folder/);
  expect(prompt).toMatch(/check that the repos agree/);
  expect(prompt).toMatch(/Start each finding's file with the repo's folder \(api\/\.\.\.\)/);
});

test("a review of a ticket across repos goes on every PR, with each line comment on its own repo's PR; the fix reuses the PRs", async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  await s.team.pipeline.verdict(s.ticket().id, s.from('reviewer'), { summary: 'The field names differ.', findings: [
    { severity: 'blocking', file: 'web/App.js', line: 1, text: 'reads served_at, the API sends servedAt' },
    { severity: 'nit', file: 'api/server.py', line: 1, text: 'name' },
    { severity: 'should_fix', text: 'no test covers both together' },
  ] });
  const reviews = s.github.called('review').map((x) => ({ dir: x.args[0], repo: x.args[1], pr: x.args[2], ...(x.args[3] as { body: string; comments: { path: string; line: number }[] }) }));
  expect(reviews.map((x) => [x.dir, x.repo, x.pr, x.comments.map((c) => `${c.path}:${c.line}`)])).toEqual([
    [s.apiDir, 'me/api', apiPr, ['server.py:1']], [s.webDir, 'me/web', webPr, ['App.js:1']],
  ]);
  expect(reviews[0].body).toBe(reviews[1].body);
  expect(reviews[0].body).toMatch(/changes needed[\s\S]*web\/App\.js:1[\s\S]*api\/server\.py:1/);
  expect(s.ticket()).toMatchObject({ status: 'changes_needed', round: 2 });
  expect(s.fakeOf('dev').send.mock.calls.at(-1)![0]).toMatch(/Review by Lea asked for changes: .*web\/App\.js:1/);

  s.commit('web', 'fix.txt');
  await s.handIn();
  expect(s.github.called('createPr')).toHaveLength(2); // the same two PRs
  expect(s.ticket().parts.map((x) => x.pr)).toEqual([apiPr, webPr]);
  expect(s.ticket().status).toBe('in_review');
  expect(fs.existsSync(path.join(s.copy('review'), 'web', 'fix.txt'))).toBe(true); // the reviewer's copies follow the branch
});

test('review and QA approve a ticket across repos: QA has a copy of each repo, and ready to merge names the PRs and their order', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  await s.team.pipeline.verdict(s.ticket().id, s.from('reviewer'), { summary: 'Both sides agree.', findings: [] });
  expect(s.ticket().status).toBe('in_qa');
  expect(s.sessionOf('qa')).toMatchObject({ character: 'Kai', cwd: s.copy('qa') });
  expect(fs.readdirSync(s.copy('qa')).sort()).toEqual(['api', 'web']);
  const qa = s.fakeOf('qa');
  expect(qa.send.mock.calls[0][0]).toContain(`Test api PR #${apiPr} and web PR #${webPr} (one change across 2 repos) for ticket #${s.ticket().id}`);
  for (const d of [s.apiDir, s.webDir]) expect(qa.opts.sandbox!.filesystem!.denyWrite).toContain(`${fs.realpathSync(path.join(d, '.git'))}/refs`); // QA never commits
  expect(qa.opts.sandbox!.filesystem!.allowWrite).toEqual(expect.arrayContaining([path.join(s.copy('qa'), 'api'), path.join(s.copy('qa'), 'web')]));
  expect(qa.opts.systemPromptAppend).toMatch(/Test the change as a whole/);
  await s.team.pipeline.verdict(s.ticket().id, s.from('qa'), { summary: 'Works end to end.', results: [{ name: 'the page shows the field', ok: true }] });
  expect(s.github.called('comment').filter((x) => String(x.args[2]).startsWith('🧪 QA by Kai: ✅ approved (1/1 scenarios)')).map((x) => [x.args[0], x.args[1]]))
    .toEqual([[s.apiDir, apiPr], [s.webDir, webPr]]);
  expect(s.ticket().status).toBe('ready_to_merge');
  const item = s.team.inbox(s.acmeId).find((i) => i.kind === 'review')!;
  expect(item.text).toContain(`api PR #${apiPr} and web PR #${webPr} "Ticket x" ready: built by Amine · reviewed by Lea ✅ · QA by Kai ✅ (1/1 scenarios)`);
  expect(item.text).toContain('Merge merges them in this order: api, then web');
});

test("Merge merges a ticket's PRs in order, then closes the ticket out", async () => {
  const s = await across();
  const [apiPr, webPr] = await s.ready();
  const folder = s.ticket().worktree!;
  await s.team.merge(s.ticket().id);
  expect(s.merged()).toEqual([[s.apiDir, apiPr], [s.webDir, webPr]]);
  expect(s.ticket().status).toBe('merged');
  expect(s.ticket().parts.every((x) => x.mergedAt != null)).toBe(true);
  expect(fs.existsSync(folder)).toBe(false);
});

test('Merge stops before a repo whose merge deploys, and the next Merge goes on from there', async () => {
  const s = await across();
  s.store.updateRepo(s.web.id, { mergingDeploys: true });
  const [apiPr, webPr] = await s.ready();
  expect(s.team.inbox(s.acmeId).find((i) => i.kind === 'review')!.text).toContain('Merge merges them in this order: api, then web. It stops before web, whose merge deploys');
  const t = await s.team.merge(s.ticket().id);
  expect(s.merged()).toEqual([[s.apiDir, apiPr]]);
  expect(t.status).toBe('ready_to_merge');
  expect(t.parts.map((x) => x.mergedAt != null)).toEqual([true, false]);
  expect(fs.existsSync(t.worktree!)).toBe(true);
  await s.team.merge(t.id);
  expect(s.merged()).toEqual([[s.apiDir, apiPr], [s.webDir, webPr]]);
  expect(s.ticket().status).toBe('merged');
});

test('a deploy the user confirmed is not asked about twice: Merge goes through the first repo even when it deploys', async () => {
  const s = await across();
  s.store.updateRepo(s.api.id, { mergingDeploys: true });
  await s.ready();
  await s.team.merge(s.ticket().id);
  expect(s.merged().map((x) => x[0])).toEqual([s.apiDir, s.webDir]);
  expect(s.ticket().status).toBe('merged');
});

test('a PR GitHub refuses to merge leaves the ticket where it is, with what already merged kept', async () => {
  const s = await across();
  const [apiPr, webPr] = await s.ready();
  const real = s.github.gh.mergePr;
  s.github.gh.mergePr = async (dir, pr) => { if (pr === webPr) throw new Error('required status check is failing'); return real(dir, pr); };
  await expect(s.team.merge(s.ticket().id)).rejects.toThrow(new RegExp(`GitHub couldn't merge web PR #${webPr}: required status check is failing\\. api PR #${apiPr} is merged`));
  expect(s.ticket().status).toBe('ready_to_merge');
  expect(s.ticket().parts.map((x) => x.mergedAt != null)).toEqual([true, false]);
  s.github.gh.mergePr = real;
  await s.team.merge(s.ticket().id);
  expect(s.ticket().status).toBe('merged');
});

test('a conflict after the first repo merged sends back only the repo that is left; its fix is reviewed and posted on that PR alone', async () => {
  const s = await across();
  const [apiPr, webPr] = await s.ready();
  s.github.setPr(webPr, { state: 'OPEN', mergeable: 'CONFLICTING' });
  await expect(s.team.merge(s.ticket().id)).rejects.toThrow(new RegExp(`web PR #${webPr} conflicts with main, so it went back to Amine to rebase.*api PR #${apiPr} is merged`, 's'));
  expect(s.merged()).toEqual([[s.apiDir, apiPr]]);
  expect(s.ticket()).toMatchObject({ status: 'changes_needed', round: 2 });
  expect(s.ticket().parts.map((x) => x.mergedAt != null)).toEqual([true, false]);
  const told = s.fakeOf('dev').send.mock.calls.at(-1)![0] as string;
  expect(told).toContain(`web PR #${webPr} now conflicts`);
  expect(told).toContain('in web/');
  expect(told).toContain(`api PR #${apiPr} is already merged: change nothing in api/`);

  // A commit in the merged repo would never ship: the hand-in says so instead of dropping it.
  s.commit('api', 'late.txt');
  await expect(s.handIn()).rejects.toThrow(new RegExp(`api: PR #${apiPr} is already merged, so your new commits there would not ship`));
  git(s.dir('api'), ['reset', '-q', '--hard', 'HEAD~1']);

  const before = { push: s.github.called('pushBranch').length, create: s.github.called('createPr').length, comment: s.github.called('comment').length, review: s.github.called('review').length };
  s.commit('web', 'rebased.txt');
  await s.handIn();
  expect(s.github.called('pushBranch').slice(before.push).map((x) => x.args[0])).toEqual([s.webDir]);
  expect(s.github.called('createPr').length).toBe(before.create);
  expect(s.ticket()).toMatchObject({ status: 'in_review' });
  expect(s.ticket().parts.map((x) => x.pr)).toEqual([apiPr, webPr]);
  expect(s.fakeOf('reviewer').send.mock.calls[0][0]).toContain(`Review web PR #${webPr} for ticket #${s.ticket().id}`);
  expect(s.fakeOf('reviewer').opts.systemPromptAppend).toContain('api is already merged: only web is left to check');
  await s.team.pipeline.verdict(s.ticket().id, s.from('reviewer'), { summary: 'Rebased cleanly.', findings: [] });
  const posted = [...s.github.called('review').slice(before.review), ...s.github.called('comment').slice(before.comment)].map((x) => x.args[0]);
  expect(posted.length).toBeGreaterThan(0);
  expect(new Set(posted)).toEqual(new Set([s.webDir]));
});

test("a planned ticket's repos can be changed: add a repo, and the order given is the merge order", async () => {
  const c = await acme({ browser: null });
  const [t] = c.team.proposePlan(c.acmeId, 0, [c.draft('x', 'web')]);
  c.store.updateTicket(t.id, { touches: ['App.js'] });
  expect(c.team.editTicket(t.id, { repoIds: [c.api.id, c.web.id] }).parts.map((x) => x.repoId)).toEqual([c.api.id, c.web.id]);
  expect(c.store.getTicket(t.id)!.touches).toEqual(['web/App.js']); // its files are named from the folder above the repos now
  expect(c.team.editTicket(t.id, { repoIds: [c.web.id] }).parts.map((x) => x.repoId)).toEqual([c.web.id]);
  expect(c.store.getTicket(t.id)!.touches).toEqual(['App.js']);
  expect(() => c.team.editTicket(t.id, { repoIds: [] })).toThrow(/at least one repo/);
  c.store.updateRepo(c.api.id, { githubRepo: null });
  expect(() => c.team.editTicket(t.id, { repoIds: [c.api.id, c.web.id] })).toThrow(/a ticket across several repos opens one PR per repo, and api has no GitHub remote/);
});

test("the design check of a ticket across repos reads the dev's folder and goes on every PR, then QA starts", async () => {
  const s = await across({ designer: true });
  s.commit('api'); s.commit('web');
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  s.store.updateTicket(s.ticket().id, { needsDesign: true });
  await s.team.pipeline.verdict(s.ticket().id, s.from('reviewer'), { summary: 'Fine.', findings: [] });
  expect(s.ticket()).toMatchObject({ status: 'in_design_check', designer: 'Maya' });
  const d = s.sessionOf('designer');
  expect(d.cwd).toBe(s.ticket().worktree);
  expect(s.fakeOf('designer').send.mock.calls[0][0]).toContain(`Check the design of api PR #${apiPr} and web PR #${webPr} (one change across 2 repos)`);
  expect(s.fakeOf('designer').opts.systemPromptAppend).toMatch(/Your folder holds a copy of each, on the ticket's branch: api\/, web\//);
  await s.team.pipeline.designVerdict(s.ticket().id, { sessionId: d.id, character: 'Maya' }, { summary: 'Matches the brief.', findings: [] });
  expect(s.github.called('comment').filter((x) => String(x.args[2]).startsWith('🎨 Design check by Maya: ✅ approved')).map((x) => [x.args[0], x.args[1]]))
    .toEqual([[s.apiDir, apiPr], [s.webDir, webPr]]);
  expect(s.ticket().status).toBe('in_qa');
});

test('a ticket across repos that was handed in but never reviewed gets its review when Crewroom opens', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  // As the version before the review existed left it: in review, an alert, nobody on it.
  s.mgr.close(s.sessionOf('reviewer').id);
  s.store.db.prepare("UPDATE sessions SET ticket_id = NULL WHERE ticket_id = ? AND role = 'reviewer'").run(s.ticket().id);
  s.team.addItem({ projectId: s.acmeId, kind: 'alert', ticketId: s.ticket().id, sessionIds: [], text: "The review of a ticket across several repos isn't built yet, so it waits here." });
  await s.team.pipeline.restartStalled();
  expect(s.sessionOf('reviewer')).toMatchObject({ character: 'Lea', cwd: s.copy('review') });
  expect(s.team.inbox(s.acmeId).map((i) => i.kind)).toEqual(['resumed']); // the old alert is gone
});

test('a ticket across repos is merged when all its PRs are: one merged on GitHub leaves it open', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  s.github.setPr(apiPr, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await s.team.pipeline.poll(s.acmeId);
  expect(s.ticket().status).toBe('in_review');
  expect(s.ticket().parts.map((x) => x.mergedAt != null)).toEqual([true, false]);
  s.github.setPr(webPr, { state: 'MERGED', mergeable: 'UNKNOWN' });
  const folder = s.ticket().worktree!;
  const branch = s.ticket().branch!;
  await s.team.pipeline.poll(s.acmeId);
  expect(s.ticket().status).toBe('merged');
  expect(fs.existsSync(folder)).toBe(false);
  for (const d of [s.apiDir, s.webDir]) expect(git(d, ['branch', '--list', branch])).toBe('');
});

test('giving up a ticket across repos closes every PR and removes every worktree and branch', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const { worktree, branch, parts } = s.ticket();
  await s.team.abandonTicket(s.ticket().id);
  expect(s.github.called('closePr').map((x) => [x.args[0], x.args[1]])).toEqual([[s.apiDir, parts[0].pr], [s.webDir, parts[1].pr]]);
  expect(fs.existsSync(worktree!)).toBe(false);
  for (const d of [s.apiDir, s.webDir]) {
    expect(git(d, ['branch', '--list', branch!])).toBe('');
    expect(git(d, ['worktree', 'list'])).not.toContain(worktree!);
  }
});

test("files a ticket across repos will change start with the repo's name, and are compared repo by repo", async () => {
  const { team, acmeId, draft, store } = await acme();
  const [x, a, w, w2] = team.proposePlan(acmeId, 0, [
    { ...draft('x', 'api, web'), touches: ['api/notes.py', 'web/App.js'] },
    { ...draft('a', 'api', [], 'Nora'), touches: ['App.js'] }, // App.js of api: not the one x changes
    { ...draft('w', 'web', [], 'Nora'), touches: ['App.js'] },
    { ...draft('w2', 'web', [], 'Nora'), touches: ['api/notes.py'] }, // a folder named api inside web
  ]);
  const p = store.getProject(acmeId)!;
  const busy = [{ ...x, status: 'in_progress' as const }, a, w, w2];
  expect(waitsFor(a, busy, p.repos)).toBeNull();
  expect(waitsFor(w, busy, p.repos)).toEqual({ ticket: x.id, files: ['App.js'] });
  expect(waitsFor(w2, busy, p.repos)).toBeNull();
  expect(waitsFor(x, [x, { ...w, status: 'in_progress' as const }], p.repos)).toEqual({ ticket: w.id, files: ['web/App.js'] });
});

test("start_app runs the ticket's app with its other repos from the dev's own copies, started again on each call; a test run names its repo", async () => {
  const github = fakeGitHub({ repo: 'me/notes' });
  github.gh.repoOf = async (dir: string) => ({ repo: `me/${path.basename(dir)}`, host: null });
  const c = await crew({ portBase: 24600, github, browser: null }); // away from the other test files' apps
  const root = tmp('across-');
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    git(dir, ['init', '-q', '-b', 'main']); git(dir, ['add', '-A']); git(dir, ['commit', '-qm', 'init']);
    return dir;
  };
  // api answers what data.txt held when it started; web answers the API_URL it was started with.
  const apiDir = mk('api', { 'data.txt': 'main', 'server.js': "const d=require('fs').readFileSync(__dirname+'/data.txt','utf8');require('http').createServer((q,s)=>s.end('api:'+d)).listen(Number(process.env.PORT))" });
  const check = "fetch(process.env.API_URL).then((r) => r.text()).then((t) => { console.log('api said ' + t); process.exit(t === 'api:again' ? 0 : 1); })";
  const webDir = mk('web', { 'server.js': "require('http').createServer((q,s)=>s.end(String(process.env.API_URL))).listen(Number(process.env.PORT))",
    'package.json': JSON.stringify({ scripts: { test: `node -e "${check}"` } }) });
  const p = c.store.addProject(root, [{ path: apiDir, name: 'api', kind: 'service' }, { path: webDir, name: 'web', kind: 'app' }]);
  await c.team.setupProject(p.id);
  const [api, web] = c.store.getProject(p.id)!.repos;
  for (const r of [api, web]) c.team.playbook.update(p.id, 'start', 'node server.js', 'you', 'x', undefined, r.id);
  c.team.updateRepo(web.id, { appEnv: ['API_URL={api.url}'] }); // no "Runs with": api is part of the ticket
  const [t0] = c.team.proposePlan(p.id, 0, [{ ...c.draft('x'), repo: 'api, web' }]);
  await c.team.approvePlan(p.id);
  await c.team.tick(p.id);
  const t = c.store.getTicket(t0.id)!;
  const port = t.port!;
  const ctx = { team: c.team, sessionId: c.store.sessionForTicket(t.id)!.id, character: 'Amine', role: 'dev' as const, projectId: p.id, ticketId: t.id };
  const body = async (url: string) => (await fetch(url)).text();
  expect(c.opened.at(-1)!.opts.systemPromptAppend).toMatch(/start_app starts web, and with it api from your folder too/);
  expect(c.opened.at(-1)!.opts.systemPromptAppend).toMatch(/run_tests runs its package\.json scripts with repo: "web"/);
  try {
    fs.writeFileSync(path.join(t.worktree!, 'api', 'data.txt'), 'mine'); // not committed yet: the dev tries it first
    const out = await handlers.start_app(ctx, {});
    expect(out).toContain(`running at http://localhost:${port}`);
    expect(out).toContain(`Also running from your folder: api at http://localhost:${port + 10}.`);
    expect(await body(`http://localhost:${port}`)).toBe(`http://localhost:${port + 10}`);
    expect(await body(`http://localhost:${port + 10}`)).toBe('api:mine');
    fs.writeFileSync(path.join(t.worktree!, 'api', 'data.txt'), 'again');
    await handlers.start_app(ctx, {});
    expect(await body(`http://localhost:${port + 10}`)).toBe('api:again');
    const ran = await handlers.run_tests(ctx, { script: 'test', repo: 'web' });
    expect(ran).toMatch(/^npm run test → exit 0/);
    expect(ran).toContain('api said api:again');
    expect(await handlers.run_tests(ctx, { script: 'test', repo: 'mobile' })).toMatch(/Error: no repo "mobile" in your ticket: api or web/);
    expect(await handlers.app_logs(ctx, { repo: 'api' })).not.toMatch(/^Error/);
    // stop_app stops the app and the ticket's API that was started with it.
    await handlers.stop_app(ctx, {});
    await expect(fetch(`http://localhost:${port + 10}`)).rejects.toThrow();

    // The reviewer runs the change from its own copies: what is committed, not what is in the dev's folder.
    git(path.join(t.worktree!, 'api'), ['commit', '-qam', 'again']);
    fs.writeFileSync(path.join(t.worktree!, 'web', 'note.txt'), 'x');
    git(path.join(t.worktree!, 'web'), ['add', '-A']); git(path.join(t.worktree!, 'web'), ['commit', '-qm', 'note']);
    await c.team.setTicketStatus(t.id, 'in_review', 'done', 'Amine', { what: 'both', howTested: 'ran both' });
    const reviewer = c.store.sessionForTicket(t.id, 'reviewer')!;
    const rctx = { ...ctx, sessionId: reviewer.id, character: reviewer.character, role: 'reviewer' as const };
    fs.writeFileSync(path.join(t.worktree!, 'api', 'data.txt'), 'dev edits after the hand-in');
    // The hand-in stopped the dev's app and the API that ran with it.
    await expect(fetch(`http://localhost:${port + 10}`)).rejects.toThrow();
    // An API left running from the dev's folder by a Crewroom that crashed: after a restart it knows nothing of it,
    // and it still holds the port. The reviewer's start stops it instead of failing.
    spawn('node', ['server.js'], { cwd: path.join(t.worktree!, 'api'), env: { ...process.env, PORT: String(port + 10) }, detached: true, stdio: 'ignore' }).unref();
    await vi.waitFor(async () => expect(await body(`http://localhost:${port + 10}`)).toBe('api:dev edits after the hand-in'), { timeout: 5000 });
    (c.apps as unknown as { apps: Map<string, unknown> }).apps.clear();
    (c.team as unknown as { ranFrom: Map<string, string> }).ranFrom.clear();
    const seen = await handlers.start_app(rctx, {});
    expect(seen).toContain(`running at http://localhost:${port + 7}`);
    expect(seen).toContain(`Also running from your folder: api at http://localhost:${port + 10}.`);
    fs.writeFileSync(path.join(reviewer.cwd!, 'api', 'data.txt'), 'reviewer');
    await handlers.start_app(rctx, {});
    expect(await body(`http://localhost:${port + 10}`)).toBe('api:reviewer'); // it is the reviewer's copy that runs
    fs.writeFileSync(path.join(reviewer.cwd!, 'api', 'data.txt'), 'again');
    await handlers.start_app(rctx, {});
    expect(await handlers.run_tests(rctx, { script: 'test', repo: 'web' })).toMatch(/^npm run test → exit 0/);
  } finally {
    await freeOwnPort(port + 10, [path.join(c.home, 'worktrees')]);
    await c.team.abandonTicket(t.id);
  }
  await expect(fetch(`http://localhost:${port + 10}`)).rejects.toThrow();
  expect(fs.existsSync(t.worktree!)).toBe(false);
}, 120000);

test("a teammate's comment on one repo's PR names that PR and its folder, and the answer goes on that PR", async () => {
  const s = await across();
  const [apiPr, webPr] = await s.ready();
  s.github.comments.set(webPr, [{ id: 7, by: 'alice', text: 'Show it in bold?', file: 'page.html', line: 2 }]);
  await s.team.pipeline.poll();
  expect(s.ticket()).toMatchObject({ status: 'changes_needed', failures: 0 });
  const said = s.fakeOf('dev').send.mock.calls.flat().join('\n');
  expect(said).toContain(`alice left a comment on web PR #${webPr}`);
  expect(said).toContain('1. alice on web/page.html line 2');
  await s.team.setTicketStatus(s.ticket().id, 'in_review', 'done', 'Amine', { what: 'Answered.', howTested: 'No change.', replies: [{ comment: 1, reply: 'Bold is kept for errors.' }] });
  expect(s.github.called('reply').map((x) => x.args.slice(0, 3))).toEqual([[s.webDir, 'me/web', webPr]]);
  expect(s.github.called('reply')[0].args[4]).toBe('**Amine**: Bold is kept for errors.');
  // Nothing new was committed: ready again, and Merge goes through both.
  expect(s.ticket().status).toBe('ready_to_merge');
  await s.team.merge(s.ticket().id);
  expect(s.merged()).toEqual([[s.apiDir, apiPr], [s.webDir, webPr]]);
});
