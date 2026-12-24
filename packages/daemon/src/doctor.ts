import {
  checkAccessDenied,
  classifyHttpFailure,
  graphEnvelopeWire,
  graphqlFailure,
  readBranchRule,
  readProjectMirror,
  sampleLinkRules,
  teamScopeDenied,
} from '@spur-board/adapters';
import {
  AdapterError,
  DOCTOR_FIX_MAX,
  MIRROR_FAILURES,
  SLACK_BOT_SCOPES,
  SLACK_OFF_FIX,
  SLACK_PARTLY_FIX,
  SPUR_MIN_VERSION,
  apiBaseUrl,
  approvalRuleOf,
  configBindings,
  readyMirrorOf,
  requiredSecretKeys,
  slackConfigured,
  type Config,
  type MirrorFailureCode,
  type ReadyMirror,
  type DoctorCheck as Check,
  type DoctorReport,
  repoSlugs,
  repoSettings,
} from '@spur-board/contracts';
import {
  curatorSessions,
  orchestratorSessions,
  tokenAttention,
  tokenAttentionLine,
  type Store,
} from '@spur-board/core';
import { lstat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { providerChecks } from './doctor-providers.ts';
import type { ModuleContext } from './lifecycle.ts';
import { spurErrorText, spurSendRequest } from './spur-port.ts';

const DEADLINE_MS = 5_000;
const SPUR_PROBE_SESSION = 'spur-board-doctor-probe';
const SPUR_SEND_UNREACHABLE_FIX =
  'Start Spur or correct adapters.spur.baseUrl in config.yaml, then restart the service; the daemon sends doorbells to that Spur API.';
const SPUR_SEND_FIX =
  'The Spur API at adapters.spur.baseUrl did not accept a doorbell send; update Spur or point adapters.spur.baseUrl at the Spur daemon.';
const SPUR_VERSION_UNREAD_FIX = `Could not read a Spur release version from GET /info at adapters.spur.baseUrl. Start Spur, or make sure the running Spur daemon is ${SPUR_MIN_VERSION} or newer: upgrade Spur if needed, restart the Spur daemon, then rerun board doctor.`;
// A Spur release, or the `git describe` form of a source checkout, which counts as its base tag.
const SPUR_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-\d+-g[0-9a-f]+)?$/;
const spurInfoWire = z.object({ version: z.string().max(64) });
const GITHUB_FIX = 'Check the GitHub token and repository access.';
const GITHUB_CHECKS_FIX =
  'Use a classic GitHub personal access token with the repo scope, authorized for organization SSO where required, to read check runs.';
const GITHUB_TEAMS_FIX =
  'Use a classic GitHub personal access token with the repo and read:org scopes to read requested review teams.';
const GITHUB_THROTTLED_FIX =
  'GitHub is rate limiting this token, so access was not checked; rerun board doctor after the limit resets.';
// GitHub normalizes granted scopes: write:org and admin:org include read:org.
const GITHUB_ORG_READ_SCOPES = new Set(['read:org', 'write:org', 'admin:org']);
const GITHUB_PROBE_BRANCH = `
    defaultBranchRef { target { ... on Commit {
      statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name } } } }
    } } }`;
// The permission probe; `branch` false leaves out the default branch, for a repo no project
// watches (`watchDefaultBranch: false`).
const githubProbe = (
  branch: boolean,
): string => `query DoctorGithubPermissions($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(first: 10, states: [OPEN], orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name } } } }
        reviewRequests(first: 100) { nodes { requestedReviewer { ... on Team { slug } } } }
      }
    }${branch ? GITHUB_PROBE_BRANCH : ''}
  }
}`;

// Runs `call` under logCall with a `deadlineMs` deadline that also aborts its signal; any failure
// is logged as `failure`, so no vendor text reaches the log, and returns null.
async function deadlineCall<T>(
  ctx: ModuleContext<Store>,
  deadlineMs: number,
  name: string,
  failure: string,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const controller = new AbortController();
  const deadline = setTimeout(() => {
    controller.abort();
  }, deadlineMs);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(new Error(`${failure}: timed out`));
      },
      { once: true },
    );
  });
  try {
    return await ctx.logCall(name, async () => {
      try {
        return await Promise.race([call(controller.signal), aborted]);
      } catch {
        throw new Error(failure);
      }
    });
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

// A GitHub probe's response; `failure` classifies a failed one, whose body is read only for the
// adapter's rate-limit rule and never leaves this module.
interface GithubReply {
  response: Response;
  failure: AdapterError | null;
  body: unknown;
}

// Sends one GitHub probe and reads its body inside the doctor deadline, so a stalled body ends
// there too; an unreadable failed body counts as none.
function githubCall(
  ctx: ModuleContext<Store>,
  deadlineMs: number,
  send: (signal: AbortSignal) => Promise<Response>,
  json: boolean,
): Promise<GithubReply | null> {
  return deadlineCall(
    ctx,
    deadlineMs,
    'doctor.github',
    'GitHub doctor probe failed',
    async (signal) => {
      const response = await send(signal);
      if (response.ok)
        return {
          response,
          failure: null,
          body: json ? ((await response.json()) as unknown) : null,
        };
      const body = await response.text().catch(() => undefined);
      const failure = classifyHttpFailure(
        { status: response.status, headers: response.headers, body },
        ctx.clock.now(),
      );
      return { response, failure, body: null };
    },
  );
}

function githubHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
}

