import { join } from 'node:path';
import { configSchema } from '@spur-board/contracts';
import { createSender, openStore, requestToken, type Store } from '@spur-board/core';
import { createSlackGateway } from '@spur-board/gateway-slack';
import { startFakeSlackApi, type FakeSlackApi } from '@spur-board/gateway-slack/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PART_TEXT } from '../../gateway-slack/src/render.ts';
import { configFor } from './in-process-fixture.ts';
import { makeHome } from './home.ts';

// The approval of an integration token as Slack shows it: core refuses a text the Slack renderer
// would split, since a split leaves part of what is approved away from the Approve button.

const AT = new Date('2026-11-04T08:00:00.000Z');
const HASH = `0123456789${'a'.repeat(54)}`;
const REFUSED = {
  code: 'usage',
  hint: 'Request a token for fewer projects, or use a shorter folder path: the approval text must fit in one message.',
};
const CHANNELS = { orchestrators: 'C000000001', feed: 'C000000002' };
const [project] = configFor(0).projects;
const config = configSchema.parse({
  ...configFor(0),
  slack: { channels: CHANNELS },
  projects: Array.from({ length: 250 }, (_, index) => ({
    ...project,
    id: `project-${String(index).padStart(3, '0')}`,
    tracker: { type: 'github-issues', repo: `example/repo-${String(index)}` },
    repos: [`example/repo-${String(index)}`],
  })),
});
const ids = config.projects.map(({ id }) => id);

let api: FakeSlackApi;
let store: Store;
beforeEach(async () => {
  api = await startFakeSlackApi();
  store = openStore(join(makeHome(), 'board.sqlite'));
});
afterEach(async () => {
  await store.close();
  await api.close();
});

/** Requests `name` and returns the messages it posts, each with its text and button labels. */
async function posted(name: string, folder: string, projects: readonly string[]) {
  await request(name, folder, projects);
  const before = api.requests().length;
  await createSender({
    store,
    config,
    gateway: createSlackGateway({
      token: 'xoxb-test',
      now: () => AT.getTime(),
      channels: CHANNELS,
      apiUrl: api.url,
    }),
    spur: { send: () => Promise.reject(new Error('unexpected doorbell')) },
    now: () => AT,
    spaceIntervalMs: 0,
  }).tick();
  return api
    .requests()
    .slice(before)
    .filter(({ method }) => method === 'chat.postMessage')
    .map(({ params }) => {
      const blocks = JSON.parse(params['blocks'] ?? '[]') as {
        type: string;
        text?: { text: string };
        elements?: { text: { text: string } }[];
      }[];
      return {
        text: blocks.find(({ type }) => type === 'section')?.text?.text ?? '',
        buttons: blocks
          .filter(({ type }) => type === 'actions')
          .flatMap(({ elements = [] }) => elements.map((element) => element.text.text)),
      };
    });
}

/** Requests token `name`; only the last character of the hash differs between two names. */
const request = (name: string, folder: string, projects: readonly string[]) =>
  requestToken(
    store,
    config,
    {
      kind: 'integration',
      name,
      folder,
      host: 'local',
      hash: `${HASH.slice(0, -1)}${name.slice(-1)}`,
      projects: [...projects],
      validUntil: '2027-01-31T18:00:00Z',
    },
    AT,
  );

const written = async () => ({
  tokens: await store.db.selectFrom('integration_token').select('name').execute(),
  items: await store.db.selectFrom('operator_item').select('item_key').execute(),
  outbox: await store.db.selectFrom('outbox').select('dedupe_key').execute(),
  events: await store.db.selectFrom('event').select('kind').execute(),
});

describe('integration token approval in Slack', () => {
  it.each([
    ['plain characters', 'f', 1, ids.slice(0, 180)],
    ['characters Slack escapes to five', '&', 5, ids.slice(0, 3)],
  ])('keeps the longest text of %s in one message', async (_case, char, width, projects) => {
    const [short] = await posted('token-a', char, projects);
    if (short === undefined) throw new Error('the short approval was not posted');
    const room = Math.floor((MAX_PART_TEXT - short.text.length) / width);
    const folder = char.repeat(1 + room);

    const messages = await posted('token-b', folder, projects);
    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect(message?.text.length).toBeGreaterThan(MAX_PART_TEXT - width);
    expect(message?.text.length).toBeLessThanOrEqual(MAX_PART_TEXT);
    expect(message?.buttons).toEqual(['Approve', 'Deny', 'Close']);
    expect(message?.text).toContain(`for projects ${projects.join(', ')} (request 0123456789)`);
    expect(message?.text).toContain('valid until 2027-01-31 18:00');

    const before = await written();
    await expect(request('token-c', `${folder}${char}`, projects)).rejects.toMatchObject(REFUSED);
    expect(await written()).toEqual(before);
  });

  it('refuses a project list over one message and writes nothing', async () => {
    await expect(request('token-a', 'f', ids)).rejects.toMatchObject(REFUSED);
    expect(await written()).toEqual({ tokens: [], items: [], outbox: [], events: [] });
  });

  it('still takes an operator request over one message', async () => {
    const operator = { name: 'desk', folder: '&'.repeat(1024), host: 'local', hash: HASH };
    await expect(requestToken(store, config, operator, AT)).resolves.toMatchObject({
      status: 'pending',
    });
  });
});
