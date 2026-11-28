import type { DatabaseService } from '@backstage/backend-plugin-api';
import type { TrendBucket } from '@internal/backstage-plugin-fleet-common';

type DatabaseClient = Awaited<ReturnType<DatabaseService['getClient']>>;

/** What every productivity query is scoped by. */
export interface ProductivityWindow {
  workspace: string;
  /** Inclusive lower bound. */
  since: Date;
  /** Exclusive upper bound. Absent means up to now. */
  until?: Date;
  /** Restrict to one repository, by slug. */
  repositorySlug?: string;
}

export interface CommitsByAuthorRow {
  /** Raw address as committed. Resolved to a person by the caller. */
  email: string;
  /**
   * The Bitbucket account the address belongs to, when Bitbucket has linked
   * it to one. Grouped on alongside the address, so an address that is linked
   * for only some of its commits arrives as two rows.
   */
  accountId: string | null;
  /** The git author name, for someone the identity register does not name. */
  name: string | null;
  commits: number;
  repositories: number;
  lastCommitAt: Date | null;
}

export interface CommitTrendRow {
  email: string;
  accountId: string | null;
  /** Start of the bucket, UTC. Its size depends on the window's length. */
  start: Date;
  commits: number;
}

/** One repository one person committed to inside the window. */
export interface AuthorRepositoryRow {
  email: string;
  accountId: string | null;
  slug: string;
  commits: number;
}

/** The only units accepted into the trend query's raw SQL fragment. */
const TREND_BUCKETS: TrendBucket[] = ['day', 'week', 'month'];

export interface AuthoredPullRequestRow {
  /** Bitbucket display name. Pull requests carry no address. */
  name: string;
  /** The same Bitbucket account id a commit carries, joining the two sides. */
  accountId: string | null;
  created: number;
  merged: number;
  /** Mean hours from opening to close, over merged pull requests only. */
  averageMergeHours: number | null;
}

export interface ParticipationRow {
  name: string;
  accountId: string | null;
  /** Pull requests they took part in at all. */
  reviewed: number;
  /** Of those, how many they approved. */
  approved: number;
}

export interface MergedByRow {
  name: string;
  accountId: string | null;
  merged: number;
}

/**
 * Per-engineer aggregates for the productivity dashboard.
 *
 * Every query groups by the **raw** key Bitbucket supplied -- an address for
 * commits, a display name for pull requests -- and leaves identity resolution to
 * the caller. That split is deliberate: this estate has 29 addresses for 22
 * humans, and the mapping between them lives in one place (the identity
 * register) rather than being half-expressed in SQL where it would drift.
 *
 * All aggregation happens in the database. Pulling 3,954 commits into Node to
 * count them per person would work at this size and not at the 1,000,000 the
 * document imagines.
 */
export class ProductivityStore {
  constructor(private readonly db: DatabaseClient) {}

  /** Applies the window to a query already joined to `repository`. */
  private scope(query: any, window: ProductivityWindow, dateColumn: string) {
    query
      .where('repository.workspace', window.workspace)
      .where('repository.is_live', true)
      .where(dateColumn, '>=', window.since);
    if (window.until) query.where(dateColumn, '<', window.until);
    if (window.repositorySlug) {
      query.where('repository.slug', window.repositorySlug);
    }
    return query;
  }

  /**
   * Commits per author, **merges excluded**, as everywhere else on the portal.
   *
   * A merge commit joins two histories and adds no work of its own. Until
   * 2026-11-29 this query counted them while the repository list under each
   * row did not, so Brijesh Gupta read 796 commits above a list adding up to
   * 662 -- the 134 between them all merges. The last-commit date follows the
   * same rule: a person's last own change, not their last merge.
   */
  async commitsByAuthor(
    window: ProductivityWindow,
  ): Promise<CommitsByAuthorRow[]> {
    const query = this.db('commit')
      .join('repository', 'repository.id', 'commit.repository_id')
      .whereNotNull('commit.author_email')
      .where('commit.parent_count', '<', 2)
      .groupBy('commit.author_email', 'commit.author_account_id')
      .select(
        'commit.author_email as email',
        'commit.author_account_id as account_id',
      )
      .count({ commits: '*' })
      .countDistinct({ repositories: 'commit.repository_id' })
      .max({ last: 'commit.committed_at' })
      .max({ name: 'commit.author_name' });

    const rows = (await this.scope(
      query,
      window,
      'commit.committed_at',
    )) as Array<{
      email: string;
      account_id: string | null;
      name: string | null;
      commits: string | number;
      repositories: string | number;
      last: Date | string | null;
    }>;

    return rows.map(row => ({
      email: row.email,
      accountId: row.account_id ?? null,
      name: row.name ?? null,
      commits: Number(row.commits),
      repositories: Number(row.repositories),
      lastCommitAt: row.last ? new Date(row.last) : null,
    }));
  }

