import type { LoggerService } from '@backstage/backend-plugin-api';
import type {
  EngineerProductivity,
  ProductivityOverview,
  TrendBucket,
} from '@internal/backstage-plugin-fleet-common';
import type {
  ProductivityStore,
  ProductivityWindow,
} from '../database/ProductivityStore';
import type { IdentityRegister } from '../identity/identityRegister';
import { buildEngineerDirectory, type Engineer } from './engineerDirectory';

export interface ProductivityServiceOptions {
  store: ProductivityStore;
  register: IdentityRegister;
  logger: LoggerService;
}

/** A mutable accumulator, one per person, before it becomes a view object. */
interface Tally {
  person: Engineer;
  commits: number;
  lastCommitAt?: Date;
  created: number;
  mergedOwn: number;
  reviewed: number;
  approved: number;
  merged: number;
  /** Merge hours summed over merged pull requests, for a weighted mean. */
  mergeHours: number;
  /** How many merged pull requests `mergeHours` covers. */
  mergedWithHours: number;
  trend: Map<number, number>;
  /** Repository slug to commits, summed across all of the person's addresses. */
  repositories: Map<string, number>;
}

/**
 * Assembles the per-engineer figures for requirement 8.
 *
 * The whole reason this exists as a service rather than a query: **commits and
 * pull requests identify people differently**. A commit carries an address and
 * no reliable name; a pull request carries a display name and no address,
 * because `GET /2.0/users/{account_id}` is 403 for this token. Both carry the
 * same Bitbucket account id. The engineer directory resolves each row -- the
 * identity register first, then the account id -- so both sides funnel into
 * one person, and someone the register has never heard of still gets a row of
 * their own instead of waiting for a release.
 *
 * Anything neither can identify is reported in `unattributed` rather than
 * dropped -- an engineer missing from the figures looks exactly like one who
 * did nothing, and only one of those is worth a conversation.
 *
 * Costs no Bitbucket requests: every figure comes from data already stored.
 */
/**
 * Bucket size for the commit trend, from the window's length.
 *
 * One rule cannot serve every period the page offers: a month bucketed monthly
 * is a single bar, and 90 days bucketed daily is ninety of them. The
 * boundaries are generous so a period never lands on a knife edge -- "this
 * month" on the 31st is still daily, and a quarter is still weekly.
 */
export function bucketForWindow(since: Date, until?: Date): TrendBucket {
  const days = ((until ?? new Date()).getTime() - since.getTime()) / 86_400_000;
  if (days <= 45) return 'day';
  if (days <= 200) return 'week';
  return 'month';
}

export class ProductivityService {
  private readonly store: ProductivityStore;
  private readonly register: IdentityRegister;
  private readonly logger: LoggerService;

  constructor(options: ProductivityServiceOptions) {
    this.store = options.store;
    this.register = options.register;
    this.logger = options.logger;
  }

