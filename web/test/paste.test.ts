import { describe, expect, test } from 'vitest';
import { PASTE_LIMIT, readPaste } from '../src/paste.ts';

describe('what somebody pastes into the terminal', () => {
  test('commands stay as they are', () => {
    expect(readPaste('cd /tmp\r\nls -la  \n\n')).toEqual({
      commands: 'cd /tmp\nls -la',
      lines: 2,
      cleaned: false,
      prose: false,
      tooLong: false,
    });
  });

  test('of a document only the code is taken, and the prompts go', () => {
    const { commands, cleaned, prose } = readPaste('Look at it first:\n\n```sh\n$ ps aux\n$ df -h /\n```\n\nThen say so.');
    expect(commands).toBe('ps aux\ndf -h /');
    expect(cleaned).toBe(true);
    expect(prose).toBe(false);
  });

  test('the first of two blocks does not swallow the text between them', () => {
    expect(readPaste('```\none\n```\nThis is a sentence.\n```\ntwo\n```').commands).toBe('one\ntwo');
  });

  test('an open fence is taken off, and its text is kept', () => {
    expect(readPaste('```sh\nuptime').commands).toBe('uptime');
  });

  test.each([
    ['a message', 'The deployment is done.\n- Tests passed (289).\n- Nothing else is left.'],
    ['a table', '| What | Result |\n|---|---|\n| Tests | pass |'],
  ])('%s is recognised as text', (_, text) => {
    expect(readPaste(text).prose).toBe(true);
  });

  test.each(['for f in *; do\n  echo "$f"\ndone', 'ls\npwd', '# what is here\nls -la /tmp\npwd\nwhoami'])('a script is not: %j', (text) => {
    expect(readPaste(text).prose).toBe(false);
  });

  test('more than one frame holds is refused before the server has to close the connection', () => {
    expect(readPaste('x'.repeat(PASTE_LIMIT)).tooLong).toBe(false);
    expect(readPaste('é'.repeat(PASTE_LIMIT)).tooLong).toBe(true);
  });

  test('nothing is nothing', () => {
    expect(readPaste('\n\n')).toMatchObject({ commands: '', lines: 0 });
  });
});
