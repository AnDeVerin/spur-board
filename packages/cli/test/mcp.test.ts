import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST_PROTOCOL_VERSION, type JsonSchemaType } from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { ERRORS, OPERATIONS, buildCatalogSnapshot, renderHttpProblem } from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeDaemon, withClient } from './support/mcp.ts';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('board mcp', () => {
  it('retains active and handled inbox URLs in text, structured content and output schema', async () => {
    const entry = {
      id: 'I1',
      project: '_board',
      kind: 'board_observation',
      severity: 'failure',
      text: 'Run failed',
      at: '2026-11-04T08:00:00.000Z',
      task: null,
      url: 'https://example.test/run',
    };
    const value = { items: [entry], handled: [{ ...entry, id: 'I2', handledAt: entry.at }] };
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, requestId: 'req-inbox', value }));
    });
    await withClient({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'token' }, async (client) => {
      const result = await client.callTool({ name: 'inbox_operator', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(value);
      const content = result.content.find((content) => content.type === 'text');
      expect(JSON.parse(content?.text ?? 'null')).toEqual(value);
      const { tools } = await client.listTools();
      const schema = tools.find((tool) => tool.name === 'inbox_operator')?.outputSchema;
      if (!schema) throw new Error('missing inbox output schema');
      const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
      expect(validate(value).valid).toBe(true);
      expect(validate({ ...value, items: [{ ...entry, url: 'javascript:alert(1)' }] }).valid).toBe(
        false,
      );
    });
  });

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

  it('uses the configured daemon without BOARD_DAEMON_URL', async () => {
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ok: true,
          requestId: 'req-status',
          value: OPERATIONS[0].examples[0].output,
        }),
      );
    });
    const home = mkdtempSync(join(tmpdir(), 'mcp-address-'));
    homes.push(home);
    writeFileSync(
      join(home, 'config.yaml'),
      `projects:\n  - id: board\n    tracker: { type: github-issues, repo: example/board, label: board }\n    repos: [example/board]\n    operatorGithubLogin: operator\noperator: { slack: U0000000000 }\ndigest: { tz: UTC }\nhttp: { port: ${new URL(daemon.url).port} }\n`,
    );
    await withClient({ BOARD_HOME: home, BOARD_TOKEN: 'token' }, async (client) => {
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(OPERATIONS[0].examples[0].output);
      expect(daemon.requests).toHaveLength(1);
    });
  });
  it('lists one catalog tool with schemas, guidance and annotations per operation', async () => {
    await withClient({}, async (client) => {
      const manifest = JSON.parse(
        readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
      ) as { version: string };
      expect(client.getServerVersion()?.version).toBe(manifest.version);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(OPERATIONS.map((op) => op.mcp.name));
      expect(tools.map(({ name, description }) => ({ name, description }))).toMatchSnapshot();
      const catalog = await buildCatalogSnapshot(OPERATIONS);
      const key = {
        type: 'string',
        minLength: 1,
        description: 'Key to reuse when retrying this action.',
      };
      for (const [index, tool] of tools.entries()) {
        const op = OPERATIONS[index];
        if (!op) throw new Error('tool without catalog operation');
        expect(tool.description).toContain(op.mcp.whenToUse);
        expect(tool.description).toContain(op.mcp.whenNotToUse);
        if (op.kind === 'mutation') {
          expect(tool.description).toContain(`"idempotencyKey":"${op.mcp.name}-example-001"`);
          expect(tool.inputSchema.required ?? []).not.toContain('idempotencyKey');
        }
        expect(tool.annotations?.readOnlyHint).toBe(op.kind === 'query');
        expect(tool.annotations?.idempotentHint).toBe(op.kind === 'mutation');
        expect(tool.annotations?.destructiveHint, op.id).toBe(op.mcp.destructive);
        const entry = catalog.operations[index];
        if (!entry) throw new Error('tool without catalog snapshot entry');
        expect(tool.outputSchema, op.id).toEqual(entry.output);
        const input = structuredClone(tool.inputSchema) as Record<string, unknown>;
        if (op.kind === 'mutation') {
          const schemas = (input['oneOf'] ?? [input]) as {
            properties: Record<string, unknown>;
            required?: string[];
          }[];
          for (const schema of schemas) {
            const { properties } = schema;
            const mode = (properties['mode'] as { const?: string } | undefined)?.const;
            if (mode !== undefined && op.explicitKeyModes?.includes(mode)) {
              expect(schema.required).toContain('idempotencyKey');
              schema.required =
                schema.required?.filter((field) => field !== 'idempotencyKey') ?? [];
            }
            expect(properties['idempotencyKey'], op.id).toEqual(key);
            delete properties['idempotencyKey'];
          }
        }
        expect(input, op.id).toEqual({ ...entry.input, type: 'object' });
      }
      const status = tools.find((tool) => tool.name === 'status_get');
      expect(status?.inputSchema.properties?.['detail']).toMatchObject({ type: 'boolean' });
      expect(status?.inputSchema.required ?? []).not.toContain('detail');
      const submit = tools.find((tool) => tool.name === 'task_submit');
      expect(submit?.inputSchema.required).toEqual(['turn']);
      expect(submit?.description).toContain('omit sha, basis and from, and give a nonblank reason');
      for (const field of ['basis', 'from']) {
        const property = submit?.inputSchema.properties?.[field] as { description?: string };
        expect(property.description).toContain('Omit it for a submit without sha.');
      }
      const commentAdd = tools.find((tool) => tool.name === 'comment_add');
      expect(commentAdd?.annotations?.destructiveHint).toBe(false);
      const unblock = tools.find((tool) => tool.name === 'block_unblock');
      expect(unblock?.inputSchema.type).toBe('object');
      const branches = unblock?.inputSchema.oneOf as Record<string, unknown>[] | undefined;
      expect(Array.isArray(branches)).toBe(true);
      for (const branch of branches ?? []) {
        expect(branch.additionalProperties).toBe(false);
        expect((branch.properties as Record<string, unknown>)['idempotencyKey']).toMatchObject({
          type: 'string',
          minLength: 1,
        });
      }
      if (!unblock) throw new Error('missing block_unblock');
      const validate = new AjvJsonSchemaValidator().getValidator(
        unblock.inputSchema as JsonSchemaType,
      );
      expect(
        validate({
          mode: 'done',
          block: 'B13',
          ref: 'example/web#9',
          idempotencyKey: 'unblock-PROJ-123',
        }).valid,
      ).toBe(true);
      expect(
        validate({
          mode: 'done',
          block: 'B13',
          ref: 'example/web#9',
          idempotencyKey: 'unblock-PROJ-123',
          extra: true,
        }).valid,
      ).toBe(false);
    });
  });

  it('reports missing identity only on a call', async () => {
    await withClient({ BOARD_DAEMON_URL: 'http://127.0.0.1:1' }, async (client) => {
      expect((await client.listTools()).tools.length).toBe(OPERATIONS.length);
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ code: 'identity_missing' });
    });
  });

  it('refuses a tool call without BOARD_DAEMON_URL or a valid config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mcp-address-'));
    homes.push(home);
    await withClient({ BOARD_HOME: home, BOARD_TOKEN: 'token' }, async (client) => {
      expect((await client.listTools()).tools.length).toBe(OPERATIONS.length);
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        code: 'config',
        context: {
          environmentVariable: 'BOARD_DAEMON_URL',
          configPath: join(home, 'config.yaml'),
        },
      });
      const { hint } = result.structuredContent as { hint: string };
      expect(hint).toContain('context.environmentVariable');
      expect(hint).toContain('http.port');
    });
  });

  it('refuses a tool call to a plain-http non-loopback BOARD_DAEMON_URL', async () => {
    await withClient(
      { BOARD_DAEMON_URL: 'http://192.0.2.1:4777', BOARD_TOKEN: 'token' },
      async (client) => {
        const result = await client.callTool({ name: 'status_get', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          code: 'config',
          context: { environmentVariable: 'BOARD_DAEMON_URL' },
        });
        expect(JSON.stringify(result)).not.toContain('192.0.2.1');
      },
    );
  });

  it('uses session identity and rejects an agent mutation without a key before HTTP', async () => {
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ok: true,
          requestId: 'req-1',
          value: OPERATIONS.find((op) => op.id === 'comment.add')?.examples[0].output,
        }),
      );
    });
    await withClient(
      { BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'session-1', BOARD_TOKEN: 'operator-token' },
      async (client) => {
        const missing = await client.callTool({
          name: 'comment_add',
          arguments: { task: 'PROJ-123', text: 'Hello' },
        });
        expect(missing.isError).toBe(true);
        expect(missing.structuredContent).toMatchObject({ code: 'usage' });
        expect(daemon.requests).toHaveLength(0);
        const result = await client.callTool({
          name: 'comment_add',
          arguments: { task: 'PROJ-123', text: 'Hello', idempotencyKey: 'comment-PROJ-123-hello' },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(
          OPERATIONS.find((op) => op.id === 'comment.add')?.examples[0].output,
        );
        expect(daemon.requests[0]?.headers['x-board-session']).toBe('session-1');
        expect(daemon.requests[0]?.headers['authorization']).toBeUndefined();
        expect(daemon.requests[0]?.headers['x-board-via']).toBe('mcp');
        expect(daemon.requests[0]?.body.key).toBe('comment-PROJ-123-hello');
        expect(daemon.requests[0]?.body.input).toEqual({ task: 'PROJ-123', text: 'Hello' });
      },
    );
  });

  it('acks a ring id and passes already handled entries through as success', async () => {
    const value = { acked: ['N18-1'], alreadyHandled: ['N18-1'] };
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, requestId: 'req-ack', value }));
    });
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
      const result = await client.callTool({
        name: 'inbox_ack',
        arguments: { entries: [{ id: 'N18-1' }], idempotencyKey: 'inbox-ack-ring' },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(value);
      expect(daemon.requests[0]?.body.input).toEqual({ entries: [{ id: 'N18-1' }] });
    });
  });

  it('sends a project question with the session identity', async () => {
    const value = OPERATIONS.find((op) => op.id === 'project.ask')?.examples[0].output;
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, requestId: 'req-project', value }));
    });
    await withClient(
      { BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'curator-1' },
      async (client) => {
        const result = await client.callTool({
          name: 'project_ask',
          arguments: { project: 'web', to: 'operator', text: 'Restart?', idempotencyKey: 'ask-1' },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(value);
        expect(daemon.requests[0]?.headers['x-board-session']).toBe('curator-1');
        expect(daemon.requests[0]?.body.key).toBe('ask-1');
        expect(daemon.requests[0]?.body.input).toEqual({
          project: 'web',
          to: 'operator',
          text: 'Restart?',
        });
      },
    );
  });

  it('names idempotencyKey when a worker mutation omits it or sends a blank one', async () => {
    const daemon = await fakeDaemon(() => {});
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
      for (const extra of [{}, { idempotencyKey: '' }, { idempotencyKey: '   ' }]) {
        const result = await client.callTool({
          name: 'comment_add',
          arguments: { task: 'PROJ-123', text: 'Hello', ...extra },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          code: 'usage',
          hint: expect.stringContaining('idempotencyKey') as string,
        });
        expect(result.content).toEqual([
          { type: 'text', text: expect.stringMatching(/fix: [^\n]*idempotencyKey/) as string },
        ]);
      }
      expect(daemon.requests).toHaveLength(0);
    });
  });

  it('says queries take no key when a query is sent an idempotencyKey', async () => {
    const daemon = await fakeDaemon(() => {});
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
      const result = await client.callTool({
        name: 'status_get',
        arguments: { idempotencyKey: 'status-1' },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        code: 'usage',
        hint: expect.stringMatching(/quer(y|ies) take no idempotencyKey/i) as string,
      });
      expect(daemon.requests).toHaveLength(0);
    });
  });

  it.each([
    ['forbidden', 403, 'Spur project "stray" is not listed in any spurProjects.'],
    ['link_conflict', 409, 'o/r#12 is tracked as a review request by task o/r#12.'],
    ['review_not_allowed', 409, 'The pull request is a draft.'],
    [
      'ticket_not_watchable',
      409,
      "The tracker does not show the task's ticket (not_found); hold without --watch.",
    ],
    ['tracker_unavailable', 503, 'The tracker gave no answer within 10 s; hold again later.'],
  ] as const)('carries the per-call hint of a %s refusal', async (code, status, hint) => {
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/problem+json' });
      response.end(
        JSON.stringify({ ...renderHttpProblem({ code, requestId: 'req-1' }).body, hint }),
      );
    });
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'stray-1' }, async (client) => {
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ code, hint });
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringContaining(`fix: ${hint}\n`) as string },
      ]);
    });
  });

  it('keeps the catalog hint for a code whose per-call hint MCP does not show', async () => {
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(503, { 'content-type': 'application/problem+json' });
      response.end(
        JSON.stringify({
          ...renderHttpProblem({ code: 'identity_unavailable', requestId: 'req-1' }).body,
          hint: 'Session identity is unavailable.',
        }),
      );
    });
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.structuredContent).toMatchObject({
        code: 'identity_unavailable',
        hint: ERRORS.identity_unavailable.hint,
      });
    });
  });

  it('keeps the catalog hint for a daemon usage error with a per-call hint', async () => {
    const daemon = await fakeDaemon((_request, response) => {
      response.writeHead(400, { 'content-type': 'application/problem+json' });
      response.end(
        JSON.stringify({
          ...renderHttpProblem({ code: 'usage', requestId: 'req-1' }).body,
          hint: 'Pass a task key.',
        }),
      );
    });
    await withClient({ BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'worker-1' }, async (client) => {
      const result = await client.callTool({ name: 'status_get', arguments: {} });
      expect(result.structuredContent).toMatchObject({ code: 'usage', hint: ERRORS.usage.hint });
    });
  });

  it('generates a key for an operator mutation and returns the sent key on timeout', async () => {
    const daemon = await fakeDaemon(() => {});
    await withClient(
      { BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'operator-token' },
      async (client) => {
        const result = await client.callTool({
          name: 'comment_add',
          arguments: { task: 'PROJ-123', text: 'Hello' },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ code: 'outcome_unknown' });
        const sentKey = daemon.requests[0]?.body.key;
        expect(sentKey).toMatch(/^[0-9a-f-]{36}$/);
        expect(result.structuredContent).toMatchObject({ context: { idempotencyKey: sentKey } });
        expect(daemon.requests[0]?.headers['authorization']).toBe('Bearer operator-token');
      },
      20,
    );
  });

  it('returns structured usage for malformed input without an HTTP call', async () => {
    const daemon = await fakeDaemon(() => {});
    await withClient(
      { BOARD_DAEMON_URL: daemon.url, SPUR_SESSION: 'session-1' },
      async (client) => {
        const result = await client.callTool({
          name: 'block_unblock',
          arguments: { mode: 'done', block: 'B12', ref: 7, idempotencyKey: 'unblock-PROJ-123' },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          code: 'usage',
          hint: ERRORS.usage.hint,
        });
        expect(daemon.requests).toHaveLength(0);
      },
    );
  });
});

