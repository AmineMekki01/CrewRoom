import { useState, type ReactNode } from 'react';

/** Enter sends. While the agent works, Send is a nudge (read at its next step); Stop & send interrupts first. */
export function Composer({ running, onSend, onRedirect, onStop, placeholder, prefix }: {
  running: boolean;
  onSend: (t: string) => void;
  onRedirect?: (t: string) => void;
  onStop?: () => void;
  placeholder?: string;
  /** Shown inside the box before the text (who it goes to). */
  prefix?: ReactNode;
}) {
  const [text, setText] = useState('');
  const submit = (fn: (t: string) => void) => {
    if (!text.trim()) return;
    fn(text);
    setText('');
  };
  return (
    <div className={`composer ${prefix ? 'with-prefix' : ''}`}>
      {prefix && <div className="composer-prefix">{prefix}</div>}
      <textarea
        value={text}
        rows={Math.min(8, text.split('\n').length)}
        placeholder={placeholder ?? (running ? 'Nudge: read at its next step (Enter to send)' : 'Message the agent (Enter to send, Shift+Enter for a new line)')}
        aria-label="Message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit(onSend);
          }
        }}
      />
      <button className="primary" onClick={() => submit(onSend)} disabled={!text.trim()}>{running ? 'Nudge' : 'Send'}</button>
      {running && onRedirect && <button onClick={() => submit(onRedirect)} disabled={!text.trim()} title="Interrupt now, then send">Stop & send</button>}
      {running && onStop && <button onClick={onStop}>Stop</button>}
    </div>
  );
}
