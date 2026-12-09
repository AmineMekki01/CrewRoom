import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { handlers, crewServer, TOOL_NAMES, type TeamPort, type ToolCtx } from '../src/core/crew/teamTools';
import type { Character } from '../src/shared/types';

const ch = (name: string, roles: string[]): Character => ({ name, tool: 'claude-code', roles, personality: '', file: '', unsupported: false });

function setup(over: Partial<TeamPort> = {}) {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject(fs.mkdtempSync(path.join(os.tmpdir(), 'p-')));
  const team: TeamPort = {
    store,
    characters: () => [ch('Lea', ['lead']), ch('Amine', ['dev']), ch('Kai', ['qa'])],
    proposePlan: (projectId, _lead, drafts) => store.createTickets(projectId, drafts),
    setTicketStatus: async (id, status, notes) => store.updateTicket(id, { status, notes }),
    rosterText: () => '- Amine: #1 (in_progress)',
    sendMessage: () => ({}) as any,
    readMessages: () => [],
    askHuman: () => 1,
    proposeFeatures: () => ({}) as any,
    submitVerdict: async () => ({}) as any,
    submitDesignBrief: () => ({}) as any,
    submitDesignCheck: async () => ({}) as any,
    runTests: async () => '',
    startApp: async () => ({ url: 'http://localhost:4100', also: [] }),
    nativeFor: () => false,
    startNative: async () => '',
    runFlow: async () => '',
    nativeScreenshot: async () => '',
    phoneAppearance: async () => '',
    stopNative: () => undefined,
    stopApp: () => undefined,
    appLogs: () => '',
    remember: () => ({ id: 1 }) as any,
    recall: async () => ({ notes: [], history: [] }),
    history: () => null,
    proposeTicket: () => ({}) as any,
    tellTicket: () => undefined,
    searchAll: async () => [],
    page: () => ({ text: '', next: null }),
    askFromChief: () => '',
    endMeeting: () => undefined,
    updatePlaybook: () => undefined,
    ...over,
  };
  const ctx = (o: Partial<ToolCtx>): ToolCtx => ({ team, sessionId: 1, character: 'Amine', role: 'dev', projectId: p.id, ticketId: null, ...o });
  return { store, p, team, ctx };
}

const plan = { tickets: [{ key: 'a', title: 'Search', spec: 's', acceptance: ['finds notes'], dependsOn: [], assignee: 'Amine' }] };

test('only the lead can create tickets', async () => {
  const { ctx, store, p } = setup();
  expect(await handlers.create_tickets(ctx({ role: 'dev' }), plan)).toMatch(/^Error: only the lead/);
  expect(await handlers.create_tickets(ctx({ role: 'lead', character: 'Lea' }), plan)).toMatch(/1 ticket/);
  expect(store.listTickets(p.id)).toHaveLength(1);
});

test('create_tickets rejects an assignee without the dev role', async () => {
  const { ctx } = setup();
  const bad = { tickets: [{ ...plan.tickets[0], assignee: 'Kai' }] };
  expect(await handlers.create_tickets(ctx({ role: 'lead', character: 'Lea' }), bad)).toMatch(/^Error: .*Kai.*Amine/);
});

test('a dev can only update its own ticket', async () => {
  const { ctx, store, p } = setup();
  const [t] = store.createTickets(p.id, [{ ...plan.tickets[0] }]);
  expect(await handlers.update_ticket(ctx({ ticketId: t.id + 1 }), { id: t.id, status: 'in_review', notes: 'x' })).toMatch(/^Error: you can only update your own ticket/);
  expect(await handlers.update_ticket(ctx({ ticketId: t.id }), { id: t.id, status: 'in_review', notes: 'done' })).toMatch(/in_review/);
  expect(store.getTicket(t.id)!.status).toBe('in_review');
});

test('in_review requires committed work', async () => {
  const { ctx, store, p } = setup({ setTicketStatus: async () => { throw new Error('commit your work first (uncommitted changes)'); } });
  const [t] = store.createTickets(p.id, [{ ...plan.tickets[0] }]);
  expect(await handlers.update_ticket(ctx({ ticketId: t.id }), { id: t.id, status: 'in_review', notes: '' })).toBe('Error: commit your work first (uncommitted changes)');
});

