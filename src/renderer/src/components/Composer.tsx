import { useState } from 'react';

export function Composer({ running, onSend, onStop }: { running: boolean; onSend: (t: string) => void; onStop: () => void }) {
  const [text, setText] = useState('');
  const send = () => {
    if (!text.trim()) return;
    onSend(text);
    setText('');
  };
  return (
    <div className="composer">
      <textarea
        value={text}
        rows={Math.min(8, text.split('\n').length)}
        placeholder="Message the agent (Enter to send, Shift+Enter for a new line)"
        aria-label="Message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            send();
          }
        }}
      />
      <button className="primary" onClick={send} disabled={!text.trim()}>Send</button>
      {running && <button onClick={onStop}>Stop</button>}
    </div>
  );
}
