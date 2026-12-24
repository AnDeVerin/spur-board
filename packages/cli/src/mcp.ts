import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  McpServer,
  fromJsonSchema,
  type JsonSchemaType,
  type JsonSchemaValidatorResult,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  OPERATIONS,
  ERRORS,
  isRemoteAgentCredential,
  renderMcpError,
  type Operation,
} from '@spur-board/contracts';
import { z } from 'zod';
import { requestOperation } from './client.ts';
import { loadClientConfig, type ClientConfig } from './config.ts';
import { CliError } from './exit-codes.ts';
import { checkCatalog, compareCatalogs, memoryVerdictCache } from './version.ts';

type JsonObject = Record<string, unknown>;

// The SDK validates before the callback. Admit arguments here so all usage errors can be
// rendered with the catalog error shape after the original Zod input is checked below.
const handlerValidator = {
  getValidator<T>(): (input: unknown) => JsonSchemaValidatorResult<T> {
    return (input: unknown) => ({
      valid: true as const,
      data: input as T,
      errorMessage: undefined,
    });
  },
};

function toolInputSchema(op: Operation, agent: boolean): JsonSchemaType {
  const source = z.toJSONSchema(op.input, { io: 'input' }) as JsonObject;
  if (op.kind === 'query') return { ...source, type: 'object' };

  const key = {
    type: 'string',
    minLength: 1,
    description: 'Key to reuse when retrying this action.',
  };
  const withKey = (schema: JsonObject) => ({
    ...schema,
    properties: { ...(schema['properties'] as JsonObject), idempotencyKey: key },
    ...(agent ||
    op.explicitKeyModes?.includes(
      ((schema['properties'] as JsonObject)['mode'] as JsonObject | undefined)?.['const'] as string,
    )
      ? { required: [...((schema['required'] as string[] | undefined) ?? []), 'idempotencyKey'] }
      : {}),
  });
  if (Array.isArray(source['oneOf'])) {
    return {
      ...source,
      type: 'object',
      oneOf: source['oneOf'].map((entry: unknown) => withKey(entry as JsonObject)),
    };
  }
  return { ...withKey(source), type: 'object' };
}

function toolDescription(op: Operation): string {
  const example =
    op.kind === 'mutation'
      ? { ...(op.examples[0].input as JsonObject), idempotencyKey: `${op.mcp.name}-example-001` }
      : op.examples[0].input;
  return [
    op.description,
    `Use when: ${op.mcp.whenToUse}`,
    `When not to use: ${op.mcp.whenNotToUse}`,
    `Example: ${JSON.stringify(example)}`,
    ...(op.kind === 'mutation'
      ? ['Choose a unique idempotencyKey for each action; reuse it on retries.']
      : []),
  ].join('\n');
}

const MISSING_KEY_HINT =
  'Send a non-blank idempotencyKey string with this action: one new key per action, reused on retries.';
const QUERY_KEY_HINT = 'Remove idempotencyKey: queries take no idempotencyKey.';

const KEY_HINTS = new Set([MISSING_KEY_HINT, QUERY_KEY_HINT]);

const keyError = (hint: string) => new CliError('usage', undefined, undefined, hint);

function parseArguments(op: Operation, argumentsValue: unknown, agent: boolean) {
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new CliError('usage');
  }
  const { idempotencyKey, ...input } = argumentsValue as JsonObject;
  let key: string | undefined;
  if (op.kind === 'mutation') {
    if (
      idempotencyKey === undefined &&
      !agent &&
      !op.explicitKeyModes?.includes(input['mode'] as string)
    )
      key = randomUUID();
    else if (typeof idempotencyKey === 'string' && idempotencyKey.trim()) key = idempotencyKey;
    else throw keyError(MISSING_KEY_HINT);
  } else if (idempotencyKey !== undefined) {
    throw keyError(QUERY_KEY_HINT);
  }
  const parsed = op.input.safeParse(input);
  if (!parsed.success) throw new CliError('usage');
  return { input: parsed.data, key };
}

