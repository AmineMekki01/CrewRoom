import { useLayoutEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar';
import { Markdown } from './Markdown';

const FOLD_PX = 220;
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Long text folds to a few lines with "Show more", so a chat stays easy to skim. */
function Folded({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (box.current) setLong(box.current.scrollHeight > FOLD_PX + 40); }, [text]);
  return (
    <>
      <div ref={box} className={`cm-text ${long && !open ? 'folded' : ''}`}><Markdown text={text} /></div>
      {long && <button className="cm-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Show less' : 'Show more'}</button>}
    </>
  );
}

/**
 * One message in a chat (team chat and meetings): avatar, who to whom, a tag (host, ticket) and the time on the
 * first of a group; your own messages as a bubble on the right.
 */
export function ChatMessage({ from, to, at, text, first, tag, onTag }: {
  from: string; to?: string; at: number; text: string; first: boolean;
  tag?: string; onTag?: () => void;
}) {
  if (from === 'you') {
    return (
      <div className={`cm cm-mine ${first ? 'first' : ''}`}>
        {first && <div className="cm-head mine">{to && to !== 'all' && to !== 'room' ? <span className="note">to {to}</span> : null}<span className="cm-time">{time(at)}</span></div>}
        <div className="cm-bubble"><Folded text={text} /></div>
      </div>
    );
  }
  return (
    <div className={`cm ${first ? 'first' : ''}`}>
      <span className="cm-avatar">{first && <Avatar name={from} />}</span>
      <div className="cm-body">
        {first && (
          <div className="cm-head">
            <b>{from}</b>
            {to && to !== 'room' && <span className="note">→ {to === 'you' ? 'you' : to === 'all' ? 'everyone' : to}</span>}
            {tag && (onTag ? <button className="cm-tag" onClick={onTag}>{tag}</button> : <span className="cm-tag">{tag}</span>)}
            <span className="cm-time">{time(at)}</span>
          </div>
        )}
        <Folded text={text} />
      </div>
    </div>
  );
}

/** A day separator: Today, Yesterday, Nov 18. */
export function DaySeparator({ label }: { label: string }) {
  return <div className="cm-day" role="separator"><span>{label}</span></div>;
}
