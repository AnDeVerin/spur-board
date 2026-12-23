// The integration guide against the listener it describes: operations, fields, kinds and refusals.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  INTEGRATION_HISTORY_KINDS,
  INTEGRATION_OPERATIONS,
  integrationPrFactsSchema,
  type IntegrationOperationId,
} from '../../contracts/src/index.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const guide = read('../../../docs/integrations.md');

/** The text under `heading` up to the next heading of the same or a higher level. */
function section(heading: string): string {
  const rest = guide.split(`\n${heading}\n`)[1];
  expect(rest, heading).toBeDefined();
  const level = heading.indexOf(' ');
  return rest?.split(new RegExp(`\\n#{1,${String(level)}} `))[0] ?? '';
}

describe('integration guide', () => {
  it('documents every operation of the integration listener with one curl, and its refusals', () => {
    const curls = [...guide.matchAll(/^```sh\n([\s\S]*?)^```/gm)]
      .map((match) => match[1] ?? '')
      .filter((block) => block.includes('curl '));
    const ids = Object.keys(INTEGRATION_OPERATIONS);
    expect(curls.map((block) => /127\.0\.0\.1:\d+\/v1\/ops\/(\S+)$/m.exec(block)?.[1])).toEqual(
      ids,
    );
    for (const [index, block] of curls.entries()) {
      const { input } = INTEGRATION_OPERATIONS[ids[index] as IntegrationOperationId];
      const body = JSON.parse(/--data '([^']+)'/.exec(block)?.[1] ?? '') as { input: unknown };
      expect(input.safeParse(body.input).success, block).toBe(true);
      // The secret comes from a file and never stands in the arguments of curl.
      expect(block).toContain('$(cat integration-token)');
      expect(block).toContain('curl -sS -H @-');
    }
    // Every answer field and history kind is named in the section of its operation.
    for (const [id, { input, output }] of Object.entries(INTEGRATION_OPERATIONS)) {
      const text = section(`### ${id}`);
      for (const field of [...Object.keys(input.shape), ...Object.keys(output.shape)])
        expect(text, `${id}: ${field}`).toMatch(new RegExp(`\\b${field}\\b`));
    }
    const history = section('### task.history');
    for (const kind of INTEGRATION_HISTORY_KINDS) expect(history).toContain(`\`${kind}\``);
    const facts = section('### status.get');
    for (const field of Object.keys(integrationPrFactsSchema.shape))
      expect(facts, field).toContain(`\`${field}\``);

    // The refusals are those of the code.
    const server = read('../../core/src/api/integration-server.ts');
    const errors = section('## Errors');
    for (const hint of [
      'Remove refresh: this listener serves stored facts and never reads GitHub.',
      'This route is not available.',
    ]) {
      expect(server).toContain(`'${hint}'`);
      expect(errors).toContain(hint);
    }
    expect(flat(errors)).toContain(
      '`refresh` in `task.get` is refused, `true` or `false`, with 400 `usage`',
    );
    expect(flat(guide)).toContain(
      '`board rollback` restores the database backup made before the update. Tokens issued after that update are then gone',
    );
  });

  it('documents the limits, their answers and the event stream contract', () => {
    const errors = section('## Errors');
    const row = (start: string) =>
      errors.split('\n').find((line) => line.startsWith(`| ${start}`)) ?? '';
    expect(row('429 `rate_limited`')).toContain('Retry-After');
    expect(row('408')).toContain('requestTimeoutMs');
    expect(row('500 `unexpected`')).toContain('requestTimeoutMs');
    expect(row('400 `usage`, `Send a smaller JSON body.`')).toContain('bodyBytes');

    // Every limit is named with its default.
    const limits = section('## Limits');
    const schema = JSON.parse(read('../../contracts/config.schema.json')) as {
      properties: {
        integrations: {
          properties: { limits: { properties: Record<string, { default: number }> } };
        };
      };
    };
    const keys = Object.entries(schema.properties.integrations.properties.limits.properties);
    expect(keys.length).toBeGreaterThan(0);
    for (const [key, { default: value }] of keys)
      expect(limits).toMatch(new RegExp(`\\| \`${key}\`\\s+\\| ${String(value)}\\s+\\|`));
    expect(flat(limits)).toContain('Wait at least that long, then send the same request again.');

    const stream = flat(section('## Event stream (later release)'));
    for (const term of ['15 s', '30 s', 'at most 2 streams', 'at most 8 streams', 'Retry-After'])
      expect(stream).toContain(term);
    expect(stream).toContain('reconnect with the last cursor');
  });
});
