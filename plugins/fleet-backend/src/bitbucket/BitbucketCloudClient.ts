import type { LoggerService } from '@backstage/backend-plugin-api';
import type { BitbucketCloudIntegrationConfig } from '@backstage/integration';
import { BitbucketApiError, BitbucketRateLimitError } from './errors';
import type {
  BitbucketBranch,
  BitbucketClient,
  BranchHistory,
  BitbucketCommit,
  BitbucketDeployment,
  BitbucketDiffstatFile,
  BitbucketRepositoryPermission,
  BitbucketPipelineRun,
  BitbucketPullRequest,
  BitbucketRepository,
  ListCommitsOptions,
  ListPullRequestsOptions,
} from './types';

const DEFAULT_API_BASE_URL = 'https://api.bitbucket.org/2.0';

/** Bitbucket's maximum. Fewer pages means fewer requests. */
/**
 * One page is the whole divergence measurement.
 *
 * The commits endpoint returns no total, so an exact count means paging to the
 * end. A branch 100 commits adrift and one 400 adrift are the same finding, so
 * the count stops at one page and says it was capped.
 */
const DIVERGENCE_PAGE_SIZE = 100;

const PAGE_SIZE = 100;

/**
 * Partial-response projection. Bitbucket returns a great deal more than this
 * per repository; asking only for what we map keeps payloads small.
 */
const REPOSITORY_FIELDS = [
  'next',
  'values.slug',
  'values.name',
  'values.description',
  'values.links.html.href',
  'values.project.key',
  // Free: the same request, one more field. Bitbucket's project object carries
  // a human name beside the key, and three of this workspace's six differ
  // meaningfully -- AM is Amplifye, DDS is DAI Delivery Systems, RES is
  // Research. The other three repeat their key.
  'values.project.name',
  'values.mainbranch.name',
  'values.is_private',
  'values.language',
  'values.size',
  'values.created_on',
  'values.updated_on',
].join(',');

const COMMIT_FIELDS = [
  'next',
  'values.hash',
  'values.date',
  'values.message',
  'values.author.raw',
  'values.author.user.account_id',
  'values.parents.hash',
].join(',');

/** Pages fetched per repository unless a caller says otherwise. */
/**
 * Pages of commits fetched per repository per pass, at 100 each.
 *
 * A runaway guard, not a budget: the busiest repository in this estate needs 6
 * pages for its entire history, so 50 leaves an order of magnitude of headroom
 * while still bounding a pathological repository.
 */
const DEFAULT_MAX_COMMIT_PAGES = 50;

const BRANCH_FIELDS = [
  'next',
  'values.name',
  'values.target.date',
  'values.target.hash',
].join(',');

const PIPELINE_FIELDS = [
  'next',
  'values.uuid',
  'values.build_number',
  'values.state.name',
  'values.state.result.name',
  'values.target.ref_name',
  'values.created_on',
  'values.duration_in_seconds',
].join(',');

/** Enough runs to judge a success rate without paging a busy repository. */
const DEFAULT_PIPELINE_LIMIT = 20;

const PERMISSION_FIELDS = [
  'next',
  'values.permission',
  'values.user.display_name',
  'values.user.account_id',
  'values.user.uuid',
  'values.user.nickname',
].join(',');

const DEPLOYMENT_FIELDS = [
  'values.uuid',
  'values.number',
  'values.environment.name',
  'values.environment.environment_type.name',
  'values.state.name',
  'values.release.name',
  'values.release.commit.hash',
  'values.created_on',
  'values.last_update_time',
].join(',');

/**
 * Deployments kept per repository. Enough to cover every environment several
 * times over, without paging a repository that deploys constantly.
 */
const DEFAULT_DEPLOYMENT_LIMIT = 50;

const PULL_REQUEST_FIELDS = [
  'next',
  'values.id',
  'values.title',
  'values.state',
  'values.created_on',
  'values.updated_on',
  // The real end of the pull request's life. `updated_on` moves on any later
  // edit and cannot be used to measure how long a merge took.
  'values.closed_on',
  'values.comment_count',
  'values.author.display_name',
  'values.author.account_id',
  'values.participants.approved',
  'values.participants.participated_on',
  'values.participants.role',
  // Identity, so a review can be attributed to a person. Free: the same
  // request, and the list endpoint returns participants only when asked.
  'values.participants.user.account_id',
  'values.participants.user.display_name',
  'values.closed_by.account_id',
  'values.closed_by.display_name',
  'values.source.branch.name',
  'values.destination.branch.name',
  // Which commit the merge produced on the destination branch. Costs nothing
  // extra: same request, one more field.
  'values.merge_commit.hash',
].join(',');

