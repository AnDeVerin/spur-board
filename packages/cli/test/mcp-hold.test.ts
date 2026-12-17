import { renderHttpProblem } from '@spur-board/contracts';
import { expect, it } from 'vitest';
import { fakeDaemon, withClient } from './support/mcp.ts';

it('carries the closed-issue hint of a block_hold watch refusal', async () => {
  const hint =
    'The GitHub issue is closed, and the Board does not watch a closed issue for comments; hold without --watch: a plain `board hold` still works.';
  const daemon = await fakeDaemon((_request, response) => {
    response.writeHead(409, { 'content-type': 'application/problem+json' });
    response.end(
      JSON.stringify({
        ...renderHttpProblem({ code: 'ticket_not_watchable', requestId: 'req-1' }).body,
        hint,
      }),
    );
  });
  await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
    const result = await client.callTool({
      name: 'block_hold',
      arguments: {
        task: 'o/r#9',
        reason: 'waiting for the reporter',
        watch: 'comment',
        idempotencyKey: 'hold-1',
      },
    });
    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]?.body).toMatchObject({ input: { watch: 'comment' } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'ticket_not_watchable', hint });
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining(`fix: ${hint}\n`) as string },
    ]);
  });
});

it.each([
  [
    'pr_not_watchable',
    409,
    'The task has no active pull request link; hold without --watch: a plain `board hold` still works.',
  ],
  [
    'pr_unavailable',
    503,
    "GitHub did not answer for o/r#9 within 10 s; hold again once GitHub answers the Board's polls, or hold without --watch.",
  ],
] as const)('carries the per-call hint of a block_hold %s refusal', async (code, status, hint) => {
  const daemon = await fakeDaemon((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/problem+json' });
    response.end(JSON.stringify({ ...renderHttpProblem({ code, requestId: 'req-1' }).body, hint }));
  });
  await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
    const result = await client.callTool({
      name: 'block_hold',
      arguments: {
        task: 'o/r#9',
        reason: "waiting for the reviewer's answer on the plan",
        watch: 'pr-comment',
        idempotencyKey: 'hold-pr-1',
      },
    });
    expect(daemon.requests[0]?.body).toMatchObject({ input: { watch: 'pr-comment' } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code, hint });
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining(`fix: ${hint}\n`) as string },
    ]);
  });
});