  /**
   * Commits per author per month, merges excluded so the chart adds up to the
   * row's total.
   *
   * `date_trunc` rather than formatting to a string: the caller needs to sort
   * and bucket these, and '2026-1' sorts after '2026-10' as text.
   */
  async commitTrendByAuthor(
    window: ProductivityWindow,
    bucket: TrendBucket = 'month',
  ): Promise<CommitTrendRow[]> {
    // Chosen from a closed set, never interpolated from anything a caller
    // supplies: this lands inside a raw SQL fragment.
    const unit: TrendBucket = TREND_BUCKETS.includes(bucket) ? bucket : 'month';
    const truncated = `date_trunc('${unit}', commit.committed_at)`;

    const query = this.db('commit')
      .join('repository', 'repository.id', 'commit.repository_id')
      .whereNotNull('commit.author_email')
      .where('commit.parent_count', '<', 2)
      .groupBy('commit.author_email', 'commit.author_account_id')
      .groupByRaw(truncated)
      .select(
        'commit.author_email as email',
        'commit.author_account_id as account_id',
      )
      .select(this.db.raw(`${truncated} as bucket_start`))
      .count({ commits: '*' });

    const rows = (await this.scope(
      query,
      window,
      'commit.committed_at',
    )) as Array<{
      email: string;
      account_id: string | null;
      bucket_start: Date | string;
      commits: string | number;
    }>;

    return rows.map(row => ({
      email: row.email,
      accountId: row.account_id ?? null,
      start: new Date(row.bucket_start),
      commits: Number(row.commits),
    }));
  }

  /**
   * Which repositories each person committed to, and how much.
   *
   * One grouped query for the estate -- 107 author-repository pairs over 90
   * days here, so the whole breakdown travels with the overview rather than
   * needing a request per engineer.
   */
  async repositoriesByAuthor(
    window: ProductivityWindow,
  ): Promise<AuthorRepositoryRow[]> {
    const query = this.db('commit')
      .join('repository', 'repository.id', 'commit.repository_id')
      .whereNotNull('commit.author_email')
      .where('commit.parent_count', '<', 2)
      .groupBy(
        'commit.author_email',
        'commit.author_account_id',
        'repository.slug',
      )
      .select(
        'commit.author_email as email',
        'commit.author_account_id as account_id',
        'repository.slug as slug',
      )
      .count({ commits: '*' });

    const rows = (await this.scope(
      query,
      window,
      'commit.committed_at',
    )) as Array<{
      email: string;
      account_id: string | null;
      slug: string;
      commits: string | number;
    }>;

    return rows.map(row => ({
      email: row.email,
      accountId: row.account_id ?? null,
      slug: row.slug,
      commits: Number(row.commits),
    }));
  }

