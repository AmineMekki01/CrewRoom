import { z } from 'zod';
import type { Handler } from './teamTools';

/** Tools that run things for an agent through Crewroom: package scripts, its app, and the iPhone Simulator for phone checks. */
export const appShapes = {
  run_tests: {
    script: z.string().describe('A script in package.json, e.g. "test" or "test:e2e"'),
    install_browsers: z.boolean().optional().describe('Run npx playwright install chromium first (only if the run says a browser is missing)'),
    repo: z.string().optional().describe('Only when your ticket changes several repos: the repo whose package.json has the script'),
  },
  start_app: {},
  stop_app: {},
  app_logs: { repo: z.string().optional().describe('A repo your app runs with: its output, not your own app\'s') },
  start_native: {},
  run_flow: {
    flow: z.string().describe('Maestro steps in YAML, one "- step" per line (no appId header: Crewroom adds it), e.g. - tapOn: "New note.*" / - inputText: "Milk" / - assertVisible: "Saved"'),
  },
  native_screenshot: { name: z.string().optional().describe('A short name, e.g. "discard prompt"') },
  phone_appearance: { mode: z.enum(['light', 'dark']) },
  stop_native: {},
};

export const appDescribe: Record<keyof typeof appShapes, string> = {
  run_tests: 'Run a package.json script (tests, e2e, build) in your folder. Crewroom runs it where ports and browsers work, which your shell cannot. Returns the exit code and output.',
  start_app: 'Start the app from your folder on your own port and get its URL (open it with the browser tools).',
  stop_app: 'Stop your app.',
  app_logs: 'The last lines of your app\'s output (errors, build problems).',
  start_native: 'Phone check: open your running app (start_app first) in the iPhone Simulator, in Expo Go. One ticket at a time on this Mac.',
  run_flow: 'Phone check: run Maestro steps on the app in the simulator (tap, type, assert, screenshot). Returns each step\'s result.',
  native_screenshot: 'Phone check: save the phone\'s screen to the ticket\'s proof.',
  phone_appearance: 'Phone check: switch the phone to light or dark mode (as in iOS Settings), live, to check how the app follows it.',
  stop_native: 'Phone check: free the simulator when you are done (also done after your verdict).',
};

export const appHandlers: Record<keyof typeof appShapes, Handler> = {
  async run_tests(ctx, { script, install_browsers, repo }: { script: string; install_browsers?: boolean; repo?: string }) {
    try {
      return await ctx.team.runTests(ctx, script, install_browsers, repo);
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async start_native(ctx) {
    try { return await ctx.team.startNative(ctx); } catch (e) { return `Error: ${(e as Error).message}`; }
  },
  async run_flow(ctx, i: { flow: string }) {
    try { return await ctx.team.runFlow(ctx, i.flow); } catch (e) { return `Error: ${(e as Error).message}`; }
  },
  async native_screenshot(ctx, i: { name?: string }) {
    try { return await ctx.team.nativeScreenshot(ctx, i.name); } catch (e) { return `Error: ${(e as Error).message}`; }
  },
  async phone_appearance(ctx, i: { mode: 'light' | 'dark' }) {
    try { return await ctx.team.phoneAppearance(ctx, i.mode); } catch (e) { return `Error: ${(e as Error).message}`; }
  },
  async stop_native(ctx) {
    ctx.team.stopNative(ctx);
    return 'Stopped: the simulator is free for the next ticket.';
  },
  async start_app(ctx) {
    if (ctx.role !== 'dev' && ctx.role !== 'qa' && ctx.role !== 'reviewer') return 'Error: only devs, reviewers and QA run the app.';
    try {
      const { url, also } = await ctx.team.startApp(ctx);
      // What runs with the app: a ticket's own repos from the caller's copy, the rest from their main branch.
      const list = (own: boolean) => also.filter((a) => !!a.own === own).map((a) => `${a.name} at ${a.url}`);
      const [mine, main] = [list(true), list(false)];
      const with_ = [
        mine.length ? ` Also running from your folder: ${mine.join(', ')}.` : '',
        main.length ? ` Also running: ${main.join(', ')} (${main.length > 1 ? 'their' : 'its'} main branch, not part of your change).` : '',
      ].join('');
      return `The app is running at ${url}.${with_} Open it with the browser tools. Call stop_app when you're done.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async stop_app(ctx) {
    ctx.team.stopApp(ctx);
    return 'Stopped.';
  },
  async app_logs(ctx, a: { repo?: string } = {}) {
    try { return ctx.team.appLogs(ctx, a.repo) || '(no output yet)'; } catch (e) { return `Error: ${(e as Error).message}`; }
  },
};
