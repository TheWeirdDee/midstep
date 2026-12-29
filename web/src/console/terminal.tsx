import type { terminalTicket } from '@midstep/contract';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { send, useAction } from '../api.ts';
import { useOwner } from '../session.tsx';
import { Problem, useScroll } from '../ui.tsx';

const KEEP = 100_000;
/* eslint-disable no-control-regex */
/** Colours and cursor movement are left out, and so is everything else that is not text, a tab or a new line. */
const plain = (text: string): string =>
  text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
/* eslint-enable no-control-regex */

/** What the shell wrote, always scrolled to its end. */
function Screen({ text }: { text: string }) {
  const box = useRef<HTMLPreElement>(null);
  const scroll = useScroll(box);
  useEffect(() => {
    if (box.current !== null) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <pre {...scroll} className="screen" role="log" aria-label="Terminal output">
      {text}
    </pre>
  );
}

/**
 * A line at a time: what is typed goes to the shell when Enter is pressed. That is enough for looking around, and it
 * needs no terminal emulator that would run on whatever a job left behind.
 */
export function Terminal({ sessionId, gone }: { sessionId: string; gone: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction(gone);
  const [phase, setPhase] = useState<'closed' | 'opening' | 'open'>('closed');
  const [text, setText] = useState('');
  const [line, setLine] = useState('');
  const [ended, setEnded] = useState<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  /** Lines that were sent before there was a shell to read them. */
  const waiting = useRef<string[]>([]);
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      socket.current?.close();
    };
  }, []);
  // The keyboard goes to where the next thing is typed, and back to the button when the shell has ended.
  const was = useRef(phase);
  useEffect(() => {
    if (was.current === 'closed' && phase === 'opening') field.current?.focus();
    if (was.current === 'open' && phase === 'closed') button.current?.focus();
    was.current = phase;
  }, [phase]);

  const write = (data: string) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(new TextEncoder().encode(data));
    else waiting.current.push(data);
  };
  const over = (why: string) => {
    socket.current = null;
    // What never reached a shell goes back to where it was typed.
    const [unsent] = waiting.current.splice(0);
    if (unsent !== undefined) setLine((now) => (now === '' ? unsent.trimEnd() : now));
    setPhase('closed');
    setEnded(why);
  };
  const open = () =>
    run(async () => {
      setEnded(null);
      setPhase('opening');
      let ticket: string;
      try {
        ({ ticket } = await send<z.infer<typeof terminalTicket>>(me.csrfToken, 'POST', `/api/sessions/${sessionId}/terminal-ticket`));
      } catch (failed) {
        waiting.current = [];
        setPhase('closed');
        throw failed;
      }
      if (!mounted.current) return;
      const url = `${window.location.origin.replace(/^http/, 'ws')}/api/sessions/${sessionId}/terminal`;
      const ws = new WebSocket(url, ['midstep.terminal', ticket]);
      socket.current = ws;
      ws.binaryType = 'arraybuffer';
      const decoder = new TextDecoder();
      ws.onmessage = (event: MessageEvent<ArrayBuffer>) =>
        setText((before) => (before + plain(decoder.decode(event.data, { stream: true }))).slice(-KEEP));
      ws.onclose = (event) => {
        over(event.reason === '' ? 'the connection was lost' : event.reason);
        gone();
      };
      ws.onopen = () => {
        setPhase('open');
        for (const data of waiting.current.splice(0)) ws.send(new TextEncoder().encode(data));
      };
    });

  return (
    <>
      {error !== null && <Problem error={error} />}
      {(phase !== 'closed' || text !== '') && <Screen text={text} />}
      {phase === 'closed' ? (
        <div className={text === '' ? 'screen idle' : 'does'}>
          {ended === null && <p className="muted">A shell in this copy. What is done in it is lost when the copy ends.</p>}
          <button ref={button} type="button" disabled={busy} onClick={open}>
            {ended === null ? 'Open a terminal' : 'Connect again'}
          </button>
          {ended !== null && <p role="status">The terminal ended: {ended}.</p>}
        </div>
      ) : (
        <form
          className="prompt"
          onSubmit={(event) => {
            event.preventDefault();
            write(`${line}\n`);
            setLine('');
          }}
        >
          <label htmlFor="command">Command</label>
          <input
            ref={field}
            id="command"
            className="mono"
            value={line}
            onChange={(e) => setLine(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button type="submit">Send</button>
          <button type="button" className="quiet" disabled={phase !== 'open'} onClick={() => write('\x03')}>
            Stop (Ctrl+C)
          </button>
          <button type="button" className="quiet" disabled={phase !== 'open'} onClick={() => socket.current?.close(1000, 'closed here')}>
            Close
          </button>
          <span className="muted" role="status">
            {phase === 'opening' ? 'Opening the shell. What you send now waits for it.' : ''}
          </span>
        </form>
      )}
    </>
  );
}