  /**
   * Pull requests each person opened, and how long theirs took to merge.
   *
   * Merge duration is measured from `closed_at`, never `updated_at`: the latter
   * moves on any later edit and overstated one merge sevenfold when it was
   * used by mistake.
   */
  async authoredPullRequests(
    window: ProductivityWindow,
  ): Promise<AuthoredPullRequestRow[]> {
    const query = this.db('pull_request')
      .join('repository', 'repository.id', 'pull_request.repository_id')
      .whereNotNull('pull_request.author_name')
      .groupBy('pull_request.author_name', 'pull_request.author_account_id')
      .select(
        'pull_request.author_name as name',
        'pull_request.author_account_id as account_id',
      )
      .count({ created: '*' })
      .select(
        this.db.raw(
          `count(*) filter (where pull_request.state = 'MERGED') as merged`,
        ),
      )
      .select(
        this.db.raw(
          `avg(
             extract(epoch from (pull_request.closed_at - pull_request.created_at)) / 3600
           ) filter (
             where pull_request.state = 'MERGED' and pull_request.closed_at is not null
           ) as avg_merge_hours`,
        ),
      );

    const rows = (await this.scope(
      query,
      window,
      'pull_request.created_at',
    )) as Array<{
      name: string;
      account_id: string | null;
      created: string | number;
      merged: string | number;
      avg_merge_hours: string | number | null;
    }>;

    return rows.map(row => ({
      name: row.name,
      accountId: row.account_id ?? null,
      created: Number(row.created),
      merged: Number(row.merged),
      averageMergeHours:
        row.avg_merge_hours === null ? null : Number(row.avg_merge_hours),
    }));
  }

  /**
   * Pull requests each person took part in, and how many they approved.
   *
   * Keyed on the participant's display name and account id. Bitbucket
   * supplies no address for a participant and `/2.0/users/{account_id}` is
   * 403 for this token, so the name is what the register matches -- and the
   * account id is what joins a participant to their own commits when the
   * register does not list them. A participant that matches neither is
   * reported by the caller rather than silently dropped.
   */
  async participation(window: ProductivityWindow): Promise<ParticipationRow[]> {
    const query = this.db('pull_request_participant')
      .join(
        'pull_request',
        'pull_request.id',
        'pull_request_participant.pull_request_id',
      )
      .join('repository', 'repository.id', 'pull_request.repository_id')
      .whereNotNull('pull_request_participant.display_name')
      .groupBy(
        'pull_request_participant.display_name',
        'pull_request_participant.account_id',
      )
      .select(
        'pull_request_participant.display_name as name',
        'pull_request_participant.account_id as account_id',
      )
      .countDistinct({ reviewed: 'pull_request.id' })
      .select(
        this.db.raw(
          `count(distinct pull_request.id) filter (
             where pull_request_participant.approved = true
           ) as approved`,
        ),
      );

    const rows = (await this.scope(
      query,
      window,
      'pull_request.created_at',
    )) as Array<{
      name: string;
      account_id: string | null;
      reviewed: string | number;
      approved: string | number;
    }>;

    return rows.map(row => ({
      name: row.name,
      accountId: row.account_id ?? null,
      reviewed: Number(row.reviewed),
      approved: Number(row.approved),
    }));
  }

  /** Pull requests each person merged, whoever wrote them. */
  async mergedBy(window: ProductivityWindow): Promise<MergedByRow[]> {
    const query = this.db('pull_request')
      .join('repository', 'repository.id', 'pull_request.repository_id')
      .where('pull_request.state', 'MERGED')
      .whereNotNull('pull_request.closed_by_name')
      .groupBy(
        'pull_request.closed_by_name',
        'pull_request.closed_by_account_id',
      )
      .select(
        'pull_request.closed_by_name as name',
        'pull_request.closed_by_account_id as account_id',
      )
      .count({ merged: '*' });

    const rows = (await this.scope(
      query,
      window,
      'pull_request.created_at',
    )) as Array<{
      name: string;
      account_id: string | null;
      merged: string | number;
    }>;

    return rows.map(row => ({
      name: row.name,
      accountId: row.account_id ?? null,
      merged: Number(row.merged),
    }));
  }

  /** Repository slugs with any commit in the window, for the filter list. */
  async repositoriesWithActivity(
    window: ProductivityWindow,
  ): Promise<string[]> {
    const query = this.db('commit')
      .join('repository', 'repository.id', 'commit.repository_id')
      .distinct('repository.slug as slug')
      .orderBy('repository.slug');

    const rows = (await this.scope(
      query,
      { ...window, repositorySlug: undefined },
      'commit.committed_at',
    )) as Array<{ slug: string }>;

    return rows.map(row => row.slug);
  }
}
