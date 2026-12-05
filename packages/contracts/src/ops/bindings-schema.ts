import { z } from 'zod';
import {
  ADDRESSEE_SOURCES,
  COLUMN_BINDING_SOURCES,
  COLUMN_IDS,
  OPERATOR_BINDING_SOURCES,
} from '../enums.ts';

/**
 * The effective column orchestrators, operators and curators of the requested projects
 * (`configBindings`).
 */
export const statusBindingsSchema = z
  .strictObject({
    columns: z
      .array(
        z
          .strictObject({
            project: z.string().min(1).describe('Board project.'),
            column: z.enum(COLUMN_IDS).describe('Enabled column with an orchestrator.'),
            orchestrator: z
              .string()
              .min(1)
              .describe('Spur project, or operator, that takes the column turns.'),
            source: z
              .enum(COLUMN_BINDING_SOURCES)
              .describe(
                'project: set in projects[].columns; board-wide: filled from top-level spurProjects.',
              ),
          })
          .describe('One column binding.'),
      )
      .describe('Column orchestrators of each requested project; columns left at none are absent.'),
    operators: z
      .array(
        z
          .strictObject({
            project: z.string().min(1).describe('Board project.'),
            operator: z.string().min(1).describe('Spur project acting as operator there.'),
            source: z
              .enum(OPERATOR_BINDING_SOURCES)
              .describe('project: its own spurProjects; board-wide: top-level spurProjects.'),
          })
          .describe('One operator binding.'),
      )
      .describe('Operator Spur projects of each requested project.'),
    curators: z
      .array(
        z
          .strictObject({
            project: z.string().min(1).describe('Board project.'),
            curator: z.string().min(1).describe('Spur project acting as curator there.'),
          })
          .describe('One curator binding.'),
      )
      .describe(
        'Curator Spur projects of each requested project that has one. A Spur project holds the role each board project gives it, so the board-wide operator can be the curator of one project.',
      ),
    defaultAddressee: z
      .strictObject({
        spurProject: z.string().min(1).describe('Spur project the message goes to.'),
        source: z
          .enum(ADDRESSEE_SOURCES)
          .describe(
            'config: slack.defaultAddressee; board-wide: the board-wide operator; project: the operator of the first board project, in config order, that lists one.',
          ),
      })
      .nullable()
      .describe(
        'Who an orchestrators-channel message without a known @shortName goes to; null when it is left unhandled or answered with the prefixes.',
      ),
  })
  .describe('Effective column orchestrators, operators, curators and default Slack addressee.');
