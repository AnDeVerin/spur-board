import { z } from 'zod';
import { CHECKS_IGNORED_NOTE, GATE_CONDITIONS, GATE_CONDITION_STATES } from '../enums.ts';
import { GATE_REASONS } from '../events.ts';

/** One exit condition of a column in `task.get` `why.gates[].conditions[]`. */
export const gateConditionSchema = z
  .strictObject({
    condition: z.enum(GATE_CONDITIONS).describe('Exit condition of the column.'),
    state: z
      .enum(GATE_CONDITION_STATES)
      .describe(
        'met; failed; waiting (fails on a fact not known yet); unchecked (an earlier condition failed first).',
      ),
    reason: z
      .enum(GATE_REASONS)
      .nullable()
      .describe('The gate reason a failed or waiting condition reports; null otherwise.'),
    note: z
      .literal(CHECKS_IGNORED_NOTE)
      .optional()
      .describe(
        'Set on a met checks_green or checks_not_red of a PR in a repository with ignoreChecks: true; absent otherwise.',
      ),
  })
  .describe('One exit condition of a column and its state.');