function githubGraphql(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string,
  repo: string,
  query: string,
): Promise<GithubReply | null> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) return Promise.resolve(null);
  return githubCall(
    ctx,
    deadlineMs,
    (signal) =>
      fetcher('https://api.github.com/graphql', {
        method: 'POST',
        headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { owner, repo: name } }),
        signal,
      }),
    true,
  );
}

// A repo's GitHub finding: null passes; a throttled token is a warning, its access unchecked.
type GithubFinding = { status: 'fail' | 'warning'; fix: string } | null;
const githubFail = (fix: string): GithubFinding => ({ status: 'fail', fix });
const githubHttpFinding = (failure: AdapterError): GithubFinding =>
  failure.kind === 'throttled'
    ? { status: 'warning', fix: GITHUB_THROTTLED_FIX }
    : githubFail(GITHUB_FIX);
const githubDataWire = z.object({
  repository: z.object({ pullRequests: z.object({ nodes: z.array(z.unknown()) }) }),
});

// Classifies one repo with the adapter's HTTP and GraphQL rules, then the doctor's scope header.
async function githubRepoFinding(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string,
  repo: string,
  branch: boolean,
): Promise<GithubFinding> {
  const query = githubProbe(branch);
  const rest = await githubCall(
    ctx,
    deadlineMs,
    (signal) =>
      fetcher(`https://api.github.com/repos/${repo}`, { headers: githubHeaders(token), signal }),
    false,
  );
  if (rest === null) return githubFail(GITHUB_FIX);
  if (rest.failure !== null) return githubHttpFinding(rest.failure);
  const probe = await githubGraphql(ctx, fetcher, deadlineMs, token, repo, query);
  if (probe === null) return githubFail(GITHUB_FIX);
  if (probe.failure !== null) return githubHttpFinding(probe.failure);
  const envelope = graphEnvelopeWire.safeParse(probe.body);
  if (!envelope.success) return githubFail(GITHUB_FIX);
  const errors = envelope.data.errors ?? [];
  const failure = graphqlFailure(errors, query, probe.response.headers, ctx.clock.now());
  if (failure?.kind === 'throttled') return githubHttpFinding(failure);
  if (failure !== null)
    return githubFail(
      errors.some((error) => teamScopeDenied(error, query)) ? GITHUB_TEAMS_FIX : GITHUB_FIX,
    );
  if (checkAccessDenied(errors)) return githubFail(GITHUB_CHECKS_FIX);
  if (errors.length > 0) return githubFail(GITHUB_FIX);
  if (!githubDataWire.safeParse(envelope.data.data).success) return githubFail(GITHUB_FIX);
  const scopes = rest.response.headers.get('x-oauth-scopes');
  if (
    scopes !== null &&
    !scopes.split(',').some((scope) => GITHUB_ORG_READ_SCOPES.has(scope.trim()))
  )
    return githubFail(GITHUB_TEAMS_FIX);
  return null;
}

// Any failing repo fails the check; otherwise a throttled repo makes it a warning.
function githubCheck(findings: readonly GithubFinding[]): Check {
  const id = 'github.credentials';
  const failed = findings.find((finding) => finding?.status === 'fail');
  if (failed) return check(id, false, failed.fix);
  const throttled = findings.find((finding) => finding?.status === 'warning');
  return throttled ? warning(id, throttled.fix) : check(id, true, GITHUB_FIX);
}

type Project = Config['projects'][number];
type LinkSample = Awaited<ReturnType<typeof sampleLinkRules>>;
// One project's link-rule finding; `null` sample means the PRs could not be read.
type LinkOutcome =
  | { project: Project; repo: string; polled: false }
  | { project: Project; repo: string; polled: true; sample: LinkSample | null };
const BRANCH_MAX = 40;
const NAMED_PRS = 3;
const LINK_RULES_TAIL = "Change projects[].link to the repo's branch and PR title rules.";
const LINK_RULES_TOKEN_FIX =
  'Add GITHUB_TOKEN to secrets.env, then rerun board doctor to compare projects[].link with recent PRs.';

function sampleProject(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string,
  project: Project,
  repo: string,
): Promise<LinkSample | null> {
  return deadlineCall(ctx, deadlineMs, 'doctor.link_rules', 'GitHub link sample failed', (signal) =>
    sampleLinkRules(
      { repo, login: project.operatorGithubLogin, tracker: project.tracker, link: project.link },
      { token, now: () => ctx.clock.now(), fetch: fetcher, signal },
    ),
  );
}

function sampleLinks(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string | undefined,
): Promise<LinkOutcome[]> | null {
  // A github-issues project links PRs in tracker.repo; a Jira project in every repos entry.
  const projects = ctx.config.projects.flatMap((project) =>
    project.tracker.type === 'github-issues'
      ? [{ project, repo: project.tracker.repo }]
      : repoSlugs(project).map((repo) => ({ project, repo })),
  );
  if (token === undefined) return null;
  return Promise.all(
    projects.map(async ({ project, repo }): Promise<LinkOutcome> => {
      const polled = repoSlugs(project).some((entry) => entry.toLowerCase() === repo.toLowerCase());
      return polled
        ? {
            project,
            repo,
            polled,
            sample: await sampleProject(ctx, fetcher, deadlineMs, token, project, repo),
          }
        : { project, repo, polled };
    }),
  );
}

