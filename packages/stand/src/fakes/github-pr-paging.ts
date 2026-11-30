// GitHub's connection paging for the stand's GitHub PR fake, with `fake:<connection>:<n>` cursors.
import { FakeViolation } from './fetch.ts';
import type { Args, Wire, WireObject } from './graphql.ts';

export function page(connection: string, items: readonly Wire[], args: Args): WireObject {
  // The variable check has already made a given `after` a string.
  const after = args['after'] as string | undefined;
  let offset = 0;
  if (after !== undefined) {
    const match = new RegExp(`^fake:${connection}:([1-9][0-9]*)$`).exec(after);
    offset = Number(match?.[1] ?? Number.NaN);
    if (!(offset <= items.length))
      throw new FakeViolation(`Unknown ${connection} cursor ${after}.`);
  }
  const end = offset + Number(args['first']);
  const nodes = items.slice(offset, end);
  return {
    totalCount: items.length,
    nodes,
    pageInfo: {
      hasNextPage: end < items.length,
      endCursor: nodes.length === 0 ? null : `fake:${connection}:${String(offset + nodes.length)}`,
    },
  };
}
// GitHub's backward paging: the `last` items before the `before` cursor, newest page first.
export function pageBack(connection: string, items: readonly Wire[], args: Args): WireObject {
  // The variable check has already made a given `before` a string.
  const before = args['before'] as string | undefined;
  let end = items.length;
  if (before !== undefined) {
    const match = new RegExp(`^fake:${connection}:(0|[1-9][0-9]*)$`).exec(before);
    end = Number(match?.[1] ?? Number.NaN);
    if (!(end <= items.length)) throw new FakeViolation(`Unknown ${connection} cursor ${before}.`);
  }
  const start = Math.max(0, end - Number(args['last']));
  const nodes = items.slice(start, end);
  return {
    totalCount: items.length,
    nodes,
    pageInfo: {
      hasPreviousPage: start > 0,
      startCursor: nodes.length === 0 ? null : `fake:${connection}:${String(start)}`,
    },
  };
}