/**
 * The pull requests endpoint rejects pagelen above 50 with 'Invalid pagelen',
 * unlike repositories, commits and branches which accept 100. Verified against
 * the live API.
 */
const PR_PAGE_SIZE = 50;

/**
 * Diffstat accepts a far larger page than the pull request list does -- 500,
 * verified against the live API -- and that is what keeps this to one request
 * per pull request. The biggest diff on this estate is 158 files.
 */
const DIFFSTAT_PAGE_SIZE = 500;

/**
 * Everything the size metric stores, and nothing else.
 *
 * `old.path` is here for deletions, where `new` is null. **The selector is
 * honoured on this endpoint** -- checked specifically, because a first probe
 * appeared to show it returning nothing and that turned out to be a pull
 * request with a genuinely empty diff rather than a selector failure.
 */
const DIFFSTAT_FIELDS = [
  'next',
  'values.lines_added',
  'values.lines_removed',
  'values.status',
  'values.new.path',
  'values.old.path',
].join(',');

/**
 * Every state, not just merged and open: a pull request seen open and declined
 * later would otherwise never be re-read, and stayed "open" -- counted as
 * created and reviewed -- for ever. Measured 2026-11-28 on the live portal.
 */
const DEFAULT_PR_STATES = ['MERGED', 'OPEN', 'DECLINED', 'SUPERSEDED'];
const DEFAULT_MAX_PR_PAGES = 10;

export type BitbucketCredentials =
  | { username: string; appPassword: string }
  | { token: string };

export interface BitbucketCloudClientOptions {
  credentials: BitbucketCredentials;
  apiBaseUrl?: string;
  logger?: LoggerService;
  /** Injected by tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** How 429 and 5xx responses are retried. */
  retry?: RetryOptions;
  /** Injected by tests so retries do not really wait. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryOptions {
  /**
   * Further attempts after the first, for a 429. Defaults to 3. A 5xx gets at
   * most one: it is usually a blip, and when it is an outage, retrying every
   * repository three times would hold a pass past its timeout for nothing.
   */
  maxRetries?: number;
  /** Wait before the first retry; doubles each time. Defaults to 2 seconds. */
  baseDelayMs?: number;
  /**
   * The longest single wait. A `Retry-After` beyond it is not waited out: a
   * quota that resets in an hour is the scheduler's backoff to handle, not a
   * reason to hold a pass open. Defaults to 60 seconds.
   */
  maxDelayMs?: number;
}

const DEFAULT_RETRY: Required<RetryOptions> = {
  maxRetries: 3,
  baseDelayMs: 2_000,
  maxDelayMs: 60_000,
};

/**
 * 429 and 5xx, except 555. Bitbucket answers 555 when it gave up generating a
 * diff; asking again gets the same timeout and spends a request each time, and
 * the diffstat reader already treats it as a permanent answer.
 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status !== 555);
}

/**
 * How long to wait before the next attempt, or undefined to stop now.
 *
 * `Retry-After` is honoured when Bitbucket sends one, in either of its forms
 * (seconds, or an HTTP date). CLAUDE.md records that Bitbucket sends no
 * X-RateLimit-* headers; whether it sends Retry-After on a 429 has not been
 * observed, so the exponential fallback is what normally applies.
 */
function retryDelayMs(
  response: Response,
  attempt: number,
  retry: Required<RetryOptions>,
  now: number = Date.now(),
): number | undefined {
  const header = response.headers?.get?.('retry-after') ?? null;
  if (header !== null) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds)
      ? seconds * 1000
      : new Date(header).getTime() - now;
    if (Number.isFinite(ms)) {
      return ms > retry.maxDelayMs ? undefined : Math.max(0, ms);
    }
  }
  return Math.min(retry.baseDelayMs * 2 ** attempt, retry.maxDelayMs);
}