it('keeps every board mcp stdout line a JSON-RPC message', async () => {
  const binary = fileURLToPath(new URL('../src/bin.mjs', import.meta.url));
  // Logs every module the child loads, to prove bare `board mcp` never loads the CLI.
  const loadHook = `data:text/javascript,${encodeURIComponent(
    "import { registerHooks } from 'node:module'; registerHooks({ load(url, context, next) { process.stderr.write(`load ${url}\\n`); return next(url, context); } });",
  )}`;
  const child = spawn(process.execPath, ['--import', loadHook, binary, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BOARD_DAEMON_URL: '', BOARD_TOKEN: '', SPUR_SESSION: '' },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const lines: unknown[] = [];
  let pending = '';
  const received = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('MCP handshake timed out'));
    }, 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      try {
        pending += chunk;
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          const message = JSON.parse(line) as Record<string, unknown>;
          expect(message.jsonrpc).toBe('2.0');
          lines.push(message);
          if (message.id === 2) {
            clearTimeout(timer);
            resolve();
          }
          newline = pending.indexOf('\n');
        }
      } catch (error) {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      reject(new Error(`MCP exited before handshake: ${String(code)}`));
    });
  });
  try {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '1.0.0' },
        },
      }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
    );
    await received;
    expect(lines).toHaveLength(2);
    const listed = lines[1] as { id: number; result: { tools: unknown } };
    expect(listed.id).toBe(2);
    expect(Array.isArray(listed.result.tools)).toBe(true);
    expect(pending).toBe('');
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill();
    await closed;
    expect(stderr).toMatch(/\/src\/mcp\.ts\n/);
    expect(stderr).not.toMatch(/\/src\/cli\.ts\n/);
  } finally {
    child.kill();
  }
});