test('get_ticket and list_tickets read tickets; team_status gives the roster', async () => {
  const { ctx, store, p } = setup();
  const [t] = store.createTickets(p.id, [{ ...plan.tickets[0] }]);
  expect(await handlers.get_ticket(ctx({}), { id: t.id })).toContain('finds notes');
  expect(await handlers.get_ticket(ctx({}), { id: 999 })).toMatch(/^Error: no ticket #999/);
  expect(await handlers.list_tickets(ctx({}), {})).toContain(`#${t.id} [planned] Search`);
  expect(await handlers.team_status(ctx({}), {})).toContain('Amine');
});

test('crewServer exposes the crew tool names', () => {
  const { ctx } = setup();
  const s = crewServer(ctx({}));
  expect(s.name).toBe('crew');
  expect(TOOL_NAMES).toEqual(['create_tickets', 'submit_design_brief', 'list_tickets', 'get_ticket', 'update_ticket', 'team_status', 'send_message', 'read_messages', 'ask_human', 'propose_features', 'submit_review', 'submit_design_check', 'run_tests', 'start_app', 'stop_app', 'app_logs', 'start_native', 'run_flow', 'native_screenshot', 'phone_appearance', 'stop_native', 'remember', 'recall', 'get_history', 'propose_ticket', 'search', 'read_session', 'tickets', 'ticket', 'ask', 'tell_ticket', 'end_meeting', 'update_playbook']);
});

test('send_message uses the caller as sender and its ticket by default', async () => {
  const sent: unknown[] = [];
  const { ctx } = setup({ sendMessage: (...a: unknown[]) => { sent.push(a); return {} as any; } });
  expect(await handlers.send_message(ctx({ ticketId: 4 }), { to: 'Nora', text: 'hi' })).toMatch(/Sent to Nora/);
  expect(sent[0]).toEqual([expect.any(Number), 'Amine', 'Nora', 'hi', 4]);
});

test('send_message reports a paused pair as an error', async () => {
  const { ctx } = setup({ sendMessage: () => { throw new Error('you and Nora are paused'); } });
  expect(await handlers.send_message(ctx({}), { to: 'Nora', text: 'hi' })).toBe('Error: you and Nora are paused');
});

test('read_messages lists unread messages', async () => {
  const { ctx } = setup({ readMessages: () => [{ id: 1, projectId: 1, ticketId: 2, from: 'Nora', to: 'Amine', text: 'use FlatList', at: 0, readAt: null }] });
  expect(await handlers.read_messages(ctx({}), {})).toContain('Nora (#2): use FlatList');
});

test('ask_human files a question and returns at once', async () => {
  const asked: unknown[] = [];
  const { ctx } = setup({ askHuman: (...a: unknown[]) => { asked.push(a); return 7; } });
  expect(await handlers.ask_human(ctx({ sessionId: 3 }), { text: 'Which sort is default?', options: ['date', 'title'] }))
    .toBe('Asked. The answer will arrive as a message from you.');
  expect(asked[0]).toEqual([expect.any(Number), 3, 'Amine', 'Which sort is default?', ['date', 'title']]);
});

test('only the ideation lead can propose features', async () => {
  const got: unknown[] = [];
  const { ctx } = setup({ proposeFeatures: (...a: unknown[]) => { got.push(a); return { id: 1 } as any; } });
  const features = [{ title: 'Search', problem: 'p', approach: 'a', effort: 'S', risks: 'r' }];
  expect(await handlers.propose_features(ctx({ role: 'dev' }), { features })).toMatch(/^Error: only the lead of an ideation run/);
  expect(await handlers.propose_features(ctx({ role: 'ideator', character: 'Lea', sessionId: 9 }), { features })).toMatch(/1 feature/);
  expect(got[0]).toEqual([expect.any(Number), 9, features]);
});

test('only reviewer and qa can submit a review', async () => {
  const got: unknown[] = [];
  const { ctx } = setup({ submitVerdict: async (...a: unknown[]) => { got.push(a); return {} as any; } });
  expect(await handlers.submit_review(ctx({ role: 'dev', ticketId: 1 }), { verdict: 'approved', notes: '' })).toMatch(/^Error: only the reviewer or QA/);
  expect(await handlers.submit_review(ctx({ role: 'reviewer', character: 'Lea', ticketId: 1 }), { summary: 'Good.', findings: [] }))
    .toMatch(/posted on the PR/);
  expect(got).toHaveLength(1);
});

test('submit_review passes scenarios through', async () => {
  const got: any[] = [];
  const { ctx } = setup({ submitVerdict: async (_c: unknown, v: unknown) => { got.push(v); return {} as any; } });
  await handlers.submit_review(ctx({ role: 'qa', character: 'Kai', ticketId: 1 }), { verdict: 'changes_needed', notes: 'broken', scenarios_passed: 3, scenarios_total: 5 });
  expect(got[0]).toEqual({ ok: false, notes: 'broken', scenarios: { passed: 3, total: 5 } });
});

test('a verdict error comes back as text', async () => {
  const { ctx } = setup({ submitVerdict: async () => { throw new Error("#1 isn't waiting for a review right now."); } });
  expect(await handlers.submit_review(ctx({ role: 'reviewer', ticketId: 1 }), { summary: 'ok', findings: [] })).toBe("Error: #1 isn't waiting for a review right now.");
});

test('start_app needs an app command, and only devs and QA run apps', async () => {
  const { ctx } = setup({ startApp: async () => { throw new Error("the app command isn't set. Ask the user (ask_human) to set it on the Board."); } });
  expect(await handlers.start_app(ctx({ role: 'dev', ticketId: 1 }), {})).toMatch(/^Error: the app command isn't set/);
  expect(await handlers.start_app(ctx({ role: 'lead' }), {})).toMatch(/^Error: only devs, reviewers and QA/);
});

test('start_app returns the URL to open', async () => {
  const { ctx } = setup({ startApp: async () => ({ url: 'http://localhost:4105', also: [] }) });
  expect(await handlers.start_app(ctx({ role: 'qa', ticketId: 1 }), {})).toMatch(/http:\/\/localhost:4105/);
});

test('reviewers can start the app (they must run it before their verdict)', async () => {
  const calls: unknown[] = [];
  const { ctx } = setup({ startApp: async (c: any) => { calls.push(c.role); return { url: 'http://localhost:4107', also: [] }; } });
  expect(await handlers.start_app(ctx({ role: 'reviewer', ticketId: 1 }), {})).toMatch(/http:\/\/localhost:4107/);
  expect(calls).toEqual(['reviewer']);
});

test('update_playbook records the change as the calling character; chats and meetings only read it', async () => {
  const calls: unknown[] = [];
  const { ctx } = setup({ updatePlaybook: (c, section, text, reason) => { calls.push([c.character, section, text, reason]); } });
  expect(await handlers.update_playbook(ctx({ character: 'Kai', role: 'qa' }), { section: 'check', text: 'npm test', reason: 'The e2e needs PORT' }))
    .toMatch(/^Updated[\s\S]*agents that start from now on/i);
  expect(await handlers.update_playbook(ctx({ character: 'Kai', role: 'qa' }), { section: 'check', text: '  ', reason: 'r' })).toMatch(/^Error.*user/);
  expect(calls).toEqual([['Kai', 'check', 'npm test', 'The e2e needs PORT']]);
  expect(await handlers.update_playbook(ctx({ role: 'chat' }), { section: 'check', text: 'x', reason: 'r' })).toMatch(/^Error/);
  expect(await handlers.update_playbook(ctx({ role: 'meeting' }), { section: 'check', text: 'x', reason: 'r' })).toMatch(/^Error/);
});

test('a reviewer has to go through every acceptance criterion', async () => {
  const { store, ctx, p } = setup() as any;
  const [t] = store.createTickets(p.id, [{ key: 'a', title: 'A', spec: 's', acceptance: ['works', 'is fast'], dependsOn: [], assignee: 'Amine' }]);
  expect(await handlers.submit_review(ctx({ role: 'reviewer', ticketId: t.id }), { summary: 'ok', findings: [] })).toMatch(/^Error: go through every acceptance criterion in criteria/);
  expect(await handlers.submit_review(ctx({ role: 'reviewer', ticketId: t.id }), { summary: 'ok', findings: [], criteria: [{ criterion: 'works', met: true, proof: 'test' }] })).toMatch(/^Error: go through every acceptance criterion in criteria \(missing: is fast\)/);
});

test('criteria match however the reviewer writes them (checkbox, case, final period, numbering)', async () => {
  const { store, ctx, p } = setup({ submitVerdict: async () => ({}) as any }) as any;
  const [t] = store.createTickets(p.id, [{ key: 'a', title: 'A', spec: 's', acceptance: ['Works offline.', '`npm test` passes'], dependsOn: [], assignee: 'Amine' }]);
  expect(await handlers.submit_review(ctx({ role: 'reviewer', ticketId: t.id }), { summary: 'ok', findings: [],
    criteria: [{ criterion: '- [ ] works offline', met: true, proof: 'x' }, { criterion: '2. npm test passes', met: true, proof: 'y' }] })).not.toMatch(/^Error/);
});
