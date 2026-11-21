import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { swarm } from '../api';

const HEIGHT_KEY = 'crewroom.terminalHeight';

/** Your own shell in the selected project's folder. Respawns when the project changes. */
export function TerminalPanel({ cwd }: { cwd: string | null }) {
  const host = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(() => Number(localStorage.getItem(HEIGHT_KEY)) || 240);

  useEffect(() => {
    if (!cwd || !host.current) return;
    const term = new Terminal({
      fontFamily: "'SF Mono', Menlo, monospace", fontSize: 12.5, cursorBlink: true,
      theme: { background: '#161c27', foreground: '#e6e9ef' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    let id: string | null = null;
    let disposed = false;
    const offData = swarm.pty.onData((pid, d) => pid === id && term.write(d));
    const offExit = swarm.pty.onExit((pid) => pid === id && term.write('\r\n[shell exited — switch project or reopen the app for a new one]\r\n'));
    const refit = () => {
      fit.fit();
      if (id) swarm.pty.resize(id, term.cols, term.rows);
    };
    swarm.pty.spawn(cwd).then((pid) => {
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
      if (id) swarm.pty.kill(id);
      term.dispose();
    };
  }, [cwd]);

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

  if (!cwd) return null;
  return (
    <div className="terminal" style={{ height }}>
      <div className="terminal-grip" onMouseDown={startDrag} role="separator" aria-label="Resize terminal" />
      <div className="terminal-host" ref={host} />
    </div>
  );
}
