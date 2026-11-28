import type { LoggerService } from '@backstage/backend-plugin-api';
import type { BitbucketClient } from '../bitbucket/types';
import type { PullRequestStore } from '../database/PullRequestStore';
import type { RepositoryStore } from '../database/RepositoryStore';
import type { SyncStateStore } from '../database/SyncStateStore';
import { partialFailure } from '../sync/readiness';
import { BitbucketRateLimitError } from '../bitbucket/errors';

export interface PullRequestIngestionServiceOptions {
  client: BitbucketClient;
  repositories: RepositoryStore;
  pullRequests: PullRequestStore;
  syncState: SyncStateStore;
  logger: LoggerService;
  /** How far back a first-time pass reaches. Defaults to 90 days. */
  windowDays?: number;
}

export interface PullRequestIngestionSummary {
  repositories: number;
  /** Written by the incremental read. */
  pullRequestsWritten: number;
  /** Pull requests stored open that the incremental read did not return, re-read by id. */
  rechecked: number;
  /** Written by the one-time read of declined and superseded pull requests. */
  declinedBackfilled: number;
  failures: number;
  requests: number;
}

const DEFAULT_WINDOW_DAYS = 90;

/**
 * Ingests pull requests for every live repository.
 *
 * Incremental on `updated_on`: each repository resumes from the newest update
 * already stored. Open pull requests are therefore re-read whenever they change,
 * which is what keeps their approval counts current without a full re-scan.
 *
 * Every state is read, declined and superseded included. Until 2026-11-29 only
 * merged and open ones were, so a pull request seen open and declined later
 * was never re-read and stayed "open" for ever -- counted as created by its
 * author and reviewed by its participants (measured: one on the live portal,
 * four locally). Two things close that for good:
 *
 * - anything still stored open that the incremental read did not return is
 *   re-read by id, which catches a decline older than the watermark;
 * - declined and superseded pull requests are read in full **once** per
 *   workspace (`declinedBackfillKey`), so the declines that happened before
 *   this change are counted too.
 */
export class PullRequestIngestionService {
  private readonly client: BitbucketClient;
  private readonly repositories: RepositoryStore;
  private readonly pullRequests: PullRequestStore;
  private readonly syncState: SyncStateStore;
  private readonly logger: LoggerService;
  private readonly windowDays: number;

  constructor(options: PullRequestIngestionServiceOptions) {
    this.client = options.client;
    this.repositories = options.repositories;
    this.pullRequests = options.pullRequests;
    this.syncState = options.syncState;
    this.logger = options.logger;
    this.windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS;
  }

  static resourceKey(workspace: string): string {
    return `pull-requests:${workspace}`;
  }

  /** Records that the one-time read of declined pull requests has run. */
  static declinedBackfillKey(workspace: string): string {
    return `pull-requests-declined:${workspace}`;
  }

  /**
   * Records it for one repository, so a pass where some repository failed
   * repeats the read for that repository alone -- not the whole ~115-request
   * backfill, which one dropped connection was enough to trigger.
   */
  static declinedBackfillRepositoryKey(
    workspace: string,
    slug: string,
  ): string {
    return `pull-requests-declined:${workspace}:${slug}`;
  }

  async ingest(
    workspace: string,
    now: Date = new Date(),
  ): Promise<PullRequestIngestionSummary> {
    const resource = PullRequestIngestionService.resourceKey(workspace);
    await this.syncState.recordAttempt(resource, now);

    const startedRequests = this.client.requestCount;
    const windowStart = new Date(
      now.getTime() - this.windowDays * 24 * 60 * 60 * 1000,
    );

    let written = 0;
    let rechecked = 0;
    let declinedBackfilled = 0;
    let backfilledRepositories = 0;
    let failures = 0;

    const backfillKey =
      PullRequestIngestionService.declinedBackfillKey(workspace);
    const backfillDone = Boolean(
      (await this.syncState.get(backfillKey))?.last_success_at,
    );

    try {
      const live = await this.repositories.listLive(workspace);

      for (const repository of live) {
        try {
          const known = await this.pullRequests.latestUpdatedAt(repository.id);
          const since = known ?? windowStart;

          const fetched = await this.client.listPullRequests(
            workspace,
            repository.slug,
            { since },
          );
          written += await this.pullRequests.upsertMany(repository.id, fetched);

          if (!backfillDone) {
            const repositoryKey =
              PullRequestIngestionService.declinedBackfillRepositoryKey(
                workspace,
                repository.slug,
              );
            if (!(await this.syncState.get(repositoryKey))?.last_success_at) {
              const declined = await this.client.listPullRequests(
                workspace,
                repository.slug,
                { states: ['DECLINED', 'SUPERSEDED'] },
              );
              declinedBackfilled += await this.pullRequests.upsertMany(
                repository.id,
                declined,
              );
              await this.syncState.recordSuccess(repositoryKey, { now });
            }
            backfilledRepositories++;
          }

          // Still open here but not returned: it may have been declined before
          // the watermark. One request per repository that has any.
          const returned = new Set(fetched.map(pr => pr.id));
          const stale = (
            await this.pullRequests.openPullRequestIds(repository.id)
          ).filter(id => !returned.has(id));
          if (stale.length > 0) {
            const current = await this.client.listPullRequests(
              workspace,
              repository.slug,
              { ids: stale },
            );
            await this.pullRequests.upsertMany(repository.id, current);
            rechecked += stale.length;
          }
        } catch (error) {
          // The quota belongs to the credential, so every remaining
          // repository would get the same 429: stop the pass instead.
          if (error instanceof BitbucketRateLimitError) throw error;
          failures++;
          this.logger.warn(
            `Pull request ingestion failed for '${workspace}/${
              repository.slug
            }': ${(error as Error).message}`,
          );
        }
      }

      const summary: PullRequestIngestionSummary = {
        repositories: live.length,
        pullRequestsWritten: written,
        rechecked,
        declinedBackfilled,
        failures,
        requests: this.client.requestCount - startedRequests,
      };

      // Done for the workspace once every live repository has been read,
      // whether in this pass or an earlier one; later passes skip the
      // per-repository lookups.
      if (!backfillDone && backfilledRepositories === live.length) {
        await this.syncState.recordSuccess(backfillKey, { now });
      }

      if (failures === 0) {
        await this.syncState.recordSuccess(resource, {
          cursor: now.toISOString(),
          now,
        });
      } else {
        await this.syncState.recordFailure(
          resource,
          partialFailure(failures),
          now,
        );
      }

      const backfill = backfillDone
        ? ''
        : `, ${summary.declinedBackfilled} declined backfilled`;
      this.logger.info(
        `Pull request sync for '${workspace}': ${summary.pullRequestsWritten} ` +
          `written, ${summary.rechecked} still-open re-checked${backfill} ` +
          `across ${summary.repositories} repositories ` +
          `(${summary.failures} failed) using ${summary.requests} request(s)`,
      );
      return summary;
    } catch (error) {
      await this.syncState.recordFailure(resource, error as Error, now);
      throw error;
    }
  }
}
