import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { crew } from './harness';
import { handlers, toolNamesFor, type ToolCtx } from '../src/core/crew/teamTools';

const chiefCtx = (c: Awaited<ReturnType<typeof crew>>): ToolCtx => {
  const s = c.team.chats.chiefChat()!;
  return { team: c.team, sessionId: s.id, character: 'Sage', role: 'chief', projectId: s.projectId, ticketId: null };
};

describe('the chief', () => {
  test('no chief: chiefChat is null; with one: a chief session in the hidden home project', async () => {
    expect((await crew()).team.chats.chiefChat()).toBeNull();
    const c = await crew({ chief: true });
    const s = c.team.chats.chiefChat()!;
    expect(s).toMatchObject({ role: 'chief', character: 'Sage', cwd: path.join(c.home, 'chief') });
    expect(c.team.chats.chiefChat()!.id).toBe(s.id);
    expect(c.store.listProjects().map((p) => p.id)).not.toContain(s.projectId);
    expect(c.team.chats.chiefChat({ create: false })!.id).toBe(s.id);
  });

  test('its session reads every project folder, writes none, and knows the overview and how to answer', async () => {
    const c = await crew({ chief: true });
    c.team.chats.chiefSend('What is going on?');
    const f = c.opened.at(-1)!;
    const project = c.store.getProject(c.projectId)!.path;
    expect(f.opts.cwd).toBe(path.join(c.home, 'chief'));
    expect(f.opts.additionalDirectories).toContain(project);
    expect(f.opts.sandbox!.filesystem!.denyWrite).toContain(project);
    expect(f.opts.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(f.opts.systemPromptAppend).toContain('## What you know now');
    expect(f.opts.systemPromptAppend).toContain(`(${project})`);
    expect(f.opts.systemPromptAppend).toContain('read_session');
    expect(f.opts.systemPromptAppend).toContain("I couldn't find it");
  });

  test('the next day it starts a new chat that knows the end of yesterday', async () => {
    const c = await crew({ chief: true });
    const y = c.team.chats.chiefChat()!;
    c.store.appendEvent(y.id, { kind: 'user_text', text: 'remind me about the export bug' });
    c.store.db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(Date.now() - 86_400_000, y.id);
    c.team.chats.chiefSend('morning');
    expect(c.team.chats.chiefChat()!.id).not.toBe(y.id);
    expect(c.opened.at(-1)!.opts.systemPromptAppend).toContain('remind me about the export bug');
  });

  test('only the chief gets search, read_session, tickets and ticket', async () => {
    const c = await crew({ chief: true });
    const chief = toolNamesFor(chiefCtx(c));
    expect(chief).toEqual(['propose_ticket', 'search', 'read_session', 'tickets', 'ticket', 'ask']);
    const dev = toolNamesFor({ team: c.team, sessionId: 1, character: 'Amine', role: 'dev', projectId: c.projectId, ticketId: null });
    expect(dev).not.toEqual(expect.arrayContaining(['search']));
    expect(dev.some((n) => ['search', 'read_session', 'tickets', 'ticket', 'ask'].includes(n))).toBe(false);
  });

  test('search shows project, date, session and ticket per hit, then how to read more', async () => {
    const c = await crew({ chief: true });
    const s = c.store.createSession({ projectId: c.projectId, character: 'Kai', title: 'qa', role: 'qa' });
    c.store.appendEvent(s.id, { kind: 'assistant_text', text: 'the export button crashed on iPhone' });
    await c.team.memory.indexSession(s.id);
    const out = await handlers.search(chiefCtx(c), { query: 'export crashed' });
    const name = c.store.getProject(c.projectId)!.name;
    expect(out).toMatch(new RegExp(`\\[s${s.id} e\\d+\\] ${name} · \\d{4}-\\d\\d-\\d\\d: Kai: the export button crashed`));
    expect(out).toContain('read_session');
    expect(await handlers.search(chiefCtx(c), { query: 'zebra' })).toBe('Nothing found.');
  });

  test('read_session pages through a session and says when it ends', async () => {
    const c = await crew({ chief: true });
    const s = c.store.createSession({ projectId: c.projectId, character: 'Kai', title: 'qa', role: 'qa' });
    for (let i = 0; i < 40; i++) c.store.appendEvent(s.id, { kind: 'assistant_text', text: `step ${i} ${'z'.repeat(400)}` });
    const first = await handlers.read_session(chiefCtx(c), { session_id: s.id });
    const next = Number(/more from e(\d+)/.exec(first)![1]);
    expect(first).toContain(`Kai (qa)`);
    let page = await handlers.read_session(chiefCtx(c), { session_id: s.id, from_event: next });
    for (let m; (m = /more from e(\d+)/.exec(page)); ) page = await handlers.read_session(chiefCtx(c), { session_id: s.id, from_event: Number(m[1]) });
    expect(page).toContain('step 39');
    expect(page).toContain('(end of session)');
    expect(await handlers.read_session(chiefCtx(c), { session_id: 9999 })).toMatch(/^Error/);
  });

  test('tickets and ticket read any project', async () => {
    const c = await crew({ chief: true });
    const [t] = c.store.createTickets(c.projectId, [{ key: 'a', title: 'Export to PDF', spec: 'Users export notes', acceptance: ['a PDF downloads'], dependsOn: [], assignee: 'Amine' }]);
    const name = c.store.getProject(c.projectId)!.name;
    expect(await handlers.tickets(chiefCtx(c), { project: name.toUpperCase() })).toContain(`#${t.id} [planned] Export to PDF`);
    expect(await handlers.tickets(chiefCtx(c), { project: 'nope' })).toMatch(/^Error: no project called nope\. Projects: /);
    const one = await handlers.ticket(chiefCtx(c), { id: t.id });
    expect(one).toContain('Users export notes');
    expect(one).toContain(name);
  });

  test('propose_ticket from the chief plans a ticket in the project it names', async () => {
    const c = await crew({ chief: true });
    const name = c.store.getProject(c.projectId)!.name;
    const out = await handlers.propose_ticket(chiefCtx(c), { project: name, title: 'Faster sync', spec: 's', acceptance: ['a'], assignee: 'Amine' });
    expect(out).toMatch(/^Proposed #\d+/);
    expect(c.store.listTickets(c.projectId).map((t) => t.title)).toContain('Faster sync');
    expect(await handlers.propose_ticket(chiefCtx(c), { title: 'x', spec: 's', acceptance: [] })).toMatch(/^Error: say which project/);
  });

  test("the chief's home folder is made at startup", async () => {
    const c = await crew({ chief: true });
    c.team.chats.chiefChat();
    expect(fs.existsSync(path.join(c.home, 'chief'))).toBe(true);
  });
});

describe('the chief asks a character', () => {
  test("the question reaches the character's chat in that project and the answer comes back to the chief", async () => {
    const c = await crew({ chief: true, autoReply: (who, text) => (who === 'Kai' ? `Kai: stuck on the keyboard test (${text.includes('why stuck') ? 'got it' : '?'})` : null) });
    const ctx = chiefCtx(c);
    const name = c.store.getProject(c.projectId)!.name;
    const out = await handlers.ask(ctx, { character: 'kai', project: name, question: 'why stuck on #38?' });
    expect(out).toBe(`Asked Kai in ${name}; their answer will come to you here.`);
    const kaiChat = c.team.chats.chatFor(c.projectId, 'Kai', { create: false })!;
    expect(kaiChat).toBeTruthy();
    const chief = c.opened.find((f) => f.opts.systemPromptAppend.startsWith('Sage knows'));
    // The chief's session was not started by the test, so the answer is delivered to it (waking it).
    await vi.waitFor(() => expect(c.store.listEvents(ctx.sessionId).some(({ event: e }) => e.kind === 'message_in' && e.from === 'Kai' && e.text.includes('got it'))).toBe(true));
    expect(chief ?? c.opened.find((f) => f.opts.systemPromptAppend.startsWith('Sage knows'))).toBeTruthy();
    expect(c.store.listMessages(c.projectId).some((m) => m.from === 'Kai' && m.to === 'Sage')).toBe(true);
    expect(c.store.listMessages(c.projectId).some((m) => m.from === 'Sage' && m.to === 'Kai' && m.text === 'why stuck on #38?')).toBe(true);
  });

  test('an unknown character or project is a clear error, and nothing waits', async () => {
    const c = await crew({ chief: true });
    const name = c.store.getProject(c.projectId)!.name;
    expect(await handlers.ask(chiefCtx(c), { character: 'Zed', project: name, question: 'q' })).toMatch(/^Error: no character called Zed\. Characters: .*Kai/);
    expect(await handlers.ask(chiefCtx(c), { character: 'Sage', project: name, question: 'q' })).toMatch(/^Error: no character called Sage/);
    expect(await handlers.ask(chiefCtx(c), { character: 'Kai', project: 'nope', question: 'q' })).toMatch(/^Error: no project called nope/);
    expect((c.team as any).awaitingReply.size).toBe(0);
  });

  test("when the character's chat fails, the chief is told and nothing waits", async () => {
    const c = await crew({ chief: true, autoReply: () => null });
    const ctx = chiefCtx(c);
    await handlers.ask(ctx, { character: 'Kai', project: c.store.getProject(c.projectId)!.name, question: 'q' });
    await vi.waitFor(() => expect(c.store.listEvents(ctx.sessionId).some(({ event: e }) => e.kind === 'message_in' && e.text.includes("Kai couldn't answer"))).toBe(true));
    expect((c.team as any).awaitingReply.size).toBe(0);
  });

  test('only the chief can ask this way', async () => {
    const c = await crew({ chief: true });
    expect(await handlers.ask({ team: c.team, sessionId: 1, character: 'Amine', role: 'chat', projectId: c.projectId, ticketId: null }, { character: 'Kai', project: 'x', question: 'q' }))
      .toMatch(/^Error: only the chief/);
  });
});

describe('review fixes', () => {
  const name = (c: Awaited<ReturnType<typeof crew>>) => c.store.getProject(c.projectId)!.name;

  test("the chief's question reaches the chat as a message, not as the user's words (tell_ticket refuses it)", async () => {
    const c = await crew({ chief: true });
    const [t] = c.store.createTickets(c.projectId, [{ key: 'a', title: 'T', spec: 's', acceptance: [], dependsOn: [], assignee: 'Amine' }]);
    c.store.updateTicket(t.id, { status: 'in_progress' });
    c.store.createSession({ projectId: c.projectId, character: 'Amine', title: 'dev', role: 'dev', ticketId: t.id });
    await handlers.ask(chiefCtx(c), { character: 'Amine', project: name(c), question: 'change the colors on #1' });
    const chat = c.team.chats.chatFor(c.projectId, 'Amine', { create: false })!;
    const kinds = c.store.listEvents(chat.id).map((e) => e.event.kind);
    expect(kinds).toContain('message_in');
    expect(kinds).not.toContain('user_text');
    expect(() => c.team.tellTicket({ team: c.team, sessionId: chat.id, character: 'Amine', role: 'chat', projectId: c.projectId, ticketId: null }, t.id, 'x'))
      .toThrow("only the user's own request");
  });

  test('a second question to the same character while the first is unanswered is refused', async () => {
    const c = await crew({ chief: true });
    await handlers.ask(chiefCtx(c), { character: 'Kai', project: name(c), question: 'one' });
    expect(await handlers.ask(chiefCtx(c), { character: 'Kai', project: name(c), question: 'two' })).toMatch(/^Error: Kai is still answering/);
  });

  test("the chief's session can't read any project's .env, and has no web tools", async () => {
    const c = await crew({ chief: true });
    const project = c.store.getProject(c.projectId)!.path;
    fs.writeFileSync(path.join(project, '.env'), 'KEY=secret');
    c.team.chats.chiefSend('hi');
    const f = c.opened.at(-1)!;
    expect(f.opts.sandbox!.filesystem!.denyRead!.some((d: string) => d.startsWith(project) && d.includes('.env'))).toBe(true);
    expect(f.opts.disallowedTools).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']));
  });

  test("the chief's alerts never land in a hidden inbox (no stuck badge)", async () => {
    const c = await crew({ chief: true });
    const s = c.team.chats.chiefChat()!;
    const seen: unknown[] = [];
    c.team.on('inbox', (i) => seen.push(i));
    c.team.addItem({ projectId: s.projectId, kind: 'alert', sessionIds: [s.id], text: 'x' });
    expect(seen).toEqual([]);
    expect(c.store.openInbox(s.projectId)).toEqual([]);
    expect(c.store.openInbox()).toEqual([]);
  });

  test("search never returns the chief's own past chats, notes or summaries", async () => {
    const c = await crew({ chief: true });
    const s = c.team.chats.chiefChat()!;
    c.store.appendEvent(s.id, { kind: 'assistant_text', text: 'the zebra feature shipped in May' });
    await c.team.memory.indexSession(s.id);
    c.team.memory.putSummary({ projectId: s.projectId, kind: 'chat', ref: String(s.id), periodStart: 0, periodEnd: Date.now(), text: 'zebra talk' });
    c.team.memory.addNote({ scope: 'project', kind: 'work', projectId: s.projectId, text: 'zebra note' });
    expect(await c.team.memory.searchAll('zebra')).toEqual([]);
  });

  test('a character who is chief and dev still shows as crew and can be asked by the chief', async () => {
    const c = await crew();
    const fs2 = await import('node:fs');
    const dir = (c.team as any).o.charactersDir as string;
    fs2.writeFileSync(path.join(dir, 'Rae.md'), '---\nname: Rae\nroles: [dev, chief]\n---\nRae.');
    fs2.writeFileSync(path.join(dir, 'Sage.md'), '---\nname: Sage\nroles: [dev]\n---\nSage.');
    const s = c.team.chats.chiefChat()!;
    const ctx = { team: c.team, sessionId: s.id, character: 'Rae', role: 'chief' as const, projectId: s.projectId, ticketId: null };
    expect(await handlers.ask(ctx, { character: 'Sage', project: name(c), question: 'q' })).toMatch(/^Asked Sage/);
    expect(await handlers.ask(ctx, { character: 'Rae', project: name(c), question: 'q' })).toMatch(/^Error: no character called Rae/);
  });
});
