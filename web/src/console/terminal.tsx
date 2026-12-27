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
export function Terminal({ sessionId }: { sessionId: string }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction();
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [text, setText] = useState('');
  const [line, setLine] = useState('');
  const [ended, setEnded] = useState<string | null>(null);

  useEffect(() => () => socket?.close(), [socket]);

  const open = () =>
    run(async () => {
      setEnded(null);
      setText('');
      const { ticket } = await send<z.infer<typeof terminalTicket>>(me.csrfToken, 'POST', `/api/sessions/${sessionId}/terminal-ticket`);
      const url = `${window.location.origin.replace(/^http/, 'ws')}/api/sessions/${sessionId}/terminal`;
      const ws = new WebSocket(url, ['midstep.terminal', ticket]);
      ws.binaryType = 'arraybuffer';
      const decoder = new TextDecoder();
      ws.onmessage = (event: MessageEvent<ArrayBuffer>) =>
        setText((before) => (before + plain(decoder.decode(event.data, { stream: true }))).slice(-KEEP));
      ws.onclose = (event) => {
        setSocket(null);
        setEnded(event.reason === '' ? 'the connection was closed' : event.reason);
      };
      await new Promise<void>((resolve) => {
        ws.onopen = () => {
          setSocket(ws);
          resolve();
        };
        ws.onerror = () => resolve();
      });
    });

  return (
    <>
      {error !== null && <Problem error={error} />}
      {(socket !== null || text !== '') && <Screen text={text} />}
      {socket === null ? (
        <>
          {ended !== null && <p role="status">The terminal ended: {ended}.</p>}
          <button type="button" disabled={busy} onClick={open}>
            {busy ? 'Opening…' : 'Open a terminal'}
          </button>
        </>
      ) : (
        <form
          className="prompt"
          onSubmit={(event) => {
            event.preventDefault();
            socket.send(new TextEncoder().encode(`${line}\n`));
            setLine('');
          }}
        >
          <label htmlFor="command">Command</label>
          <input
            id="command"
            className="mono"
            value={line}
            onChange={(e) => setLine(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button type="submit">Send</button>
          <button type="button" className="quiet" onClick={() => socket.send(new Uint8Array([3]))}>
            Stop (Ctrl+C)
          </button>
          <button type="button" className="quiet" onClick={() => socket.close(1000)}>
            Close
          </button>
        </form>
      )}
    </>
  );
}
