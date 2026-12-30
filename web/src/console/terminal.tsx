import type { terminalTicket } from '@midstep/contract';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { send, useAction } from '../api.ts';
import { readPaste, type Pasted } from '../paste.ts';
import { useOwner } from '../session.tsx';
import { Output, Problem, Time, useScroll } from '../ui.tsx';

const KEEP = 100_000;
/** Each goes into the field and waits there for Enter. None of them changes anything. */
const EXAMPLES = [
  { name: 'Processes', command: 'ps -eo pid,etime,args' },
  { name: 'Files of the job', command: 'ls -la ~/_work/*/*' },
  { name: 'Changes in the checkout', command: 'git -C ~/_work/*/* status --short' },
] as const;
const DEMO_EXAMPLE = {
  name: 'Orders in Postgres',
  command:
    '"$(ls -d /usr/lib/postgresql/*/bin | tail -1)/psql" -X -h /tmp/midstep-fixture -U midstep -d postgres -c "SELECT * FROM orders"',
} as const;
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
export function Terminal({ sessionId, demo, gone }: { sessionId: string; demo: boolean; gone: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction(gone);
  const [phase, setPhase] = useState<'closed' | 'opening' | 'open'>('closed');
  const [text, setText] = useState('');
  const [line, setLine] = useState('');
  const [ended, setEnded] = useState<string | null>(null);
  const [since, setSince] = useState<string | null>(null);
  const [pasted, setPasted] = useState<Pasted | null>(null);
  /** Lines that were sent, and where in them the arrow keys are. The end is the line that is being typed. */
  const [sent, setSent] = useState<readonly string[]>([]);
  const [at, setAt] = useState(0);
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
  const enter = (command: string) => {
    write(`${command}\n`);
    const next = command === '' || command === sent.at(-1) ? sent : [...sent, command];
    setSent(next);
    setAt(next.length);
    setLine('');
  };
  const recall = (to: number) => {
    if (to < 0 || to > sent.length) return;
    setAt(to);
    setLine(sent[to] ?? '');
  };
  const over = (why: string) => {
    socket.current = null;
    // What never reached a shell goes back to where it was typed.
    const [unsent] = waiting.current.splice(0);
    if (unsent !== undefined) setLine((now) => (now === '' ? unsent.trimEnd() : now));
    setPasted(null);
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
        setSince(new Date().toISOString());
        for (const data of waiting.current.splice(0)) ws.send(new TextEncoder().encode(data));
      };
    });

  return (
    <>
      {error !== null && <Problem error={error} />}
      {(phase !== 'closed' || text !== '') && <Screen text={text} />}
      {phase === 'closed' ? (
        <div className={text === '' ? 'screen idle' : 'does'}>
          {ended === null && (
            <p className="muted">
              A shell in this copy, as the user that ran the job. What is done in it is lost when the copy is deleted.
            </p>
          )}
          <button ref={button} type="button" disabled={busy} onClick={open}>
            {ended === null ? 'Open a terminal' : 'Connect again'}
          </button>
          {ended !== null && <p role="status">The terminal ended: {ended}. The copy is a thing of its own, and does not end with it.</p>}
        </div>
      ) : pasted !== null ? (
        <Paste
          pasted={pasted}
          send={() => {
            write(`${pasted.commands}\n`);
            setPasted(null);
          }}
          drop={() => setPasted(null)}
        />
      ) : (
        <form
          className="prompt"
          onSubmit={(event) => {
            event.preventDefault();
            enter(line);
          }}
        >
          <label htmlFor="command">Command</label>
          <input
            ref={field}
            id="command"
            className="mono"
            value={line}
            onChange={(e) => setLine(e.target.value)}
            onKeyDown={(event) => {
              const to = { ArrowUp: at - 1, ArrowDown: at + 1 }[event.key];
              if (to === undefined) return;
              event.preventDefault();
              recall(to);
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData('text');
              // One line goes into the field as anywhere else. Several would each be run, so they are shown first.
              if (!/[\r\n]/.test(text.trim())) return;
              event.preventDefault();
              setPasted(readPaste(text));
            }}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button type="submit">Send</button>
          <button type="button" className="quiet" disabled={phase !== 'open'} onClick={() => write('\x03')}>
            Stop (Ctrl+C)
          </button>
          <button type="button" className="quiet" disabled={phase !== 'open'} onClick={() => socket.current?.close(1000, 'closed here')}>
            Close the terminal
          </button>
          <span className="muted" role="status">
            {phase === 'opening' ? (
              'Opening the shell. What you send now waits for it.'
            ) : (
              <>
                {since !== null && (
                  <>
                    Open since <Time iso={since} /> UTC.{' '}
                  </>
                )}
                It closes after two minutes without use. The copy stays. The up arrow brings back earlier commands.
              </>
            )}
          </span>
        </form>
      )}
      {phase !== 'closed' && pasted === null && (
        <div className="examples" role="group" aria-label="Examples">
          {[...EXAMPLES, ...(demo ? [DEMO_EXAMPLE] : [])].map(({ name, command }) => (
            <button
              key={name}
              type="button"
              className="quiet"
              title={command}
              onClick={() => {
                setLine(command);
                field.current?.focus();
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** Several lines that somebody pasted. Nothing of them has reached the shell yet. */
function Paste({ pasted, send, drop }: { pasted: Pasted; send: () => void; drop: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const nothing = pasted.lines === 0;
  const count = `${pasted.lines} ${pasted.lines === 1 ? 'line' : 'lines'}`;
  return (
    <div className="prompt paste" role="group" aria-label="What was pasted" ref={box} tabIndex={-1}>
      <p>
        {nothing
          ? 'There is no command in what was pasted.'
          : `The shell would run ${count}, one after the other. Nothing has been sent yet.`}
        {pasted.cleaned && !nothing && ' Marks around the code and prompts in front of it were left out.'}
      </p>
      {pasted.prose && !nothing && (
        <p className="bad">This reads like text, not like commands. The shell would try to run it all the same.</p>
      )}
      {pasted.tooLong && <p className="bad">It is longer than the 8 KiB that can be sent at once.</p>}
      {!nothing && <Output label="Lines to send">{pasted.commands}</Output>}
      <button type="button" className={pasted.prose ? undefined : 'first'} disabled={nothing || pasted.tooLong} onClick={send}>
        Run {count}
      </button>
      <button type="button" className={pasted.prose ? 'first' : 'quiet'} onClick={drop}>
        Do not send
      </button>
    </div>
  );
}
