import { type JsonSchemaType } from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { OPERATIONS } from '@spur-board/contracts';
import { expect, it } from 'vitest';
import { fakeDaemon, withClient } from './support/mcp.ts';

it('passes task_get includePrFacts through and keeps prFacts in structured content', async () => {
  const op = OPERATIONS.find((item) => item.id === 'task.get');
  const value = op?.examples.at(-1)?.output;
  if (value === undefined) throw new Error('Missing task.get example.');
  const daemon = await fakeDaemon((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, requestId: 'req-task', value }));
  });
  await withClient({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'token' }, async (client) => {
    const result = await client.callTool({
      name: 'task_get',
      arguments: { task: 'PROJ-123', includePrFacts: true },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual(value);
    expect(daemon.requests.map((request) => request.body)).toEqual([
      { input: { task: 'PROJ-123', includePrFacts: true } },
    ]);
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === 'task_get')?.outputSchema;
    if (!schema) throw new Error('missing task_get output schema');
    const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
    expect(validate(value).valid).toBe(true);
  });
});
