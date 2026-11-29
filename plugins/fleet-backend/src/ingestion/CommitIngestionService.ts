import type { LoggerService } from '@backstage/backend-plugin-api';
import type { BitbucketClient } from '../bitbucket/types';
import type { CommitStore } from '../database/CommitStore';
import type { RepositoryStore } from '../database/RepositoryStore';
import type { SyncStateStore } from '../database/SyncStateStore';
import { partialFailure } from '../sync/readiness';
import { BitbucketRateLimitError } from '../bitbucket/errors';

export interface CommitIngestionServiceOptions {
  client: BitbucketClient;
  repositories: RepositoryStore;
  commits: CommitStore;
  syncState: SyncStateStore;
  logger: LoggerService;
  /**
   * Bounds every read to the last this-many days, in days.
   *
   * Undefined means the whole branch, which is the default and the only mode
   * that can remove a commit: see the class comment. Set a number to read only
   * that window each pass; nothing is then ever removed.
   */
  windowDays?: number;
}

export interface CommitIngestionSummary {
  repositories: number;
  commitsWritten: number;
  /** Stored commits found to be no longer on their branch, and removed. */
  commitsRemoved: number;
  /** Repositories reaching back past any window, i.e. a full backfill. */
  backfilled: number;
  failures: number;
  requests: number;
}

/**
 * Ingests commits for every live repository in a workspace.
 *
 * **Every pass reads each repository's whole default branch** and reconciles
 * the stored commits to it: what is missing is added, what is no longer on the
 * branch is removed.
 *
 * This replaced resuming from the newest stored commit's date, which was wrong
 * in two ways that compounded quietly. Work merged later keeps its original
 * date, so a read that stopped at the newest stored date never reached it:
 * measured 2026-11-28, the live portal held 6 of Pratik Nimbalkar's 30 commits
 * on `plugin_backend_flow_v2` and 275 of Shalvi Mishra's 310 on
 * `demand-ai-website`, and later passes never went back. And nothing was ever
 * removed, so `subscription-center-backend`, rewritten to a single commit on
 * 2026-10-21, kept its five old ones. The cost is small: the estate holds about
 * 6,100 commits on main, so a pass is ~155 requests where it was ~115.
 *
 * A commit is removed only on a **complete** read with at least one commit:
 * a read cut short at the page limit, a failed one or an empty one could
 * otherwise wipe a repository. Removal and insertion share one transaction
 * ({@link CommitStore.reconcile}).
 *
 * Every metric windows explicitly at its own boundary
 * ({@link CommitStore.activitySince} and friends), so full history changes a
 * score only where it adds a commit inside that window or removes one.
 */
export class CommitIngestionService {
  private readonly client: BitbucketClient;
  private readonly repositories: RepositoryStore;
  private readonly commits: CommitStore;
  private readonly syncState: SyncStateStore;
  private readonly logger: LoggerService;
  private readonly windowDays?: number;

  constructor(options: CommitIngestionServiceOptions) {
    this.client = options.client;
    this.repositories = options.repositories;
    this.commits = options.commits;
    this.syncState = options.syncState;
    this.logger = options.logger;
    this.windowDays = options.windowDays;
  }

  static resourceKey(workspace: string): string {
    return `commits:${workspace}`;
  }

  async ingest(
    workspace: string,
    now: Date = new Date(),
  ): Promise<CommitIngestionSummary> {
    const resource = CommitIngestionService.resourceKey(workspace);
    await this.syncState.recordAttempt(resource, now);

    const startedRequests = this.client.requestCount;
    const windowStart =
      this.windowDays === undefined
        ? undefined
        : new Date(now.getTime() - this.windowDays * 24 * 60 * 60 * 1000);

    let commitsWritten = 0;
    let commitsRemoved = 0;
    let backfilled = 0;
    let failures = 0;

    try {
      const live = await this.repositories.listLive(workspace);

      for (const repository of live) {
        try {
          const known = await this.commits.latestCommitAt(repository.id);
          if (!known) backfilled++;
          const branch = repository.default_branch ?? undefined;

          let fetched;
          if (windowStart) {
            // Bounded: the window from its start, every pass -- never from
            // the stored watermark, which is what skipped merged-in work.
            fetched = await this.client.listCommits(
              workspace,
              repository.slug,
              {
                since: windowStart,
                branch,
              },
            );
            commitsWritten += await this.commits.insertMany(
              repository.id,
              fetched,
            );
          } else {
            const history = await this.client.listBranchHistory(
              workspace,
              repository.slug,
              { branch },
            );
            fetched = history.commits;
            if (history.complete && fetched.length > 0) {
              const result = await this.commits.reconcile(
                repository.id,
                fetched,
              );
              commitsWritten += result.inserted;
              commitsRemoved += result.removed;
            } else {
              commitsWritten += await this.commits.insertMany(
                repository.id,
                fetched,
              );
              if (!history.complete) {
                this.logger.warn(
                  `Commit history for '${workspace}/${repository.slug}' ` +
                    `stopped at the page limit; nothing was removed`,
                );
              }
            }
          }

          if (fetched.length > 0) {
            await this.repositories.setLastCommitAt(
              repository.id,
              new Date(fetched[0].committedAt),
            );
          } else if (known) {
            await this.repositories.setLastCommitAt(repository.id, known);
          }
        } catch (error) {
          // The quota belongs to the credential, so every remaining
          // repository would get the same 429: stop the pass instead.
          if (error instanceof BitbucketRateLimitError) throw error;
          // One unreachable repository must not abandon the other 94.
          failures++;
          this.logger.warn(
            `Commit ingestion failed for '${workspace}/${repository.slug}': ${
              (error as Error).message
            }`,
          );
        }
      }

      const summary: CommitIngestionSummary = {
        repositories: live.length,
        commitsWritten,
        commitsRemoved,
        backfilled,
        failures,
        requests: this.client.requestCount - startedRequests,
      };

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

      const backfill =
        summary.backfilled > 0
          ? `, ${summary.backfilled} backfilled from scratch`
          : '';
      this.logger.info(
        `Commit sync for '${workspace}': ${summary.commitsWritten} new commits, ` +
          `${summary.commitsRemoved} removed as no longer on their branch, ` +
          `across ${summary.repositories} repositories${backfill} ` +
          `(${summary.failures} failed) using ${summary.requests} API request(s)`,
      );
      return summary;
    } catch (error) {
      await this.syncState.recordFailure(resource, error as Error, now);
      throw error;
    }
  }
}
