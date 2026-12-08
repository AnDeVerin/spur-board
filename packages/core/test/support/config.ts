import { configSchema, type Config } from '@spur-board/contracts';
import { SLACK_ON_CONFIG, SLACK_REVIEWS_CONFIG } from '@spur-board/gateway-testkit/config';

/** The `slack` block that turns Slack on, so the board writes gateway rows. */
export const SLACK_ON = SLACK_ON_CONFIG;
/** `SLACK_ON` with the optional reviews space configured too. */
export const SLACK_REVIEWS = SLACK_REVIEWS_CONFIG;

/** A parsed one-project GitHub-issues config; parsing applies the schema defaults. */
export const testConfig = configSchema.parse({
  projects: [
    {
      id: 'proj',
      tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'web', role: 'worker' }],
      columns: [
        { id: 'todo', orchestrator: 'none' },
        { id: 'ready-for-dev', orchestrator: 'none' },
        { id: 'dev', orchestrator: 'none' },
        { id: 'review', orchestrator: 'none' },
        { id: 'qa', orchestrator: 'none' },
        { id: 'ready-to-merge', orchestrator: 'none' },
        { id: 'done', orchestrator: 'none' },
      ],
    },
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
});

/** `testConfig` with Slack off: no operator and no slack block. */
export const slackOffConfig = configSchema.parse({
  projects: testConfig.projects,
  digest: { tz: 'UTC' },
});

/** `testConfig` with the reviews space configured. */
export const reviewsConfig: Config = {
  ...testConfig,
  slack: { ...testConfig.slack, ...SLACK_REVIEWS },
};
