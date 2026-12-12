import { Markdown } from './Markdown';
import { useState } from 'react';
import type { StoredEvent, SwarmEvent } from '../../../shared/types';
import { preview } from '../../../shared/preview';

type ToolResult = Extract<SwarmEvent, { kind: 'tool_result' }>;

/** The most telling argument of a tool call, shown on its one-line summary. */
function mainArg(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const v = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? Object.values(i).find((x) => typeof x === 'string');
  return typeof v === 'string' ? v.split('\n')[0] : '';
}

function LongText({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const p = preview(text);
  return (
    <>
      <pre>{all ? text : p.text}</pre>
      {p.truncated && (
        <button className="linkish" onClick={() => setAll(!all)}>
          {all ? 'Show less' : `Show all (${text.length.toLocaleString()} characters)`}
        </button>
      )}
    </>
  );
}

function Tool({ e, result, active }: { e: Extract<SwarmEvent, { kind: 'tool_call' }>; result?: ToolResult; active: boolean }) {
  // No result and the session isn't working anymore: it was cut off by a stop or an app restart.
  const state = result ? (result.isError ? 'failed' : 'done') : active ? 'running…' : 'interrupted';
  return (
    <details className="tool">
      <summary>
        <span className="tname">{e.name}</span>
        <span className="targ">{mainArg(e.input)}</span>
        <span className={`tstate ${result?.isError ? 'err' : ''}`}>{state}</span>
      </summary>
      <LongText text={JSON.stringify(e.input, null, 2)} />
      {result && <LongText text={result.text || '(no output)'} />}
    </details>
  );
}

export function EventItem({ se, character, results, active }: { se: StoredEvent; character: string; results: Map<string, ToolResult>; active: boolean }) {
  const e = se.event;
  switch (e.kind) {
    case 'user_text':
      return <div className="msg user">{e.text}</div>;
    case 'assistant_text':
      return (
        <div className="msg agent">
          <div className="who">{character}</div>
          <Markdown text={e.text} />
        </div>
      );
    case 'note':
      return <div className="note event-note">{e.text}</div>;
    case 'message_in':
      return <div className="msg message-in"><div className="who">From {e.from}</div><Markdown text={e.text} /></div>;
    case 'tool_call':
      return <Tool e={e} result={results.get(e.toolUseId)} active={active} />;
    case 'turn_done':
      return e.isError
        ? <div className="note err">Turn failed: {e.errorText}</div>
        : <div className="note">{e.stopped ? (e.stoppedBy === 'crewroom' ? 'Stopped by Crewroom' : 'Stopped by you') : 'Done'} · ${e.costUsd.toFixed(3)} so far this session</div>;
    case 'permission':
      return e.decision ? <div className="note">{e.decision === 'allow' ? 'You allowed' : 'You denied'} {e.toolName} {mainArg(e.input)}</div> : null;
    case 'error':
      return <div className="error-row">{e.text}</div>;
    default:
      return null; // session_started, rate_limit (header badge), tool_result (shown inside its tool call)
  }
}

export { mainArg, LongText };
