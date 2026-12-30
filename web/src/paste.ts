/** One frame to the shell holds 8 KiB, and the server closes a connection that sends more. */
export const PASTE_LIMIT = 8 * 1024 - 1;

export interface Pasted {
  /** What would be sent, one command a line. */
  readonly commands: string;
  readonly lines: number;
  /** Something was left out: the marks around code in a document, or the prompt in front of each command. */
  readonly cleaned: boolean;
  /** It reads like a message, not like commands. */
  readonly prose: boolean;
  readonly tooLong: boolean;
}

const FENCE = /^\s*(?:```|~~~)/;
/** A heading, a quote, a table, a list, or a sentence that begins with a capital and ends like one. */
const PROSE = /^\s*(?:#{1,6} \S|> |\||[-*•] |\d+[.)] )|^\s*[A-Z][a-z’']*,? \S.*[a-z)”"][.:?!]$/;

/** Reads what somebody pasted. Of a text with code in it only the code is taken, and nothing is sent from here. */
export function readPaste(text: string): Pasted {
  const all = text.replace(/\r\n?/g, '\n').split('\n');
  const fences = all.flatMap((line, index) => (FENCE.test(line) ? [index] : []));
  const code =
    fences.length < 2
      ? all.filter((line) => !FENCE.test(line))
      : all.filter((_, index) => fences.findLastIndex((at) => at < index) % 2 === 0 && !fences.includes(index));
  const kept = code.map((line) => line.trimEnd()).filter((line) => line !== '');
  const prompted = kept.length > 0 && kept.some((line) => /^\$ /.test(line));
  const commands = kept.map((line) => (prompted ? line.replace(/^\$ /, '') : line)).join('\n');
  return {
    commands,
    lines: kept.length,
    cleaned: prompted || fences.length > 0,
    prose: kept.filter((line) => PROSE.test(line)).length * 3 >= Math.max(kept.length, 1),
    tooLong: new TextEncoder().encode(commands).length > PASTE_LIMIT,
  };
}