// Branch names are the operator's own; strip what could break the backticks or the terminal.
function branchText(branch: string): string {
  const clean = branch.replace(/[\u0000-\u001f\u007f-\u009f`]/g, '');
  return clean.length > BRANCH_MAX ? `${clean.slice(0, BRANCH_MAX)}...` : clean;
}

interface LinkSegment {
  problem: boolean;
  unmatched: boolean;
  text: (branches: boolean) => string;
}

function linkSegment(outcome: LinkOutcome): LinkSegment {
  const { project, repo } = outcome;
  const fixed = (text: string): LinkSegment => ({
    problem: true,
    unmatched: false,
    text: () => `${project.id}: ${text}`,
  });
  if (!outcome.polled)
    return fixed(`${repo} is not in projects[].repos, so its PRs are not polled`);
  const { sample } = outcome;
  if (sample === null) return fixed(`could not read PRs in ${repo}`);
  if (sample.sampled === 0)
    return fixed(`skipped: no PRs by ${project.operatorGithubLogin} in ${repo}`);
  const count = `${project.id}: link rules match ${String(sample.sampled - sample.unmatched.length)} of the last ${String(sample.sampled)} PRs in ${repo}`;
  if (sample.unmatched.length === 0) return { problem: false, unmatched: false, text: () => count };
  const more = sample.unmatched.length - NAMED_PRS;
  return {
    problem: true,
    unmatched: true,
    text: (branches) =>
      `${count}; not matched: ${sample.unmatched
        .slice(0, NAMED_PRS)
        .map((pr) => `#${String(pr.number)}${branches ? ` \`${branchText(pr.branch)}\`` : ''}`)
        .join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`,
  };
}

// The fix fits DOCTOR_FIX_MAX: full text, then without branch names, then the leading projects that
// fit and a count of the rest, then the fallback.
function fitFix(segments: readonly LinkSegment[], tail: string, fallback: string): string {
  for (const branches of [true, false]) {
    const full = `${segments.map((segment) => segment.text(branches)).join('. ')}.${tail}`;
    if (full.length <= DOCTOR_FIX_MAX) return full;
  }
  const texts = segments.map((segment) => segment.text(false));
  for (let kept = texts.length - 1; kept > 0; kept -= 1) {
    const text = `${texts.slice(0, kept).join('. ')}; and ${String(texts.length - kept)} more projects.${tail}`;
    if (text.length <= DOCTOR_FIX_MAX) return text;
  }
  return fallback;
}

function linkRulesCheck(outcomes: readonly LinkOutcome[] | null): Check {
  const id = 'link.rules';
  if (outcomes === null) return warning(id, LINK_RULES_TOKEN_FIX);
  const segments = outcomes.map(linkSegment);
  const problems = segments.filter((segment) => segment.problem);
  if (problems.length === 0)
    return {
      id,
      status: 'pass',
      blocking: false,
      fix: fitFix(
        segments,
        '',
        `link rules match every sampled PR in ${String(segments.length)} projects.`,
      ),
    };
  return warning(
    id,
    fitFix(
      problems,
      problems.some((segment) => segment.unmatched) ? ` ${LINK_RULES_TAIL}` : '',
      `link rules miss recent PRs in ${String(problems.length)} projects; change projects[].link to the repo's branch and PR title rules.`,
    ),
  );
}

type BranchRule = Awaited<ReturnType<typeof readBranchRule>>;
// One github-rules project repo's read: `found` null when the repo has no default branch.
type RuleOutcome = { project: Project; repo: string; read: { found: BranchRule } | null };
const REVIEW_RULE_TOKEN_FIX =
  'Add GITHUB_TOKEN to secrets.env, then rerun board doctor to read the review rule of each approvalRule github-rules repo.';
const REVIEW_RULE_ADD_TAIL = ' Require an approval or code owner review on the default branch';
// Removing approvalRule turns off the gate of every repo of the project, ruled and unread ones too.
const REVIEW_RULE_REMOVE_TAIL = ', or remove approvalRule';
// A failed read leaves the rule in force, unread: the fix is access, not a weaker gate.
const REVIEW_RULE_READ_TAIL =
  " Give the token read access to the default branch's branch protection and rulesets, then rerun board doctor.";

/** The repos of the projects whose External Review sets `approvalRule: github-rules`. */
function ruledRepos(config: Config): { project: Project; repo: string }[] {
  return config.projects.flatMap((project) =>
    approvalRuleOf(project) === 'github-rules'
      ? repoSlugs(project).map((repo) => ({ project, repo }))
      : [],
  );
}

function readReviewRules(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string,
): Promise<RuleOutcome[]> {
  return Promise.all(
    ruledRepos(ctx.config).map(async ({ project, repo }) => ({
      project,
      repo,
      read: await deadlineCall(
        ctx,
        deadlineMs,
        'doctor.review_rule',
        'GitHub review rule read failed',
        async (signal) => ({
          found: await readBranchRule(repo, {
            token,
            now: () => ctx.clock.now(),
            fetch: fetcher,
            signal,
          }),
        }),
      ),
    })),
  );
}

const yesNo = (value: boolean): string => (value ? 'yes' : 'no');
const RULE_SOURCE_TEXT = {
  'branch-protection': 'branch protection',
  ruleset: 'ruleset',
} as const;

// One repo's review rule finding; `cause` picks the remediation of a problem.
type RuleSegment = LinkSegment & {
  project: string;
  cause: 'unfollowed' | 'unread' | null;
};

function ruleSegment({ project, repo, read }: RuleOutcome): RuleSegment {
  const problem = (text: string, cause: 'unfollowed' | 'unread'): RuleSegment => ({
    problem: true,
    unmatched: false,
    project: project.id,
    cause,
    text: () => `${project.id} ${repo}: ${text}`,
  });
  if (read === null) return problem('could not read the review rule', 'unread');
  if (read.found === null) return problem('no default branch', 'unfollowed');
  const { branch, rule } = read.found;
  const where = `${project.id} ${repo}@${branchText(branch)}`;
  const unfollowed = (text: string): RuleSegment => ({
    problem: true,
    unmatched: false,
    project: project.id,
    cause: 'unfollowed',
    text: () => `${where}: ${text}, no review rule to follow`,
  });
  // A null rule is a rules page past the first or without pageInfo: a rule may be in force,
  // partly or wholly unread.
  if (rule === null)
    return {
      problem: true,
      unmatched: false,
      project: project.id,
      cause: 'unread',
      text: () => `${where}: could not confirm all ruleset rules were read`,
    };
  if (rule.sources.length === 0) return unfollowed('no branch protection or ruleset');
  const sources = rule.sources.map((source) => RULE_SOURCE_TEXT[source]).join(' and ');
  const checks = rule.requiredChecks.length === 0 ? 'none' : rule.requiredChecks.join(', ');
  const summary = `${sources}: ${String(rule.approvals ?? 0)} approvals, code owners ${yesNo(rule.codeOwners)}, resolved conversations ${yesNo(rule.conversationResolution)}, checks ${checks}`;
  if ((rule.approvals ?? 0) === 0 && !rule.codeOwners && !rule.conversationResolution)
    return unfollowed(summary);
  return {
    problem: false,
    unmatched: false,
    project: project.id,
    cause: null,
    text: () => `${where}: ${summary}`,
  };
}

// Absent without a github-rules project; never blocking.
function reviewRuleCheck(outcomes: readonly RuleOutcome[] | null): Check {
  const id = 'github.review_rule';
  if (outcomes === null) return warning(id, REVIEW_RULE_TOKEN_FIX);
  const segments = outcomes.map(ruleSegment);
  const problems = segments.filter((segment) => segment.problem);
  if (problems.length === 0)
    return {
      id,
      status: 'pass',
      blocking: false,
      fix: fitFix(segments, '', `Read the review rule of ${String(segments.length)} repos.`),
    };
  const has = (cause: RuleSegment['cause']) => problems.some((segment) => segment.cause === cause);
  // Removal is advised only while every repo of each project with a repo lacking a rule lacks one
  // too: a rule left unread or in force still gates its repo through the shared column key.
  const gatedIn = new Set(
    segments.filter((segment) => segment.cause !== 'unfollowed').map((segment) => segment.project),
  );
  const removable = problems.every(
    (segment) => segment.cause !== 'unfollowed' || !gatedIn.has(segment.project),
  );
  const addTail = `${REVIEW_RULE_ADD_TAIL}${removable ? REVIEW_RULE_REMOVE_TAIL : ''}.`;
  const tail = `${has('unfollowed') ? addTail : ''}${has('unread') ? REVIEW_RULE_READ_TAIL : ''}`;
  return warning(
    id,
    fitFix(
      [...problems, ...segments.filter((segment) => !segment.problem)],
      tail,
      `${String(problems.length)} repos have no review rule to follow or could not be read.${tail}`,
    ),
  );
}

type MirrorRead = Awaited<ReturnType<typeof readProjectMirror>>;
// One mirrored project's read: its result, the failure code it gave, or null when it timed out or
// failed without a code.
type MirrorOutcome = {
  project: Project;
  repo: string;
  mirror: ReadyMirror;
  read: { found: MirrorRead } | { code: MirrorFailureCode; message: string } | null;
};
const MIRROR_TOKEN_FIX =
  'Add GITHUB_TOKEN with the read:project scope to secrets.env, then rerun board doctor to read the GitHub Project each ready-for-dev column mirrors.';
const MIRROR_UNREAD_FIX =
  'Rerun board doctor; if the GitHub Project still cannot be read in time, check the daemon log for the GitHub error.';

/** The projects whose ready-for-dev column mirrors a GitHub Project, with their tracker repo. */
function mirroredProjects(config: Config): Omit<MirrorOutcome, 'read'>[] {
  return config.projects.flatMap((project) => {
    const mirror = readyMirrorOf(project);
    return mirror === undefined || project.tracker.type !== 'github-issues'
      ? []
      : [{ project, repo: project.tracker.repo, mirror }];
  });
}

function readMirrors(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  token: string,
): Promise<MirrorOutcome[]> {
  return Promise.all(
    mirroredProjects(ctx.config).map(async (entry) => ({
      ...entry,
      // A coded failure is kept as the value: deadlineCall turns a rejection into null.
      read: await deadlineCall(
        ctx,
        deadlineMs,
        'doctor.mirror',
        'GitHub Project mirror read failed',
        async (signal) => {
          try {
            return {
              found: await readProjectMirror(
                { repo: entry.repo, mirror: entry.mirror },
                { token, now: () => ctx.clock.now(), fetch: fetcher, signal },
              ),
            };
          } catch (error) {
            if (!(error instanceof AdapterError) || error.code === undefined) throw error;
            return { code: error.code, message: error.message };
          }
        },
      ),
    })),
  );
}

// One mirror's finding; `cause` is the failure code or `unread`, null when it read.
type MirrorSegment = LinkSegment & { cause: MirrorFailureCode | 'unread' | null };

function mirrorSegment({ project, mirror, read }: MirrorOutcome): MirrorSegment {
  const where = `${project.id} ${mirror.project}`;
  if (read === null)
    return {
      problem: true,
      unmatched: false,
      cause: 'unread',
      text: () => `${where}: could not read the Project`,
    };
  if ('code' in read) {
    const detail =
      read.code === 'mirror_field_not_found'
        ? `, field ${mirror.field} option ${mirror.value}`
        : '';
    return {
      problem: true,
      unmatched: false,
      cause: read.code,
      text: () => `${where}: ${read.code}${detail}`,
    };
  }
  // The title is the Project owner's own text; strip what could break the terminal.
  const title = branchText(read.found.title);
  return {
    problem: false,
    unmatched: false,
    cause: null,
    text: () => `${where} "${title}": field ${mirror.field}, option ${mirror.value}`,
  };
}

// Absent without a mirrored ready-for-dev column; never blocking. The fix of the first problem's
// cause follows the list; the other codes are named, each documented in docs/errors.md.
function mirrorCheck(outcomes: readonly MirrorOutcome[] | null): Check {
  const id = 'github.mirror';
  if (outcomes === null) return warning(id, MIRROR_TOKEN_FIX);
  const segments = outcomes.map(mirrorSegment);
  const problems = segments.filter((segment) => segment.problem);
  const first = problems[0]?.cause;
  if (first === undefined || first === null)
    return {
      id,
      status: 'pass',
      blocking: false,
      fix: fitFix(segments, '', `Read the GitHub Project of ${String(segments.length)} projects.`),
    };
  const tail = ` ${first === 'unread' ? MIRROR_UNREAD_FIX : MIRROR_FAILURES[first].fix}`;
  return warning(
    id,
    fitFix(
      [...problems, ...segments.filter((segment) => !segment.problem)],
      tail,
      `${String(problems.length)} mirrored GitHub Projects could not be read.${tail}`,
    ),
  );
}

const CURATOR_TAIL = 'Start a Spur session of each curator with no live session.';

// Projects whose curator has no live session come first; never blocking.
function curatorSessionsCheck(entries: Awaited<ReturnType<typeof curatorSessions>>): Check {
  const id = 'curator.sessions';
  const segment = (text: string, problem: boolean): LinkSegment => ({
    problem,
    unmatched: false,
    text: () => text,
  });
  const segments = entries.map(({ project, curator, session }) =>
    curator === null
      ? segment(`${project}: no curator configured`, false)
      : session === null
        ? segment(`${project}: curator ${curator}, no live session`, true)
        : segment(`${project}: curator ${curator}, session ${session}`, false),
  );
  const missing = segments.filter((entry) => entry.problem).length;
  if (missing === 0)
    return {
      id,
      status: 'pass',
      blocking: false,
      fix: fitFix(
        segments,
        '',
        `Every configured curator has a live session in ${String(segments.length)} projects.`,
      ),
    };
  return warning(
    id,
    fitFix(
      [...segments.filter((entry) => entry.problem), ...segments.filter((entry) => !entry.problem)],
      ` ${CURATOR_TAIL}`,
      `${String(missing)} curators have no live session. Start a Spur session of each.`,
    ),
  );
}

function orchestratorSessionsCheck(
  entries: Awaited<ReturnType<typeof orchestratorSessions>>,
): Check {
  const segments: LinkSegment[] = entries.map(
    ({ project, orchestrator, source, session, columns }) => ({
      problem: session === null || columns.length === 0,
      unmatched: false,
      text: () =>
        `${project}: orchestrator ${orchestrator} (${source}), ${session === null ? 'no live session' : `session ${session}`}, ${columns.length === 0 ? 'unused by columns' : `columns ${columns.join(', ')}`}`,
    }),
  );
  const problems = segments.filter((entry) => entry.problem);
  const fix = fitFix(
    [...problems, ...segments.filter((entry) => !entry.problem)],
    problems.length === 0 ? '' : ' Assign a column and start a live session for each orchestrator.',
    `${String(entries.length)} orchestrators; ${String(problems.length)} need a column or live session.`,
  );
  return problems.length === 0
    ? { id: 'orchestrator.sessions', status: 'pass', blocking: false, fix }
    : warning('orchestrator.sessions', fix);
}

/** Each project's operator Spur projects with their source, then the default Slack addressee. */
function operatorBindingsText(config: Config): string {
  const bindings = configBindings(config, new Set(config.projects.map((project) => project.id)));
  const segments: LinkSegment[] = config.projects.flatMap((project) => {
    const rows = bindings.operators.filter((row) => row.project === project.id);
    if (rows.length === 0) return [];
    const names = rows.map((row) => `${row.operator} (${row.source})`).join(', ');
    return [{ problem: false, unmatched: false, text: () => `${project.id}: operator ${names}` }];
  });
  const addressee = bindings.defaultAddressee;
  const tail =
    addressee === null
      ? ''
      : ` Default Slack addressee: ${addressee.spurProject} (${addressee.source}).`;
  const count = `${String(segments.length)} projects have an operator Spur project.`;
  return fitFix(
    segments,
    tail,
    `${count}${tail}`.length <= DOCTOR_FIX_MAX ? `${count}${tail}` : count,
  );
}

function check(id: string, ok: boolean, fix: string): Check {
  return { id, status: ok ? 'pass' : 'fail', blocking: !ok, fix: ok ? null : fix };
}

function warning(id: string, fix: string): Check {
  return { id, status: 'warning', blocking: false, fix };
}

/**
 * Whether a token's folder on this host still holds `.spur-board/token` as a regular file. Null
 * for a token of another host, or when the folder cannot be read for another reason.
 */
async function tokenFilePresent(token: { folder: string; host: string }): Promise<boolean | null> {
  if (token.host !== hostname()) return null;
  try {
    return (await lstat(join(token.folder, '.spur-board', 'token'))).isFile();
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null;
  }
}

async function operatorTokensCheck(ctx: ModuleContext<Store>, config: Config): Promise<Check> {
  const days = config.operatorAccess.unusedAfterDays;
  const attention = await tokenAttention(
    ctx.store,
    new Date(ctx.clock.now()),
    days,
    tokenFilePresent,
  );
  const line = tokenAttentionLine(attention, days);
  return line === null
    ? { id: 'operator.tokens', status: 'pass', blocking: false, fix: null }
    : warning('operator.tokens', line);
}

function spurVersionParts(version: string): number[] | null {
  const parts = SPUR_VERSION.exec(version);
  return parts === null ? null : parts.slice(1, 4).map(Number);
}

/** `spur.version` from the version the running Spur daemon reports, or null when unread. */
function spurVersionCheck(version: string | null): Check {
  const id = 'spur.version';
  const parts = version === null ? null : spurVersionParts(version);
  const min = spurVersionParts(SPUR_MIN_VERSION);
  if (version === null || parts === null || min === null)
    return warning(id, SPUR_VERSION_UNREAD_FIX);
  const order = parts.map((part, index) => part - (min[index] ?? 0)).find((diff) => diff !== 0);
  return check(
    id,
    (order ?? 0) >= 0,
    `Spur ${version} is running, older than ${SPUR_MIN_VERSION}, the oldest Spur the Board supports; upgrade Spur to ${SPUR_MIN_VERSION} or newer, restart the Spur daemon, then rerun board doctor.`,
  );
}

// Only the validated version leaves this call: /info also names local paths.
function readSpurVersion(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  baseUrl: string,
): Promise<string | null> {
  return deadlineCall(
    ctx,
    deadlineMs,
    'doctor.spur.version',
    'Spur version read failed',
    async (signal) => {
      const response = await fetcher(new URL('info', apiBaseUrl(baseUrl)), {
        method: 'GET',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = spurInfoWire.safeParse(await response.json());
      return parsed.success ? parsed.data.version : null;
    },
  );
}

async function request(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  id: string,
  url: string | URL,
  init: RequestInit = {},
): Promise<Response | null> {
  try {
    return await ctx.logCall(`doctor.${id}`, () =>
      fetcher(url, { ...init, signal: AbortSignal.timeout(deadlineMs) }),
    );
  } catch {
    return null;
  }
}

async function spurUiCheck(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
): Promise<Check> {
  const id = 'web.spurUiOrigin';
  const origin = ctx.config.web.spurUiOrigin;
  if (origin === undefined)
    return warning(
      id,
      'Set web.spurUiOrigin to the Spur UI origin for session links; without it, the intended fallback is plain session IDs.',
    );
  const controller = new AbortController();
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(new Error('TimeoutError'));
      },
      {
        once: true,
      },
    );
  });
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.min(2_000, deadlineMs),
  );
  try {
    await ctx.logCall('doctor.web.spurUiOrigin', async () => {
      try {
        const response = await Promise.race([
          fetcher(new URL('/', origin), {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          }),
          timeout,
        ]);
        // A response proves reachability; releasing its body must not extend the deadline.
        void response.body?.cancel().catch(() => undefined);
      } catch (err) {
        const code = z
          .object({
            cause: z.object({
              code: z.enum([
                'DEPTH_ZERO_SELF_SIGNED_CERT',
                'SELF_SIGNED_CERT_IN_CHAIN',
                'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
                'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
                'CERT_HAS_EXPIRED',
                'ECONNREFUSED',
                'ENOTFOUND',
                'EAI_AGAIN',
                'ENETUNREACH',
                'EHOSTUNREACH',
                'ETIMEDOUT',
                'UND_ERR_CONNECT_TIMEOUT',
                'ERR_TLS_CERT_ALTNAME_INVALID',
              ]),
            }),
          })
          .safeParse(err);
        const name = timedOut
          ? 'TimeoutError'
          : (err instanceof Error || err instanceof DOMException) &&
              ['Error', 'TypeError', 'AbortError', 'TimeoutError'].includes(err.name)
            ? err.name
            : 'Error';
        // Sanitize before logCall sees the error, including its cause and stack.
        throw new Error(timedOut ? name : code.success ? code.data.cause.code : name);
      }
    });
    return { id, status: 'pass', blocking: false, fix: null };
  } catch (err) {
    const name = err instanceof Error ? err.message : 'Error';
    const fix =
      name === 'CERT_HAS_EXPIRED'
        ? 'Renew the Spur UI certificate.'
        : [
              'DEPTH_ZERO_SELF_SIGNED_CERT',
              'SELF_SIGNED_CERT_IN_CHAIN',
              'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
              'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
            ].includes(name)
          ? 'Set NODE_EXTRA_CA_CERTS to your CA root in the service environment, trust the CA system-wide, or use HTTP without voice.'
          : name === 'ERR_TLS_CERT_ALTNAME_INVALID'
            ? 'Correct the Spur UI certificate hostname or web.spurUiOrigin.'
            : 'Start the Spur UI or correct web.spurUiOrigin in config.yaml.';
    return warning(
      id,
      `Spur UI unreachable (${name}). ${fix} Restart the daemon after changes; rerun board doctor.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

const slackOkWire = z.object({ ok: z.literal(true) });
const slackMemberWire = z.object({
  ok: z.literal(true),
  channel: z.object({ is_member: z.literal(true) }),
});
const slackManifestWire = z.object({
  ok: z.literal(true),
  manifest: z.object({ features: z.object({ slash_commands: z.array(z.unknown()) }) }),
});
const slashCommandWire = z.object({ command: z.string() });

// The parsed body of an ok Slack response, or null when it is unreadable or does not match.
async function slackBody<T extends z.ZodType>(
  response: Response | null,
  wire: T,
): Promise<z.output<T> | null> {
  if (response === null || !response.ok) return null;
  try {
    const parsed = wire.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Bounded daemon-side checks; no response body or exception text leaves this module. */
export async function runDaemonDoctor(
  ctx: ModuleContext<Store>,
  productVersion: string,
  fetcher: typeof fetch = fetch,
  {
    deadlineMs = DEADLINE_MS,
    webListening,
  }: { deadlineMs?: number; webListening?: (() => boolean) | undefined } = {},
): Promise<DoctorReport> {
  const { config, secrets } = ctx;
  const checks: Check[] = [];
  const spurUi = spurUiCheck(ctx, fetcher, deadlineMs);
  // Started first and awaited last, so a slow /info overlaps every other probe.
  const spurVersion = readSpurVersion(ctx, fetcher, deadlineMs, config.adapters.spur.baseUrl);
  const providers = providerChecks(ctx, fetcher, deadlineMs, productVersion);
  if (config.web.port !== undefined)
    checks.push(
      webListening?.() === true
        ? check('web.listening', true, '')
        : warning('web.listening', 'Free the configured web port and restart the daemon.'),
    );
  const jiraTrackers = config.projects.flatMap((project) =>
    project.tracker.type === 'jira' ? [project.tracker] : [],
  );
  // Started first so the link samples and rule reads run alongside the credential probes.
  const linkSamples = sampleLinks(ctx, fetcher, deadlineMs, secrets['GITHUB_TOKEN']);
  const ruled = ruledRepos(config).length > 0;
  const ruleToken = secrets['GITHUB_TOKEN'];
  const reviewRules =
    ruled && ruleToken !== undefined ? readReviewRules(ctx, fetcher, deadlineMs, ruleToken) : null;
  const mirrored = mirroredProjects(config).length > 0;
  const mirrors =
    mirrored && ruleToken !== undefined ? readMirrors(ctx, fetcher, deadlineMs, ruleToken) : null;
  const required = requiredSecretKeys(config);
  const missing = required.filter((name) => !secrets[name]);
  checks.push(
    check(
      'secrets',
      missing.length === 0,
      `Add ${missing.join(', ')} to the private secrets.env file.`,
    ),
  );

  const jiraEmail = secrets['JIRA_EMAIL'];
  const jiraToken = secrets['JIRA_API_TOKEN'];
  let jiraOk = jiraTrackers.length === 0;
  if (jiraTrackers.length > 0 && jiraEmail && jiraToken) {
    const credentials = Buffer.from(`${jiraEmail}:${jiraToken}`).toString('base64');
    const results = await Promise.all(
      jiraTrackers.map(async (tracker) => {
        const url = new URL('/rest/api/3/myself', tracker.baseUrl);
        const response = await request(ctx, fetcher, deadlineMs, 'jira', url, {
          headers: { Authorization: `Basic ${credentials}`, Accept: 'application/json' },
        });
        return response?.ok === true;
      }),
    );
    jiraOk = results.every(Boolean);
  }
  checks.push(
    check('jira.credentials', jiraOk, 'Check the Jira account, API token, and project access.'),
  );

  const githubToken = secrets['GITHUB_TOKEN'];
  // Each repo once; its default branch is probed when any project watches it.
  const githubRepos = new Map<string, boolean>();
  for (const project of config.projects)
    for (const { repo, watchDefaultBranch } of repoSettings(project))
      githubRepos.set(repo, (githubRepos.get(repo) ?? false) || watchDefaultBranch);
  const githubFindings =
    githubToken === undefined
      ? [githubFail(GITHUB_FIX)]
      : await Promise.all(
          [...githubRepos].map(([repo, branch]) =>
            githubRepoFinding(ctx, fetcher, deadlineMs, githubToken, repo, branch),
          ),
        );
  checks.push(githubCheck(githubFindings));
  checks.push(linkRulesCheck(await linkSamples));
  if (ruled) checks.push(reviewRuleCheck(reviewRules === null ? null : await reviewRules));
  if (mirrored) checks.push(mirrorCheck(mirrors === null ? null : await mirrors));

  // Same request the doorbell port makes, to a session that never exists, so no agent gets it.
  const probe = spurSendRequest(
    config.adapters.spur.baseUrl,
    SPUR_PROBE_SESSION,
    'spur-board doctor probe',
  );
  // Each probe reads its own answer as it arrives, so no body read waits on another probe.
  const [spurOk, spurSend] = await Promise.all([
    request(
      ctx,
      fetcher,
      deadlineMs,
      'spur',
      new URL('sessions', apiBaseUrl(config.adapters.spur.baseUrl)),
    ).then((response) => response?.ok === true),
    request(ctx, fetcher, deadlineMs, 'spur.send', probe.url, probe.init).then(async (response) => {
      if (response === null) return { reachable: false, ok: false };
      if (response.status !== 404) {
        await response.body?.cancel().catch(() => undefined);
        return { reachable: true, ok: false };
      }
      const error = await spurErrorText(response);
      return { reachable: true, ok: error?.startsWith('Session not found') ?? false };
    }),
  ]);
  checks.push(check('spur.api', spurOk, 'Start or correct the configured Spur API.'));
  checks.push(
    check('spur.send', spurSend.ok, spurSend.reachable ? SPUR_SEND_FIX : SPUR_SEND_UNREACHABLE_FIX),
  );
  // Awaited last, so a slow /info delays no other check; it keeps its place after spur.send,
  // and the provider.* checks follow it.
  const spurVersionAt = checks.length;

  if (!slackConfigured(config)) {
    checks.push(
      config.operator?.slack === undefined
        ? { id: 'slack.configured', status: 'pass', blocking: false, fix: SLACK_OFF_FIX }
        : warning('slack.configured', SLACK_PARTLY_FIX),
    );
  } else {
    const botToken = secrets['SLACK_BOT_TOKEN'];
    const slackHeaders = botToken ? { Authorization: `Bearer ${botToken}` } : {};
    const slackApi = secrets['SLACK_API_URL'] || 'https://slack.com/api/';
    const slackBase = apiBaseUrl(slackApi);
    const auth = botToken
      ? await request(ctx, fetcher, deadlineMs, 'slack.auth', new URL('auth.test', slackBase), {
          method: 'POST',
          headers: slackHeaders,
        })
      : null;
    const authorized = (await slackBody(auth, slackOkWire)) !== null;
    const granted = new Set(
      auth?.headers
        .get('x-oauth-scopes')
        ?.split(',')
        .map((scope) => scope.trim())
        .filter(Boolean) ?? [],
    );
    const missingScopes = SLACK_BOT_SCOPES.filter((scope) => !granted.has(scope));
    checks.push(
      check(
        'slack.auth',
        authorized && missingScopes.length === 0,
        authorized
          ? `Add ${missingScopes.join(', ')} to the Slack app and reinstall it.`
          : 'Check the Slack bot token.',
      ),
    );
    const members: [string, string | undefined][] = [
      ['slack.orchestrators_member', config.slack.channels.orchestrators],
      ['slack.feed_member', config.slack.channels.feed],
    ];
    // The reviews channel is optional: checked only when it is configured.
    if (config.slack.channels.reviews !== undefined) {
      members.push(['slack.reviews_member', config.slack.channels.reviews]);
    }
    // Probed at once, each under its own deadline, so a third channel adds no wait; the checks
    // keep the order of `members`.
    const memberChecks = await Promise.all(
      members.map(async ([id, channel]) => {
        const response =
          botToken && channel
            ? await request(
                ctx,
                fetcher,
                deadlineMs,
                id,
                new URL(`conversations.info?channel=${encodeURIComponent(channel)}`, slackBase),
                { headers: slackHeaders },
              )
            : null;
        return check(
          id,
          (await slackBody(response, slackMemberWire)) !== null,
          'Invite the bot to the configured channel ID.',
        );
      }),
    );
    checks.push(...memberChecks);

    const configToken = secrets['SLACK_APP_CONFIG_TOKEN'];
    if (!configToken || !config.slack.appId) {
      checks.push(
        warning(
          'slack.command',
          'Verify the installed Slack slash command against slack.command manually, or provide SLACK_APP_CONFIG_TOKEN and slack.appId.',
        ),
      );
    } else {
      const response = await request(
        ctx,
        fetcher,
        deadlineMs,
        'slack.command',
        new URL('apps.manifest.export', slackBase),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${configToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ app_id: config.slack.appId }),
        },
      );
      // An unreadable manifest is an unknown state, not proof of a mismatch.
      const manifest = await slackBody(response, slackManifestWire);
      const commands =
        manifest?.manifest.features.slash_commands.flatMap((entry) => {
          const parsed = slashCommandWire.safeParse(entry);
          return parsed.success ? [parsed.data.command] : [];
        }) ?? null;
      checks.push(
        commands === null
          ? warning(
              'slack.command',
              'Refresh the Slack app configuration token and verify the installed slash command manually.',
            )
          : check(
              'slack.command',
              commands.includes(config.slack.command),
              'Change the installed Slack slash command to match slack.command in config.yaml.',
            ),
      );
    }
  }
  const operatorProject = config.projects.some((project) =>
    project.spurProjects.some((spurProject) => spurProject.role === 'operator'),
  );
  const token = operatorProject
    ? undefined
    : await ctx.store.db
        .selectFrom('operator_token')
        .select('id')
        .where('status', '=', 'approved')
        .executeTakeFirst();
  checks.push(
    operatorProject
      ? { id: 'operator.path', status: 'pass', blocking: false, fix: operatorBindingsText(config) }
      : check(
          'operator.path',
          token !== undefined,
          'Configure a Spur project with the operator role or approve a named operator token.',
        ),
  );
  checks.push(await operatorTokensCheck(ctx, config));
  checks.push(curatorSessionsCheck(await curatorSessions(ctx.store.db, config)));
  checks.push(orchestratorSessionsCheck(await orchestratorSessions(ctx.store.db, config)));
  checks.push(await spurUi);
  checks.splice(spurVersionAt, 0, spurVersionCheck(await spurVersion), ...(await providers));
  return { version: productVersion, checks };
}