/** Shape of a Bitbucket paginated response, narrowed to what we read. */
interface PagedResponse {
  values?: unknown[];
  next?: string;
}

function authorizationHeader(credentials: BitbucketCredentials): string {
  if ('token' in credentials) {
    return `Bearer ${credentials.token}`;
  }
  const basic = Buffer.from(
    `${credentials.username}:${credentials.appPassword}`,
  ).toString('base64');
  return `Basic ${basic}`;
}

/** Bitbucket uses empty strings where it means "not set". */
function optional(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toRepository(workspace: string, raw: any): BitbucketRepository {
  return {
    workspace,
    slug: raw.slug,
    name: optional(raw.name) ?? raw.slug,
    description: optional(raw.description),
    url:
      optional(raw.links?.html?.href) ??
      `https://bitbucket.org/${workspace}/${raw.slug}`,
    projectKey: optional(raw.project?.key),
    projectName: optional(raw.project?.name),
    defaultBranch: optional(raw.mainbranch?.name),
    isPrivate: Boolean(raw.is_private),
    language: optional(raw.language),
    sizeBytes: typeof raw.size === 'number' ? raw.size : undefined,
    createdAt: raw.created_on,
    updatedAt: raw.updated_on,
  };
}

/** Splits a git author string such as 'Jo Bloggs <jo@example.com>'. */
export function parseCommitAuthor(raw: string | undefined): {
  name?: string;
  email?: string;
} {
  if (!raw) return {};
  const match = /^(.*?)\s*<([^>]*)>\s*$/.exec(raw);
  if (!match) return { name: raw.trim() || undefined };
  return {
    name: match[1].trim() || undefined,
    email: match[2].trim().toLowerCase() || undefined,
  };
}

function toCommit(raw: any): BitbucketCommit {
  const { name, email } = parseCommitAuthor(raw.author?.raw);
  return {
    hash: raw.hash,
    committedAt: raw.date,
    message: optional(raw.message),
    authorRaw: optional(raw.author?.raw),
    authorName: name,
    authorEmail: email,
    authorAccountId: optional(raw.author?.user?.account_id),
    parentCount: Array.isArray(raw.parents) ? raw.parents.length : 1,
    parents: Array.isArray(raw.parents)
      ? raw.parents
          .map((parent: any) => parent?.hash)
          .filter((hash: unknown): hash is string => typeof hash === 'string')
      : undefined,
  };
}

/**
 * Bitbucket Cloud implementation of {@link BitbucketClient}.
 *
 * Deliberately thin: it fetches, paginates, and maps onto domain types. Retry,
 * backoff and scheduling belong to the ingestion layer above it.
 */
export class BitbucketCloudClient implements BitbucketClient {
  private readonly authorization: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: LoggerService;
  private readonly retry: Required<RetryOptions>;
  private readonly sleep: (ms: number) => Promise<void>;
  private requests = 0;

  constructor(options: BitbucketCloudClientOptions) {
    this.authorization = authorizationHeader(options.credentials);
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(
      /\/+$/,
      '',
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    this.sleep =
      options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /**
   * Builds a client from the `integrations.bitbucketCloud` entry that
   * Backstage has already parsed, so credentials live in exactly one place.
   */
  static fromIntegration(
    integration: BitbucketCloudIntegrationConfig,
    options: Omit<
      BitbucketCloudClientOptions,
      'credentials' | 'apiBaseUrl'
    > = {},
  ): BitbucketCloudClient {
    const { username, appPassword, token } = integration;

    let credentials: BitbucketCredentials;
    if (token) {
      credentials = { token };
    } else if (username && appPassword) {
      credentials = { username, appPassword };
    } else {
      throw new Error(
        `Bitbucket Cloud integration for '${integration.host}' has no usable credentials: ` +
          `set either 'token', or both 'username' and 'appPassword'`,
      );
    }

    return new BitbucketCloudClient({
      ...options,
      credentials,
      apiBaseUrl: integration.apiBaseUrl,
    });
  }

  get requestCount(): number {
    return this.requests;
  }

  async listRepositories(workspace: string): Promise<BitbucketRepository[]> {
    if (!workspace) {
      throw new Error('a workspace slug is required');
    }

    const repositories: BitbucketRepository[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}` +
      `?pagelen=${PAGE_SIZE}&sort=-updated_on&fields=${REPOSITORY_FIELDS}`;

    while (url) {
      const page: PagedResponse = await this.request(url);
      for (const raw of page.values ?? []) {
        repositories.push(toRepository(workspace, raw));
      }
      url = page.next;
    }

    this.logger?.debug(
      `Listed ${repositories.length} repositories in '${workspace}' using ${this.requests} requests`,
    );
    return repositories;
  }

  async listCommits(
    workspace: string,
    slug: string,
    options: ListCommitsOptions = {},
  ): Promise<BitbucketCommit[]> {
    return (await this.walkCommits(workspace, slug, options)).commits;
  }

  async listBranchHistory(
    workspace: string,
    slug: string,
    options: { branch?: string; maxPages?: number } = {},
  ): Promise<BranchHistory> {
    return this.walkCommits(workspace, slug, options);
  }

  /**
   * Pages through a branch newest first. `complete` is false when the walk
   * was cut short: the page limit reached with a `next` link still pending,
   * or a 404 after the first page. A cutoff reached, a last page, or a 404 on
   * the first page all mean the read saw what it asked for.
   */
  private async walkCommits(
    workspace: string,
    slug: string,
    options: ListCommitsOptions,
  ): Promise<BranchHistory> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const maxPages = options.maxPages ?? DEFAULT_MAX_COMMIT_PAGES;
    const cutoff = options.since?.getTime();
    const path = options.branch
      ? `/commits/${encodeURIComponent(options.branch)}`
      : '/commits';

    const commits: BitbucketCommit[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(
        slug,
      )}${path}?pagelen=${PAGE_SIZE}&fields=${COMMIT_FIELDS}`;

    for (let page = 0; url && page < maxPages; page++) {
      let response: PagedResponse;
      try {
        response = await this.request(url);
      } catch (error) {
        // An empty repository, or a branch that does not exist, is a 404 here.
        // That is an absence of commits, not a failure worth propagating --
        // but only on the first page. A 404 after it means the branch moved
        // mid-read, so the history is cut short, not complete: reconciling
        // against it would delete every commit the read never reached.
        if (error instanceof BitbucketApiError && error.status === 404) {
          return { commits, complete: page === 0 };
        }
        throw error;
      }

      let reachedCutoff = false;
      for (const raw of response.values ?? []) {
        const commit = toCommit(raw);
        if (
          cutoff !== undefined &&
          new Date(commit.committedAt).getTime() <= cutoff
        ) {
          reachedCutoff = true;
          break;
        }
        commits.push(commit);
      }

      if (reachedCutoff) return { commits, complete: true };
      url = response.next;
    }

    return { commits, complete: url === undefined };
  }

  async listBranches(
    workspace: string,
    slug: string,
  ): Promise<BitbucketBranch[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const branches: BitbucketBranch[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(
        slug,
      )}/refs/branches?pagelen=${PAGE_SIZE}&fields=${BRANCH_FIELDS}`;

    while (url) {
      let page: PagedResponse;
      try {
        page = await this.request(url);
      } catch (error) {
        // A repository with no commits has no branches, and Bitbucket says so
        // with a 404 rather than an empty page.
        if (error instanceof BitbucketApiError && error.status === 404) {
          return branches;
        }
        throw error;
      }

      for (const raw of (page.values ?? []) as any[]) {
        branches.push({
          name: raw.name,
          lastCommitAt: optional(raw.target?.date),
          lastCommitHash: optional(raw.target?.hash),
        });
      }
      url = page.next;
    }
    return branches;
  }

  async countCommitsAhead(
    workspace: string,
    slug: string,
    branch: string,
    exclude: string,
  ): Promise<{ commits: number; capped: boolean }> {
    if (!workspace || !slug || !branch || !exclude) {
      throw new Error(
        'a workspace, repository, branch and exclude branch are required',
      );
    }

    // A branch compared against itself is zero by definition, and asking
    // Bitbucket would spend a request to be told so.
    if (branch === exclude) return { commits: 0, capped: false };

    const url =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/commits/${encodeURIComponent(branch)}` +
      `?exclude=${encodeURIComponent(
        exclude,
      )}&pagelen=${DIVERGENCE_PAGE_SIZE}` +
      // Only the shape of the page is needed, never the commits themselves.
      `&fields=next,values.hash`;

    const page = (await this.request(url)) as {
      values?: unknown[];
      next?: string;
    };

    const commits = (page.values ?? []).length;
    return { commits, capped: Boolean(page.next) };
  }

  async listPullRequestDiffstat(
    workspace: string,
    slug: string,
    pullRequestId: number,
  ): Promise<BitbucketDiffstatFile[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const files: BitbucketDiffstatFile[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/pullrequests/${pullRequestId}/diffstat` +
      `?pagelen=${DIFFSTAT_PAGE_SIZE}&fields=${DIFFSTAT_FIELDS}`;

    // The loop exists for correctness, not because this estate needs it: 48
    // pull requests were probed and none paginated, the largest being 158
    // files against a page of 500. A repository that one day merges a
    // 600-file pull request should still be measured rather than truncated.
    while (url) {
      let page: PagedResponse;
      try {
        page = await this.request(url);
      } catch (error) {
        // A pull request whose diff Bitbucket will not produce is an ordinary
        // answer, not a sweep failure: 404 for one it has garbage-collected,
        // 555 for a diff it times out generating. Returning what was read so
        // far would understate the size, so the caller gets nothing and the
        // row stays null -- unfetched, which is honest.
        if (
          error instanceof BitbucketApiError &&
          (error.status === 404 || error.status === 555)
        ) {
          this.logger?.warn(
            `Bitbucket will not produce a diffstat for ${workspace}/${slug}` +
              `#${pullRequestId} (${error.status}); its size stays unmeasured`,
          );
          return [];
        }
        throw error;
      }

      for (const raw of (page.values ?? []) as any[]) {
        files.push({
          // `new` is null on a deletion, so the old path is the only name the
          // file has. Either is enough to tell generated from hand-written.
          path: optional(raw.new?.path) ?? optional(raw.old?.path),
          linesAdded: Number(raw.lines_added ?? 0),
          linesRemoved: Number(raw.lines_removed ?? 0),
          status: optional(raw.status),
        });
      }
      url = page.next;
    }

    return files;
  }

  async listRepositoryPermissions(
    workspace: string,
    slug: string,
  ): Promise<BitbucketRepositoryPermission[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const permissions: BitbucketRepositoryPermission[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/permissions-config/users` +
      `?pagelen=${PAGE_SIZE}&fields=${PERMISSION_FIELDS}`;

    while (url) {
      let page: PagedResponse;
      try {
        page = await this.request(url);
      } catch (error) {
        // 403 means the credential cannot read permissions at all; 404 means
        // the repository has none configured. Neither should fail a sweep --
        // ownership degrades to the commit-history fallback.
        if (
          error instanceof BitbucketApiError &&
          (error.status === 403 || error.status === 404)
        ) {
          return permissions;
        }
        throw error;
      }

      for (const raw of (page.values ?? []) as any[]) {
        permissions.push({
          permission: raw.permission,
          displayName: optional(raw.user?.display_name),
          accountId: optional(raw.user?.account_id),
          uuid: optional(raw.user?.uuid),
          nickname: optional(raw.user?.nickname),
        });
      }
      url = page.next;
    }

    return permissions;
  }

  async listDeployments(
    workspace: string,
    slug: string,
    options: { limit?: number } = {},
  ): Promise<BitbucketDeployment[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const limit = Math.max(1, options.limit ?? DEFAULT_DEPLOYMENT_LIMIT);
    const url =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/deployments/?pagelen=${Math.min(
        limit,
        PAGE_SIZE,
      )}` +
      `&fields=${DEPLOYMENT_FIELDS}`;

    let page: PagedResponse;
    try {
      page = await this.request(url);
    } catch (error) {
      // Deployments were never enabled on this repository.
      if (error instanceof BitbucketApiError && error.status === 404) {
        return [];
      }
      throw error;
    }

    const deployments = ((page.values ?? []) as any[]).map(raw => ({
      uuid: raw.uuid,
      number: typeof raw.number === 'number' ? raw.number : undefined,
      environmentName: optional(raw.environment?.name) ?? 'unknown',
      environmentType: optional(raw.environment?.environment_type?.name),
      state: optional(raw.state?.name) ?? 'UNKNOWN',
      releaseName: optional(raw.release?.name),
      commitHash: optional(raw.release?.commit?.hash),
      createdAt: raw.created_on,
      lastUpdatedAt: optional(raw.last_update_time),
    }));

    // Bitbucket does not guarantee an order here, and "what is live" depends
    // entirely on which record is newest.
    deployments.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    return deployments.slice(0, limit);
  }

  async listPipelineRuns(
    workspace: string,
    slug: string,
    options: { limit?: number } = {},
  ): Promise<BitbucketPipelineRun[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const limit = Math.max(1, options.limit ?? DEFAULT_PIPELINE_LIMIT);
    const url =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/pipelines/?pagelen=${Math.min(
        limit,
        PAGE_SIZE,
      )}` +
      `&sort=-created_on&fields=${PIPELINE_FIELDS}`;

    let page: PagedResponse;
    try {
      page = await this.request(url);
    } catch (error) {
      // Pipelines have never been enabled on this repository.
      if (error instanceof BitbucketApiError && error.status === 404) {
        return [];
      }
      throw error;
    }

    return ((page.values ?? []) as any[]).slice(0, limit).map(raw => ({
      uuid: raw.uuid,
      buildNumber:
        typeof raw.build_number === 'number' ? raw.build_number : undefined,
      state: optional(raw.state?.name) ?? 'UNKNOWN',
      result: optional(raw.state?.result?.name),
      refName: optional(raw.target?.ref_name),
      createdAt: raw.created_on,
      durationSeconds:
        typeof raw.duration_in_seconds === 'number'
          ? raw.duration_in_seconds
          : undefined,
    }));
  }

  async listPullRequests(
    workspace: string,
    slug: string,
    options: ListPullRequestsOptions = {},
  ): Promise<BitbucketPullRequest[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const ids = options.ids;
    if (ids && ids.length === 0) return [];

    const maxPages = options.maxPages ?? DEFAULT_MAX_PR_PAGES;
    // An id lookup re-checks pull requests the incremental read has moved
    // past, so it must not stop at the cutoff -- and Bitbucket ignores state
    // parameters once `q` is present, so none are sent.
    const cutoff = ids ? undefined : options.since?.getTime();
    const filter = ids
      ? `q=${encodeURIComponent(ids.map(id => `id=${id}`).join(' OR '))}`
      : (options.states ?? DEFAULT_PR_STATES)
          .map(s => `state=${encodeURIComponent(s)}`)
          .join('&');

    const pullRequests: BitbucketPullRequest[] = [];
    let url: string | undefined =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/pullrequests?${filter}` +
      `&pagelen=${PR_PAGE_SIZE}&sort=-updated_on&fields=${PULL_REQUEST_FIELDS}`;

    for (let page = 0; url && page < maxPages; page++) {
      let response: PagedResponse;
      try {
        response = await this.request(url);
      } catch (error) {
        // A repository that has never had a pull request answers 404.
        if (error instanceof BitbucketApiError && error.status === 404) {
          return pullRequests;
        }
        throw error;
      }

      let reachedCutoff = false;
      for (const raw of (response.values ?? []) as any[]) {
        const updatedAt = raw.updated_on;
        if (cutoff !== undefined && new Date(updatedAt).getTime() <= cutoff) {
          reachedCutoff = true;
          break;
        }

        const participants = Array.isArray(raw.participants)
          ? raw.participants
          : [];

        // The *first* approval, not the last: review time is how long the
        // author waited to be unblocked, and a second reviewer arriving later
        // did not prolong that wait.
        const approvalTimes = participants
          .filter((p: any) => p.approved && p.participated_on)
          .map((p: any) => new Date(p.participated_on).getTime())
          .filter((time: number) => Number.isFinite(time));

        pullRequests.push({
          id: raw.id,
          title: optional(raw.title),
          state: raw.state,
          createdAt: raw.created_on,
          updatedAt,
          closedAt: optional(raw.closed_on),
          firstApprovalAt:
            approvalTimes.length > 0
              ? new Date(Math.min(...approvalTimes)).toISOString()
              : undefined,
          commentCount:
            typeof raw.comment_count === 'number' ? raw.comment_count : 0,
          approvalCount: participants.filter((p: any) => p.approved).length,
          participantCount: participants.length,
          authorAccountId: optional(raw.author?.account_id),
          authorName: optional(raw.author?.display_name),
          sourceBranch: optional(raw.source?.branch?.name),
          destinationBranch: optional(raw.destination?.branch?.name),
          mergeCommitHash: optional(raw.merge_commit?.hash),
          closedByAccountId: optional(raw.closed_by?.account_id),
          closedByName: optional(raw.closed_by?.display_name),
          participants: Array.isArray(raw.participants)
            ? raw.participants.map((entry: any) => ({
                accountId: optional(entry?.user?.account_id),
                displayName: optional(entry?.user?.display_name),
                role: entry?.role ?? 'PARTICIPANT',
                approved: entry?.approved === true,
                participatedAt: optional(entry?.participated_on),
              }))
            : undefined,
        });
      }

      if (reachedCutoff) break;
      url = response.next;
    }

    return pullRequests;
  }

  async getFileContent(
    workspace: string,
    slug: string,
    path: string,
    branch?: string,
  ): Promise<string | undefined> {
    if (!workspace || !slug || !path) {
      throw new Error(
        'a workspace slug, repository slug and file path are required',
      );
    }

    const ref = branch ? `${encodeURIComponent(branch)}/` : '';
    const url =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(slug)}/src/${ref}${path}`;

    try {
      // Deliberately not `request`: that sends `Accept: application/json`,
      // which makes Bitbucket label raw files as JSON and sends the reader
      // down a JSON.parse it cannot survive for a requirements.txt or a
      // pyproject.toml. File contents are always read as text.
      return await this.requestText(url);
    } catch (error) {
      if (error instanceof BitbucketApiError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async listRootFiles(
    workspace: string,
    slug: string,
    branch?: string,
  ): Promise<string[]> {
    if (!workspace || !slug) {
      throw new Error('a workspace slug and repository slug are required');
    }

    const ref = branch ? `${encodeURIComponent(branch)}/` : '';
    const url =
      `${this.apiBaseUrl}/repositories/${encodeURIComponent(workspace)}/` +
      `${encodeURIComponent(
        slug,
      )}/src/${ref}?pagelen=${PAGE_SIZE}&fields=values.path`;

    try {
      const page: PagedResponse = await this.request(url);
      return ((page.values ?? []) as any[]).map(v => v.path).filter(Boolean);
    } catch (error) {
      if (error instanceof BitbucketApiError && error.status === 404) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Fetches a URL as plain text.
   *
   * Separate from {@link request} because that one negotiates JSON, which is
   * wrong for raw file contents regardless of what the file happens to hold.
   */
  private async requestText(url: string): Promise<string> {
    const response = await this.send(url, {
      Authorization: this.authorization,
    });
    return response.text();
  }

  private async request(url: string): Promise<any> {
    const response = await this.send(url, {
      Authorization: this.authorization,
      Accept: 'application/json',
    });
    return response.json();
  }

  /**
   * One logical request, retried on 429 and 5xx.
   *
   * Every attempt counts towards `requestCount`, retries included: Bitbucket
   * sends no rate-limit headers, so this count is the portal's only view of
   * the quota it is spending, and hiding retries from it would understate
   * exactly the cost that matters when the quota is short.
   */
  private async send(
    url: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      this.requests++;
      const response = await this.fetchImpl(url, { headers });
      if (response.ok) return response;

      const limit =
        response.status === 429
          ? this.retry.maxRetries
          : Math.min(1, this.retry.maxRetries);
      const delay =
        isRetryableStatus(response.status) && attempt < limit
          ? retryDelayMs(response, attempt, this.retry)
          : undefined;

      if (delay === undefined) {
        const body = await response.text().catch(() => '');
        if (response.status === 429) {
          throw new BitbucketRateLimitError(url, body);
        }
        throw new BitbucketApiError(response.status, url, body);
      }

      // Drain the body so the connection can be reused while we wait.
      await response.text().catch(() => '');
      this.logger?.info(
        `Bitbucket answered ${response.status} for ${url}; retrying in ` +
          `${Math.round(delay / 1000)}s (retry ${attempt + 1} of ` +
          `${this.retry.maxRetries})`,
      );
      await this.sleep(delay);
    }
  }
}
