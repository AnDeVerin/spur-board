import { ERRORS, renderHttpProblem } from '@spur-board/contracts';
import { expect, it } from 'vitest';
import { fakeDaemon, withClient } from './support/mcp.ts';

const CLOSE_HINT =
  'This block is a hold: close it with `board unblock <BLOCK> --reason <TEXT>` (MCP mode `reason`).';

// Only a caller of block_unblock asked to close the block: for the others that advice would end a
// hold whose answer is still pending.
it.each([
  ['block_unblock', { mode: 'done' }, CLOSE_HINT, CLOSE_HINT],
  [
    'block_escalate',
    {},
    'A hold does not escalate: close it with `board unblock <BLOCK> --reason <TEXT>`.',
    ERRORS.wrong_block_type.hint,
  ],
  [
    'block_answer',
    { text: 'Use version 2.' },
    'Only a question block can be answered.',
    ERRORS.wrong_block_type.hint,
  ],
] as const)('shows the right wrong_block_type hint for %s', async (name, input, sent, shown) => {
  const daemon = await fakeDaemon((_request, response) => {
    response.writeHead(409, { 'content-type': 'application/problem+json' });
    response.end(
      JSON.stringify({
        ...renderHttpProblem({ code: 'wrong_block_type', requestId: 'req-1' }).body,
        hint: sent,
      }),
    );
  });
  await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
    const result = await client.callTool({
      name,
      arguments: { block: 'B1', ...input, idempotencyKey: 'wrong-type-1' },
    });
    expect(daemon.requests).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'wrong_block_type', hint: shown });
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining(`fix: ${shown}\n`) as string },
    ]);
  });
});
