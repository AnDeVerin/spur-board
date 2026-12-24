import { OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { fakeDaemon, withClient } from './support/mcp.ts';

// `board mcp` on another machine: a remote agent credential in BOARD_TOKEN, with no SPUR_SESSION,
// is a session's identity.

describe('board mcp with a remote agent credential', () => {
  it('a remote-agent BOARD_TOKEN runs agent mode', async () => {
    const credential = 'sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA';
    const output = OPERATIONS.find((op) => op.id === 'comment.add')?.examples[0].output;
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, requestId: 'req-remote', value: output }));
    });
    const keyed = { task: 'PROJ-123', text: 'Hello', idempotencyKey: 'comment-PROJ-123-hello' };
    // No SPUR_SESSION: the credential alone is the session's identity.
    await withClient({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: credential }, async (client) => {
      const missing = await client.callTool({
        name: 'comment_add',
        arguments: { task: 'PROJ-123', text: 'Hello' },
      });
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toMatchObject({ code: 'usage' });
      expect(daemon.requests).toHaveLength(0);
      const result = await client.callTool({ name: 'comment_add', arguments: keyed });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(output);
      expect(daemon.requests[0]?.headers['authorization']).toBe(`Bearer ${credential}`);
      expect(daemon.requests[0]?.headers['x-board-session']).toBeUndefined();
      expect(daemon.requests[0]?.headers['x-board-via']).toBe('mcp');
      expect(daemon.requests[0]?.body.key).toBe('comment-PROJ-123-hello');
    });
    // SPUR_SESSION still outranks BOARD_TOKEN.
    await withClient(
      { BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: credential, SPUR_SESSION: 'session-1' },
      async (client) => {
        const result = await client.callTool({ name: 'comment_add', arguments: keyed });
        expect(result.isError).not.toBe(true);
        expect(daemon.requests[1]?.headers['x-board-session']).toBe('session-1');
        expect(daemon.requests[1]?.headers['authorization']).toBeUndefined();
      },
    );
    // An operator token may start with sbra_, but it has no dot: it stays an operator.
    const operator = `sbra_${'A'.repeat(38)}`;
    await withClient({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: operator }, async (client) => {
      const result = await client.callTool({
        name: 'comment_add',
        arguments: { task: 'PROJ-123', text: 'Hello' },
      });
      expect(result.isError).not.toBe(true);
      expect(daemon.requests[2]?.headers['authorization']).toBe(`Bearer ${operator}`);
      expect(daemon.requests[2]?.body.key).toMatch(/^[0-9a-f-]{36}$/);
    });
    // The remote listener is reached over plain HTTP only on loopback, like every daemon.
    await withClient(
      { BOARD_DAEMON_URL: 'http://192.0.2.1:4777', BOARD_TOKEN: credential },
      async (client) => {
        const result = await client.callTool({ name: 'comment_add', arguments: keyed });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          code: 'config',
          context: { environmentVariable: 'BOARD_DAEMON_URL' },
        });
      },
    );
    expect(daemon.requests).toHaveLength(3);
  });
});
