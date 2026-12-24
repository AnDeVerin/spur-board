import { describe, expect, it } from 'vitest';
import { fetchWithinBase } from '../src/index.ts';

const ORIGIN = 'http://provider.test.invalid';
const BASE = new URL(`${ORIGIN}/api/`);
const START = new URL(`${ORIGIN}/api/sessions`);
/** Another source mounted deeper on the same origin; its token stays its own. */
const SCOPE = { base: BASE, refused: [new URL(`${ORIGIN}/api/team/`)] };
const BODY = '{"message":"ring"}';

interface Seen {
  url: string;
  method: string;
  body: unknown;
  contentType: string | null;
  authorization: string | null;
  key: string | null;
  version: string | null;
  redirect: RequestRedirect | undefined;
}

type Reply = () => Response;

/** Answers each request with the next of `replies`, then 200; records every request. */
function stub(replies: Reply[]) {
  const seen: Seen[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    seen.push({
      url: url.href,
      method: init?.method ?? 'GET',
      body: init?.body ?? null,
      contentType: headers.get('content-type'),
      authorization: headers.get('authorization'),
      key: headers.get('idempotency-key'),
      version: headers.get('x-board-version'),
      redirect: init?.redirect,
    });
    const reply = replies.shift();
    return Promise.resolve(reply === undefined ? Response.json({ ok: true }) : reply());
  };
  return { seen, fetcher };
}

const to =
  (status: number, location: string | null): Reply =>
  () =>
    new Response(null, { status, headers: location === null ? {} : { Location: location } });

const auth = {
  Authorization: 'Bearer token-for-tests',
  'Idempotency-Key': 'board:doorbell:1',
  'x-board-version': '1.2.3',
};
const get: RequestInit = { headers: auth };
const post: RequestInit = {
  method: 'POST',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: BODY,
};

/** A hop as sent: its URL and method; a GET carries no body and no Content-Type. */
const hop = (path: string, method: 'GET' | 'POST') => ({ url: `${ORIGIN}${path}`, method });

describe('fetchWithinBase', () => {
  it.each<[string, RequestInit, Reply[], number | string, ReturnType<typeof hop>[]]>([
    ...[301, 302, 303, 307, 308].map(
      (status): [string, RequestInit, Reply[], number, ReturnType<typeof hop>[]] => [
        `follows a ${String(status)} on GET inside the base`,
        get,
        [to(status, '/api/sessions/')],
        200,
        [hop('/api/sessions', 'GET'), hop('/api/sessions/', 'GET')],
      ],
    ),
    ...[307, 308].map(
      (status): [string, RequestInit, Reply[], number, ReturnType<typeof hop>[]] => [
        `follows a ${String(status)} on POST with its method and body`,
        post,
        [to(status, `${ORIGIN}/api/sessions/x/send`)],
        200,
        [hop('/api/sessions', 'POST'), hop('/api/sessions/x/send', 'POST')],
      ],
    ),
    ...[301, 302, 303].map(
      (status): [string, RequestInit, Reply[], number, ReturnType<typeof hop>[]] => [
        `turns a POST ${String(status)} into a GET of the receipt, whose 200 is the answer`,
        post,
        [to(status, 'receipts/1')],
        200,
        [hop('/api/sessions', 'POST'), hop('/api/receipts/1', 'GET')],
      ],
    ),
    [
      'follows a redirect into a deeper path of the base',
      get,
      [to(302, '/api/v2/sessions')],
      200,
      [hop('/api/sessions', 'GET'), hop('/api/v2/sessions', 'GET')],
    ],
    [
      'refuses a redirect into a deeper mount of another source',
      get,
      [to(307, '/api/team/sessions')],
      'a target outside the provider API',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'follows a redirect to a deeper path that is no source base',
      get,
      [to(307, '/api/teamwork/sessions')],
      200,
      [hop('/api/sessions', 'GET'), hop('/api/teamwork/sessions', 'GET')],
    ],
    [
      "refuses a redirect to another provider's path on the same origin",
      get,
      [to(307, '/other/sessions')],
      'a target outside the provider API',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'refuses a redirect to the origin root',
      get,
      [to(302, '/')],
      'a target outside the provider API',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'refuses a redirect to a sibling path that shares the prefix',
      get,
      [to(302, '/apix/sessions')],
      'a target outside the provider API',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'refuses a redirect to another origin',
      get,
      [to(307, 'http://other.test.invalid/api/sessions')],
      'a target outside the provider API',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'refuses a redirect without Location',
      get,
      [to(302, null)],
      'no Location',
      [hop('/api/sessions', 'GET')],
    ],
    [
      'refuses a sixth redirect',
      get,
      Array.from({ length: 6 }, (_, i) => to(302, `/api/hop-${String(i + 1)}`)),
      'more than 5 redirects',
      [
        hop('/api/sessions', 'GET'),
        ...Array.from({ length: 5 }, (_, i) => hop(`/api/hop-${String(i + 1)}`, 'GET')),
      ],
    ],
  ])('%s', async (_name, init, replies, outcome, hops) => {
    const { seen, fetcher } = stub(replies);
    const result = fetchWithinBase(fetcher, SCOPE, START, init);
    if (typeof outcome === 'number') expect((await result).status).toBe(outcome);
    else await expect(result).rejects.toThrow(outcome);
    expect(seen.map(({ url, method }) => ({ url, method }))).toEqual(hops);
    for (const request of seen) {
      const posted = request.method === 'POST';
      expect(request).toMatchObject({
        body: posted ? BODY : null,
        contentType: posted ? 'application/json' : null,
        authorization: 'Bearer token-for-tests',
        key: 'board:doorbell:1',
        version: '1.2.3',
        redirect: 'manual',
      });
    }
  });

  it('takes a base without a trailing slash as a directory', async () => {
    const { seen, fetcher } = stub([to(302, '/api/sessions/'), to(302, '/apix')]);
    await expect(
      fetchWithinBase(fetcher, { base: new URL(`${ORIGIN}/api`), refused: [] }, START, get),
    ).rejects.toThrow('a target outside the provider API');
    expect(seen.map(({ url }) => url)).toEqual([START.href, `${ORIGIN}/api/sessions/`]);
  });
});