  async overview(window: ProductivityWindow): Promise<ProductivityOverview> {
    const trendBucket = bucketForWindow(window.since, window.until);
    const [
      commits,
      trend,
      authored,
      participation,
      mergedBy,
      repositories,
      authorRepositories,
    ] = await Promise.all([
      this.store.commitsByAuthor(window),
      this.store.commitTrendByAuthor(window, trendBucket),
      this.store.authoredPullRequests(window),
      this.store.participation(window),
      this.store.mergedBy(window),
      this.store.repositoriesWithActivity(window),
      this.store.repositoriesByAuthor(window),
    ]);

    // Account ids read `?? null` so a row from an older shape still resolves.
    const directory = buildEngineerDirectory({
      register: this.register,
      logger: this.logger,
      commits: commits.map(row => ({
        email: row.email,
        accountId: row.accountId ?? null,
        name: row.name ?? null,
        commits: row.commits,
      })),
      pullRequests: [...authored, ...participation, ...mergedBy].map(row => ({
        name: row.name,
        accountId: row.accountId ?? null,
      })),
    });

    const tallies = new Map<string, Tally>();
    const unknownAddresses = new Set<string>();
    const unknownNames = new Set<string>();
    let unattributedCommits = 0;

    const tally = (person: Engineer): Tally => {
      const existing = tallies.get(person.key);
      if (existing) return existing;
      const fresh: Tally = {
        person,
        commits: 0,
        created: 0,
        mergedOwn: 0,
        reviewed: 0,
        approved: 0,
        merged: 0,
        mergeHours: 0,
        mergedWithHours: 0,
        trend: new Map(),
        repositories: new Map(),
      };
      tallies.set(person.key, fresh);
      return fresh;
    };

    const engineerOf = (
      email: string,
      accountId: string | null | undefined,
    ) => {
      const attribution = directory.forCommit(email, accountId ?? null);
      return attribution.kind === 'engineer' ? attribution.engineer : undefined;
    };

    for (const row of commits) {
      const attribution = directory.forCommit(row.email, row.accountId ?? null);
      if (attribution.kind === 'not-a-person') continue;
      if (attribution.kind === 'unattributed') {
        unknownAddresses.add(row.email);
        unattributedCommits += row.commits;
        continue;
      }
      const t = tally(attribution.engineer);
      t.commits += row.commits;
      if (
        row.lastCommitAt &&
        (!t.lastCommitAt || row.lastCommitAt > t.lastCommitAt)
      ) {
        t.lastCommitAt = row.lastCommitAt;
      }
    }

    for (const row of trend) {
      const person = engineerOf(row.email, row.accountId);
      if (!person) continue;
      const t = tally(person);
      const stamp = row.start.getTime();
      t.trend.set(stamp, (t.trend.get(stamp) ?? 0) + row.commits);
    }

    for (const row of authorRepositories) {
      const person = engineerOf(row.email, row.accountId);
      if (!person) continue;
      const t = tally(person);
      // Summed, not replaced: two addresses for one human contributing to the
      // same repository must add up rather than the second overwriting the
      // first -- the mistake the register exists to prevent.
      t.repositories.set(
        row.slug,
        (t.repositories.get(row.slug) ?? 0) + row.commits,
      );
    }

    const engineerOfPullRequest = (
      name: string,
      accountId: string | null | undefined,
    ) => {
      // A bot's pull requests are nobody's: left out, not reported, since
      // there is no one to add to the register.
      if (directory.excludesAccount(accountId ?? null)) return undefined;
      const person = directory.forPullRequest(name, accountId ?? null);
      if (!person) unknownNames.add(name);
      return person;
    };

    for (const row of authored) {
      const person = engineerOfPullRequest(row.name, row.accountId);
      if (!person) continue;
      const t = tally(person);
      t.created += row.created;
      t.mergedOwn += row.merged;
      if (row.averageMergeHours !== null) {
        // Weighted by merged pull requests: one person can arrive under two
        // display names, and averaging the two averages would let a single
        // pull request under one name count as much as fifty under the other.
        t.mergeHours += row.averageMergeHours * row.merged;
        t.mergedWithHours += row.merged;
      }
    }

    for (const row of participation) {
      const person = engineerOfPullRequest(row.name, row.accountId);
      if (!person) continue;
      const t = tally(person);
      t.reviewed += row.reviewed;
      t.approved += row.approved;
    }

    for (const row of mergedBy) {
      const person = engineerOfPullRequest(row.name, row.accountId);
      if (!person) continue;
      tally(person).merged += row.merged;
    }

    if (unknownAddresses.size > 0 || unknownNames.size > 0) {
      this.logger.warn(
        `Productivity: ${unknownAddresses.size} commit address(es) and ` +
          `${unknownNames.size} pull request name(s) are not in the identity ` +
          `register, covering ${unattributedCommits} commits. Add them to ` +
          `catalog/identity-register.yaml`,
      );
    }

    const engineers: EngineerProductivity[] = [...tallies.values()]
      .map(t => ({
        key: t.person.key,
        name: t.person.name,
        email: t.person.email,
        unregistered: t.person.unregistered,
        commits: t.commits,
        // The repositories listed under the row, counted -- so the two can
        // never disagree. Taking the larger of each address's own count, as
        // this once did, showed Mann Bhandari "3" above a list of 4.
        activeRepositories: t.repositories.size,
        lastCommitAt: t.lastCommitAt?.toISOString(),
        pullRequestsCreated: t.created,
        pullRequestsMergedOfTheirOwn: t.mergedOwn,
        pullRequestsReviewed: t.reviewed,
        pullRequestsApproved: t.approved,
        pullRequestsMerged: t.merged,
        averageMergeHours:
          t.mergedWithHours === 0
            ? undefined
            : Math.round((t.mergeHours / t.mergedWithHours) * 10) / 10,
        commitTrend: [...t.trend.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([stamp, n]) => ({
            start: new Date(stamp).toISOString(),
            commits: n,
          })),
        repositories: [...t.repositories.entries()]
          .map(([slug, n]) => ({ slug, commits: n }))
          .sort(
            (a, b) => b.commits - a.commits || a.slug.localeCompare(b.slug),
          ),
      }))
      .sort(
        (a, b) =>
          b.commits - a.commits ||
          b.pullRequestsCreated - a.pullRequestsCreated ||
          a.name.localeCompare(b.name),
      );

    return {
      trendBucket,
      generatedAt: new Date().toISOString(),
      window: {
        since: window.since.toISOString(),
        until: window.until?.toISOString(),
        repositorySlug: window.repositorySlug,
      },
      engineers,
      repositories,
      unattributed: {
        commitAddresses: [...unknownAddresses].sort(),
        pullRequestNames: [...unknownNames].sort(),
        commits: unattributedCommits,
      },
    };
  }
}
