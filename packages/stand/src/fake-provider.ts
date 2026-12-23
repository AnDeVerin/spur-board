// The fake session provider: the fake Spur behind a token check, an `Idempotency-Key` ledger and
// `GET info` with a contract, plus the parser of `stand fake spur|provider` arguments.
import { parseArgs } from 'node:util';
import { apiBaseUrl, err, ok, type Result } from '@spur-board/contracts';
import { z } from 'zod';
import {
  ROUTE_NAMES,
  createFakeSpur,
  fakeCommand,
  matchRoute,
  requestUrl,
  route,
  type FakeSpur,
  type RouteName,
} from './fake-spur.ts';

/** The provider fake's verbs on top of Spur's: the token it accepts and `fail lose`. */
const providerCommand = z.union([
  fakeCommand,
  z.strictObject({ verb: z.literal('token'), args: z.strictObject({ value: z.string().min(1) }) }),
  z.strictObject({
    verb: z.literal('fail'),
    args: z.strictObject({ mode: z.literal('lose'), route }),
  }),
]);

const MAX_RECORDS = 500;

interface Delivery {
  key: string;
  session: string;
  attempts: number;
}

/**
 * A fake session provider over `createFakeSpur`. A request without `Authorization: Bearer
 * <token>` answers 401 without reaching the fake and is listed in `rejected`. A send whose
 * `Idempotency-Key` already got a 2xx answers 200 again without a second delivery, so `sends`
 * holds one entry per key; `deliveries` counts the attempts per key. The ledger is not part of
 * `state()`. `fail lose` processes a request, then drops the answer as a network failure.
 */
export function createFakeProvider(
  options: Parameters<typeof createFakeSpur>[0] & { token: string; contract: string },
): FakeSpur {
  const inner = createFakeSpur({ ...options, provider: true });
  const base = apiBaseUrl(options.baseUrl);
  let token = options.token;
  const lose = new Set<RouteName>();
  const ledger = new Map<string, Delivery>();
  const rejected: { at: string; method: string; path: string }[] = [];
  const iso = (): string => new Date(options.now()).toISOString();

  const providerFetch: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
    if (headers.get('authorization') !== `Bearer ${token}`) {
      rejected.push({ at: iso(), method, path: url.pathname });
      if (rejected.length > MAX_RECORDS) rejected.shift();
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const matched = matchRoute(base, url, method);
    const key = headers.get('idempotency-key');
    const known = matched?.name === 'send' && key !== null ? ledger.get(key) : undefined;
    if (known !== undefined) {
      known.attempts += 1;
      return Response.json({ id: known.session });
    }
    const response = await inner.fetch(input, init);
    if (matched?.name === 'send' && key !== null && response.ok)
      ledger.set(key, { key, session: decodeURIComponent(matched.id), attempts: 1 });
    if (matched !== undefined && lose.has(matched.name)) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError('fetch failed');
    }
    if (matched?.name !== 'info' || !response.ok) return response;
    const { version } = (await response.json()) as { version?: unknown };
    return Response.json({ version, contract: options.contract });
  };

  return {
    ...inner,
    fetch: providerFetch,
    control(verb, args) {
      const parsed = providerCommand.safeParse({ verb, args });
      if (!parsed.success) return { status: 400, body: { error: z.prettifyError(parsed.error) } };
      const command = parsed.data;
      if (command.verb === 'token') {
        token = command.args.value;
        return { status: 200, body: { token: 'set' } };
      }
      if (command.verb === 'fail' && command.args.mode === 'lose') {
        for (const name of command.args.route === 'all' ? ROUTE_NAMES : [command.args.route])
          lose.add(name);
        return { status: 200, body: { lose: [...lose] } };
      }
      if (command.verb === 'clear') lose.clear();
      const result = inner.control(verb, args);
      if (command.verb !== 'inspect' || result.status !== 200) return result;
      return {
        status: 200,
        body: {
          ...(result.body as Record<string, unknown>),
          lose: [...lose],
          deliveries: [...ledger.values()],
          rejected,
        },
      };
    },
  };
}

const FAKE_OPTIONS = {
  home: { type: 'string' },
  state: { type: 'string' },
  rateLimitResetAt: { type: 'string' },
  status: { type: 'string' },
  stopReason: { type: 'string' },
  project: { type: 'string' },
  branch: { type: 'string' },
  retain: { type: 'boolean' },
  queue: { type: 'string' },
  route: { type: 'string' },
  ms: { type: 'string' },
} as const;

/** A digit string as a number; anything else stays a string, which the schema then refuses. */
function integer(value: string): number | string {
  return /^\d+$/.test(value) ? Number(value) : value;
}

/**
 * Parses the arguments of `stand fake spur` and `stand fake provider`, with the checks `control`
 * applies to the same command. `home` is the stand's own `--home`, kept out of `args`.
 */
export function parseFakeArgs(
  rest: readonly string[],
): Result<
  { system: 'spur' | 'provider'; verb: string; args: Record<string, unknown>; home?: string },
  string
> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...rest], allowPositionals: true, options: FAKE_OPTIONS });
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
  const [system, verb, ...operands] = parsed.positionals;
  if (system !== 'spur' && system !== 'provider')
    return err(
      `Unknown fake system ${system ?? '(none)'}; use spur, provider, github, jira, slack or host.`,
    );
  if (verb === undefined) return err(`fake ${system} needs a verb.`);
  // Only these verbs take an operand; `token` only for the provider.
  const operand =
    verb === 'session'
      ? 'id'
      : verb === 'fail'
        ? 'mode'
        : verb === 'token' && system === 'provider'
          ? 'value'
          : undefined;
  if (operands.length !== (operand === undefined ? 0 : 1))
    return err(
      `fake ${system} ${verb} takes ${operand === undefined ? 'no operand' : `one ${operand}`}.`,
    );
  const { home, ...values } = parsed.values;
  const args: Record<string, unknown> = { ...values };
  if (operand !== undefined) args[operand] = operands[0];
  if (verb === 'fail') {
    const { ms, status } = parsed.values;
    if (ms !== undefined) args['ms'] = integer(ms);
    if (status !== undefined) args['status'] = integer(status);
  }
  const command = (system === 'provider' ? providerCommand : fakeCommand).safeParse({ verb, args });
  if (!command.success) return err(z.prettifyError(command.error));
  return ok({
    system,
    verb: command.data.verb,
    args: command.data.args,
    ...(home === undefined ? {} : { home }),
  });
}
