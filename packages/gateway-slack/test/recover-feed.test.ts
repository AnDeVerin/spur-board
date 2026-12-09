import { userIdSchema, type InboundEvent, type RichText } from '@spur-board/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createSlackGateway } from '../src/index.ts';
import { parseRef } from '../src/ref.ts';
import { startFakeSlackApi } from '@spur-board/gateway-slack/testing';

const author = userIdSchema.parse('U_OPERATOR');
const body: RichText = [{ kind: 'paragraph', children: [{ kind: 'text', text: 'question' }] }];
const channelOf = { feed: 'C_FEED', reviews: 'C_REVIEWS' } as const;

async function collect(events: AsyncIterable<InboundEvent>): Promise<InboundEvent[]> {
  const found: InboundEvent[] = [];
  for await (const event of events) found.push(event);
  return found;
}

/** Opens a board thread in `space`, as the sender does for a system block with systemBlocksInFeed. */
async function setup(space: keyof typeof channelOf) {
  const fake = await startFakeSlackApi();
  // Registered now, so a failed open below does not leave the server listening.
  onTestFinished(() => fake.close());
  const gateway = createSlackGateway({
    token: 'xoxb-test',
    now: () => Date.now(),
    appToken: 'xapp-test',
    channels: { orchestrators: 'C_ORCH', feed: channelOf.feed, reviews: channelOf.reviews },
    apiUrl: fake.url,
    requestTimeoutMs: 500,
  });
  const opened = await gateway.deliver({
    key: `recover-${space}-root`,
    maybeSent: false,
    target: { kind: 'open', space, title: 'question' },
    persona: { name: 'test', role: 'board' },
    body,
  });
  if (opened.status !== 'delivered' || opened.conversation === undefined) {
    throw new Error('fake conversation failed to open');
  }
  return { fake, gateway, conversation: opened.conversation };
}

describe('Slack thread recovery outside orchestrators', () => {
  it.each(['feed', 'reviews'] as const)(
    'recovers missed replies of a thread opened in the %s space',
    async (space) => {
      const { fake, gateway, conversation } = await setup(space);
      try {
        await gateway.start(async () => {});
        const root = parseRef(conversation);
        expect(root?.channel).toBe(channelOf[space]);
        const sent = [];
        for (const text of ['first', 'second']) {
          sent.push(await fake.platform.inject({ kind: 'message', conversation, author, text }));
        }
        await fake.platform.settle();
        const recovered = await collect(
          gateway.recover({ conversations: [{ ref: conversation }], since: new Date(0) }),
        );
        expect(recovered.filter((event) => event.kind === 'gap')).toEqual([]);
        const sentRefs = sent.map((item) => item.message);
        const replies = recovered.filter(
          (event): event is Extract<InboundEvent, { kind: 'message' }> =>
            event.kind === 'message' && sentRefs.includes(event.message),
        );
        expect(replies.map((event) => event.text)).toEqual(['first', 'second']);
        for (const reply of replies) {
          expect(parseRef(reply.message)).toMatchObject({
            channel: channelOf[space],
            threadTs: root?.threadTs,
          });
          expect(reply.conversation).toBe(conversation);
          expect('sourceSpace' in reply).toBe(false);
        }
      } finally {
        await gateway.stop();
      }
    },
  );
});
