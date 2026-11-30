/** The same tool call with the same input this many times in a row looks like a loop. */
export const REPEAT_LIMIT = 5;
/** This many tool calls without a commit (a dev) or on one ticket (others) looks like work going nowhere. */
export const CALL_LIMIT = 150;
/** QA and reviewers: a thorough check takes 100-140 calls, and they don't commit. */
export const CHECK_CALL_LIMIT = 250;
/** Steps that are repeated on purpose (tabbing through a sheet, waiting for a screen) get more room before they look like a loop. */
const REPEATABLE = /browser_(press_key|wait_for|mouse_wheel|navigate_back)$/;
const REPEATABLE_LIMIT = 20;

// `git commit`, also with options before it (git -C dir commit); from any tool that runs commands.
const COMMIT = /\bgit\s+(-\S+(\s+[^-\s]\S*)?\s+)*commit\b/;

/** What a call did, short: "Bash: npm test", "Read: App.js". */
function describe(name: string, input: Record<string, unknown>): string {
  const what = input.command ?? input.file_path ?? input.url ?? input.pattern ?? input.script;
  const short = name.replace(/^mcp__\w+__/, '');
  return what == null ? short : `${short}: ${String(what).replace(/\s+/g, ' ').slice(0, 80)}`;
}

/** Counts each session's tool calls and says when one looks stuck. */
export class StuckWatch {
  private s = new Map<number, { last: string; repeat: number; calls: number }>();

  /** A tool call by a session; why it looks stuck, or null. */
  call(sessionId: number, role: string, name: string, input: Record<string, unknown>): string | null {
    const st = this.s.get(sessionId) ?? { last: '', repeat: 0, calls: 0 };
    const key = `${name} ${JSON.stringify(input)}`;
    st.repeat = key === st.last ? st.repeat + 1 : 1;
    st.last = key;
    st.calls = role === 'dev' && COMMIT.test(String(input.command ?? '')) ? 0 : st.calls + 1;
    this.s.set(sessionId, st);
    if (st.repeat >= (REPEATABLE.test(name) ? REPEATABLE_LIMIT : REPEAT_LIMIT)) return `ran the same step ${st.repeat} times in a row (${describe(name, input)})`;
    if (st.calls >= (role === 'dev' ? CALL_LIMIT : CHECK_CALL_LIMIT)) return `made ${st.calls} tool calls ${role === 'dev' ? 'without a commit' : 'on this ticket'}`;
    return null;
  }

  /** Starts the counts again (the user let it continue). */
  reset(sessionId: number): void {
    this.s.delete(sessionId);
  }
}
