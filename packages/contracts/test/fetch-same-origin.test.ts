import { describe, expect, it } from 'vitest';
import { fetchSameOrigin } from '../src/index.ts';

const ORIGIN = 'http://provider.test.invalid';
const START = new URL(`${ORIGIN}/api/sessions`);

interface Seen {
  url: string;
  method: string;
  body: unknown;
  authorization: string | null;
  key: string | null;
  redirect: RequestRedirect | undefined;
}

/** Answers each request with the next of `replies`, then 200; records every request. */
function stub(replies: ((url: URL) => Response)[]) {
  const seen: Seen[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    seen.push({
      url: url.href,
      method: init?.method ?? 'GET',
      body: init?.body,
      authorization: headers.get('authorization'),
      key: headers.get('idempotency-key'),
      redirect: init?.redirect,
    });
    const reply = replies.shift();
    return Promise.resolve(reply === undefined ? Response.json({ ok: true }) : reply(url));
  };
  return { seen, fetcher };
}

const to = (status: number, location: string | null) => () =>
  new Response(null, { status, headers: location === null ? {} : { Location: location } });

const headers = { Authorization: 'Bearer token-for-tests', 'Idempotency-Key': 'board:doorbell:1' };
const get: RequestInit = { headers };
const post: RequestInit = { method: 'POST', headers, body: '{"message":"ring"}' };

describe('fetchSameOrigin', () => {
  it.each<[string, RequestInit, ((url: URL) => Response)[], number | string, string[]]>([
    ...[301, 302, 303, 307, 308].map(
      (status): [string, RequestInit, ((url: URL) => Response)[], number, string[]] => [
        `follows a same-origin ${String(status)} on GET`,
        get,
        [to(status, '/api/sessions/')],
        200,
        [START.href, `${ORIGIN}/api/sessions/`],
      ],
    ),
    ...[307, 308].map(
      (status): [string, RequestInit, ((url: URL) => Response)[], number, string[]] => [
        `follows a same-origin ${String(status)} on POST with its body`,
        post,
        [to(status, `${ORIGIN}/api/sessions/x/send`)],
        200,
        [START.href, `${ORIGIN}/api/sessions/x/send`],
      ],
    ),
    [
      'refuses a 302 on POST',
      post,
      [to(302, '/elsewhere')],
      'a POST follows only 307 and 308',
      [START.href],
    ],
    [
      'refuses a redirect to another origin',
      get,
      [to(307, 'http://other.test.invalid/api/sessions')],
      'another origin',
      [START.href],
    ],
    ['refuses a redirect without Location', get, [to(302, null)], 'no Location', [START.href]],
    [
      'refuses a sixth redirect',
      get,
      Array.from({ length: 6 }, (_, i) => to(302, `/hop-${String(i + 1)}`)),
      'more than 5 redirects',
      [START.href, ...Array.from({ length: 5 }, (_, i) => `${ORIGIN}/hop-${String(i + 1)}`)],
    ],
  ])('%s', async (_name, init, replies, outcome, urls) => {
    const { seen, fetcher } = stub(replies);
    const result = fetchSameOrigin(fetcher, START, init);
    if (typeof outcome === 'number') expect((await result).status).toBe(outcome);
    else await expect(result).rejects.toThrow(outcome);
    expect(seen.map(({ url }) => url)).toEqual(urls);
    for (const request of seen) {
      expect(request).toMatchObject({
        method: init.method ?? 'GET',
        body: init.body,
        authorization: 'Bearer token-for-tests',
        key: 'board:doorbell:1',
        redirect: 'manual',
      });
    }
  });
});
