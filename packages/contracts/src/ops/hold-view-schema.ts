import { z } from 'zod';
import { ADDRESSEE_ROLES } from '../enums.ts';
import { actorIdSchema, blockIdSchema } from '../ids.ts';

/** The open hold on a task, as `task.get --why` and `status.get` show it. */
export const holdField = z
  .strictObject({
    block: blockIdSchema,
    reason: z.string().describe('Whom the task waits for outside the Board, and for what.'),
    author: actorIdSchema,
    addressee: z.enum(ADDRESSEE_ROLES).describe('The role whose open turn the hold silences.'),
    since: z.iso.datetime().describe('When the hold was opened, ISO 8601 UTC.'),
  })
  .optional()
  .describe('The open hold; absent when none is open or from an older daemon.');
