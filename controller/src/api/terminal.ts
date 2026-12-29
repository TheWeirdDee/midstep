import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { z } from 'zod';
import type { Auth } from '../auth/auth.ts';
import type { Runtime } from '../runtime.ts';
import type { TerminalStream } from '../virtax/port.ts';

const PATH = /^\/api\/sessions\/(ses_[0-9a-f]{24})\/terminal$/;
const PROTOCOL = 'midstep.terminal';
const MAX_INPUT = 8 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const IDLE_MS = 2 * 60_000;
const control = z.strictObject({ columns: z.number().int().min(20).max(400), rows: z.number().int().min(5).max(200) });

/**
 * One terminal into one inspection fork, over the management channel. Everything is checked before the socket is
 * accepted: origin, cookie, and a ticket that works once. The ticket comes as a subprotocol, so it is in no URL or log.
 */
export function attachTerminal(
  server: Server,
  deps: { runtime: Runtime; auth: Auth; cookieName: string; publicOrigin: string },
): () => void {
  const { runtime, auth, cookieName, publicOrigin } = deps;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT, handleProtocols: () => PROTOCOL });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const match = PATH.exec(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (match === null) return refuse('404 Not Found');
    if (request.headers.origin !== publicOrigin) return refuse('403 Forbidden');
    const session = auth.session(cookie(request.headers.cookie, cookieName));
    if (session === null) return refuse('401 Unauthorized');
    const offered = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    const ticket = offered.find((part) => part !== PROTOCOL);
    if (!offered.includes(PROTOCOL) || ticket === undefined) return refuse('400 Bad Request');
    let machine: string;
    try {
      machine = runtime.inspections.redeemTicket(ticket, match[1]!, session.user.id).machine_id;
    } catch {
      return refuse('403 Forbidden');
    }
    sockets.handleUpgrade(request, socket, head, (ws) => void serve(ws, runtime, match[1]!, machine));
  };
  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  };
}

async function serve(ws: WebSocket, runtime: Runtime, sessionId: string, machine: string): Promise<void> {
  let stream: TerminalStream;
  // Opening takes a moment. What is typed meanwhile waits in the socket, because here it would have nowhere to go.
  ws.pause();
  try {
    stream = await runtime.port.openTerminal(machine, { columns: 80, rows: 24 });
  } catch {
    ws.resume();
    ws.close(1011, 'the terminal did not open');
    return;
  }
  let last = runtime.clock.now();
  let sent = 0;
  const end = (code: number, reason: string) => {
    clearInterval(watch);
    ws.close(code, reason);
    void stream.close().catch(() => undefined);
  };
  // Closing or expiring the session ends the terminal too, whichever side did it.
  const watch = setInterval(() => {
    if (!runtime.inspections.isOpen(sessionId)) end(1000, 'the session ended');
    else if (runtime.clock.now() - last > IDLE_MS) end(1000, 'idle');
  }, 1000);
  ws.on('message', (data: RawData, isBinary: boolean) => {
    last = runtime.clock.now();
    const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (isBinary) {
      stream.write(bytes).catch(() => end(1011, 'the terminal closed'));
      return;
    }
    let size: unknown;
    try {
      size = JSON.parse(bytes.toString('utf8'));
    } catch {
      end(1008, 'bad message');
      return;
    }
    const parsed = control.safeParse(size);
    if (!parsed.success) {
      end(1008, 'bad message');
      return;
    }
    void stream.resize(parsed.data).catch(() => undefined);
  });
  ws.on('close', () => end(1000, 'closed'));
  ws.on('error', () => end(1011, 'socket error'));
  ws.resume();
  try {
    for await (const chunk of stream.output) {
      last = runtime.clock.now();
      sent += chunk.length;
      if (sent > MAX_OUTPUT) {
        end(1009, 'output limit reached');
        return;
      }
      if (ws.readyState !== ws.OPEN) return;
      ws.send(chunk, { binary: true });
    }
    end(1000, 'the shell ended');
  } catch {
    end(1011, 'the terminal closed');
  }
}

export function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}