/** One tool per catalog operation, with no daemon/config access until a tool is called. */
export function createMcpServer(
  env: NodeJS.ProcessEnv = process.env,
  loadConfig: typeof loadClientConfig = loadClientConfig,
): McpServer {
  const { version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const server = new McpServer({ name: 'spur-board', version });
  // A remote agent credential is a session's identity, as SPUR_SESSION is.
  const agent = Boolean(env['SPUR_SESSION']) || isRemoteAgentCredential(env['BOARD_TOKEN'] ?? '');
  const verdicts = memoryVerdictCache();
  /** Addresses whose daemon served a different catalog; each call probes before sending. */
  const mismatched = new Map<string, { clientVersion: string; serverVersion: string }>();

  /** Refuses the call unless the daemon at a marked address now serves the client's catalog. */
  const probe = async (config: ClientConfig) => {
    const marked = mismatched.get(config.address.href);
    if (marked === undefined) return;
    // The call was not sent, so a failed probe applied nothing: pass on an error that says so,
    // and report any other failure as an unreachable daemon. The mark stays for the next call.
    const { clientVersion, serverVersion, matches, instance } = await compareCatalogs(config).catch(
      (cause: unknown) => {
        throw cause instanceof CliError && ERRORS[cause.code].recovery.sideEffects === 'none'
          ? cause
          : new CliError('daemon_unavailable');
      },
    );
    if (!matches) {
      mismatched.set(config.address.href, { clientVersion, serverVersion });
      throw new CliError('version_mismatch', { clientVersion, serverVersion });
    }
    mismatched.delete(config.address.href);
    if (instance !== undefined)
      verdicts.remember(config.address, instance, { clientVersion, serverVersion, matches: true });
  };
  for (const op of OPERATIONS) {
    server.registerTool(
      op.mcp.name,
      {
        description: toolDescription(op),
        inputSchema: fromJsonSchema(toolInputSchema(op, agent), handlerValidator),
        outputSchema: op.output,
        annotations: {
          readOnlyHint: op.kind === 'query',
          idempotentHint: op.kind === 'mutation',
          destructiveHint: op.mcp.destructive,
        },
      },
      async (argumentsValue) => {
        let key: string | undefined;
        try {
          const parsed = parseArguments(op, argumentsValue, agent);
          key = parsed.key;
          const config = loadConfig(env);
          await probe(config);
          let instance: string | undefined;
          let outcome: { value: unknown } | { error: unknown };
          try {
            outcome = {
              value: await requestOperation(op, parsed.input, key, config, 'mcp', (seen) => {
                instance = seen;
              }),
            };
          } catch (error) {
            outcome = { error };
          }
          if (instance !== undefined) {
            const verdict = await checkCatalog(config, instance, verdicts);
            if (verdict !== undefined && !verdict.matches) {
              const context = {
                clientVersion: verdict.clientVersion,
                serverVersion: verdict.serverVersion,
              };
              mismatched.set(config.address.href, context);
              // A query applied nothing, so it can fail; a mutation reports what it did.
              if (op.kind === 'query') throw new CliError('version_mismatch', context);
            }
          }
          if ('error' in outcome) throw outcome.error;
          const value = outcome.value;
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(value) }],
            structuredContent: value as Record<string, unknown>,
          };
        } catch (cause) {
          const error = cause instanceof CliError ? cause : new CliError('unexpected');
          return renderMcpError(
            {
              code: error.code,
              requestId: error.requestId,
              ...(error.context || (key && ERRORS[error.code].exit === 5)
                ? {
                    context: {
                      ...error.context,
                      ...(key && ERRORS[error.code].exit === 5 ? { idempotencyKey: key } : {}),
                    },
                  }
                : {}),
            },
            // Only the per-call hint of a refusal, of a pull request link conflict, which names the
            // blocking task or pull request, of a review action the task's state refuses, of a
            // ticket or pull request a hold cannot watch or of a failed hold-time ticket or pull
            // request read, each of which names the reason, of a mode the block's type does not
            // take, which names the mode that fits, and the key hints of `parseArguments` say more
            // than the catalog's MCP guidance. An operation with `preconditions` refuses the block's
            // type in every mode, so its `wrong_block_type` keeps the catalog hint.
            error.code === 'forbidden' ||
              error.code === 'link_conflict' ||
              error.code === 'review_not_allowed' ||
              error.code === 'ticket_not_watchable' ||
              error.code === 'tracker_unavailable' ||
              error.code === 'pr_not_watchable' ||
              error.code === 'pr_unavailable' ||
              (error.code === 'wrong_block_type' && op.preconditions === null) ||
              (error.hint && KEY_HINTS.has(error.hint))
              ? error.hint
              : undefined,
          );
        }
      },
    );
  }
  return server;
}

/** Stdio is reserved for JSON-RPC; callers may log diagnostics only to stderr. */
export function startMcp(): void {
  serveStdio(() => createMcpServer());
}
