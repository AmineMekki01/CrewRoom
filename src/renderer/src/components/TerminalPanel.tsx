import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { swarm } from '../api';
import type { Theme } from '../theme';

const TERM_THEME = {
  light: { background: '#ffffff', foreground: '#1d2530', cursor: '#2f55d4', selectionBackground: '#2f55d433' },
  night: { background: '#15191f', foreground: '#e4e8ee', cursor: '#7b97f7', selectionBackground: '#7b97f744' },
};

const HEIGHT_KEY = 'crewroom.terminalHeight';

/** An agent session you took over: its Claude session runs in a terminal tab until you hand back. */
/** A terminal tab: a taken-over session, or a login for a new account. */
export interface TakeOver { sessionId?: number; accountId?: number; ptyId: string; title: string }

/**
 * One xterm. With `cwd` it spawns your shell there (and respawns when cwd changes); with `ptyId` it attaches to a
 * terminal main already started (a take-over).
 */
function Term({ cwd, ptyId, theme, visible }: { cwd?: string; ptyId?: string; theme: Theme; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!host.current || (!cwd && !ptyId)) return;
    const term = new Terminal({ fontFamily: "'IBM Plex Mono', 'SF Mono', Menlo, monospace", fontSize: 12.5, cursorBlink: true, theme: TERM_THEME[theme] });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    let id: string | null = ptyId ?? null;
    let disposed = false;
    const offData = swarm.pty.onData((pid, d) => pid === id && term.write(d));
    const offExit = swarm.pty.onExit((pid) => pid === id && term.write(ptyId ? '\r\n[session closed: hand back to let the agent continue]\r\n' : '\r\n[shell exited: switch project or reopen the app for a new one]\r\n'));
    const refit = () => {
      if (!host.current?.offsetParent) return; // hidden tab
      fit.fit();
      if (id) swarm.pty.resize(id, term.cols, term.rows);
    };
    fitRef.current = refit;
    if (ptyId) refit();
    else swarm.pty.spawn(cwd!).then((pid) => {
      if (disposed) return void swarm.pty.kill(pid);
      id = pid;
      refit();
    });
    term.onData((d) => id && swarm.pty.write(id, d));
    const ro = new ResizeObserver(refit);
    ro.observe(host.current);
    return () => {
      disposed = true;
      ro.disconnect();
      offData();
      offExit();
      if (id && !ptyId) swarm.pty.kill(id); // take-over terminals are closed by hand back
      term.dispose();
      termRef.current = null;
    };
  }, [cwd, ptyId]);

  useEffect(() => { if (termRef.current) termRef.current.options.theme = TERM_THEME[theme]; }, [theme]);
  // Focus only when it is shown again, not when it first mounts (the app opening with the terminal open).
  const wasVisible = useRef(visible);
  useEffect(() => { if (visible) { fitRef.current(); if (!wasVisible.current) termRef.current?.focus(); } wasVisible.current = visible; }, [visible]);

  return <div className="terminal-host" ref={host} style={{ display: visible ? 'block' : 'none' }} />;
}

/** Your shell in the project folder, plus a tab per agent session you took over. */
export function TerminalPanel({ cwd, theme, takeOvers, onHandBack, open }: {
  cwd: string | null;
  /** Shown as a drawer under the main view; kept alive (hidden) when closed, so the shell keeps running. */
  open: boolean;
  theme: Theme;
  takeOvers: TakeOver[];
  onHandBack: (t: TakeOver) => void;
}) {
  const [height, setHeight] = useState(() => Number(localStorage.getItem(HEIGHT_KEY)) || 240);
  const [tab, setTab] = useState<string>('shell');
  useEffect(() => { // a new take-over opens its tab; a closed one falls back to the shell
    const last = takeOvers.at(-1);
    if (last && !takeOvers.some((t) => t.ptyId === tab)) setTab(last.ptyId);
    if (!takeOvers.length) setTab('shell');
  }, [takeOvers.map((t) => t.ptyId).join()]);

  const startDrag = (e: React.MouseEvent) => {
    const y0 = e.clientY;
    const h0 = height;
    const move = (ev: MouseEvent) => setHeight(Math.min(Math.max(h0 + y0 - ev.clientY, 80), window.innerHeight - 200));
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      setHeight((h) => (localStorage.setItem(HEIGHT_KEY, String(h)), h));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  if (!cwd && !takeOvers.length) return null;
  const current = takeOvers.find((t) => t.ptyId === tab);
  return (
    <div className="terminal" style={{ height, display: open ? undefined : 'none' }}>
      <div className="terminal-grip" onMouseDown={startDrag} role="separator" aria-label="Resize terminal" />
      {takeOvers.length > 0 && (
        <div className="term-tabs" role="tablist">
          <button role="tab" className={tab === 'shell' ? 'on' : ''} onClick={() => setTab('shell')}>Shell</button>
          {takeOvers.map((t) => (
            <button key={t.ptyId} role="tab" className={tab === t.ptyId ? 'on' : ''} onClick={() => setTab(t.ptyId)}>⌨ {t.title}</button>
          ))}
          {current && <button className="primary hand-back" onClick={() => onHandBack(current)}>{current.sessionId != null ? 'Hand back' : 'Done'}</button>}
        </div>
      )}
      {cwd && <Term cwd={cwd} theme={theme} visible={open && tab === 'shell'} />}
      {takeOvers.map((t) => <Term key={t.ptyId} ptyId={t.ptyId} theme={theme} visible={open && tab === t.ptyId} />)}
    </div>
  );
}
