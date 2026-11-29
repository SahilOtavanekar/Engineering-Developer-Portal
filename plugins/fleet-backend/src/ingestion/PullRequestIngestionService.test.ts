import { mockServices } from '@backstage/backend-test-utils';
import { FakeBitbucketClient } from '../bitbucket/FakeBitbucketClient';
import type { BitbucketClient, BitbucketRepository } from '../bitbucket/types';
import { PullRequestStore } from '../database/PullRequestStore';
import { RepositoryStore } from '../database/RepositoryStore';
import { SyncStateStore } from '../database/SyncStateStore';
import { stubBitbucketClient } from '../__testUtils__/bitbucket';
import {
  startFleetTestDatabase,
  type FleetTestDatabase,
} from '../__testUtils__/database';
import { PullRequestIngestionService } from './PullRequestIngestionService';

const NOW = new Date('2026-08-21T12:00:00.000Z');
const LATER = new Date('2026-08-21T18:00:00.000Z');
const WINDOW_START = new Date('2026-05-23T12:00:00.000Z');

function repository(slug: string): BitbucketRepository {
  return {
    workspace: 'demandai',
    slug,
    name: slug,
    url: `https://bitbucket.org/demandai/${slug}`,
    isPrivate: true,
    defaultBranch: 'main',
    createdAt: '2023-05-01T10:00:00.000Z',
    updatedAt: '2026-08-19T12:00:00.000Z',
  };
}

/** One pull request in a given state, last updated at a given moment. */
const one = (id: number, state: string, updatedAt: Date) => ({
  ...FakeBitbucketClient.generatePullRequests(0, 1, updatedAt, state)[0],
  id,
  createdAt: new Date(updatedAt.getTime() - 3_600_000).toISOString(),
  updatedAt: updatedAt.toISOString(),
});

describe('PullRequestIngestionService', () => {
  let db: FleetTestDatabase;
  let repositories: RepositoryStore;
  let pullRequests: PullRequestStore;
  let syncState: SyncStateStore;

  const build = (client: BitbucketClient) =>
    new PullRequestIngestionService({
      client,
      repositories,
      pullRequests,
      syncState,
      logger: mockServices.logger.mock(),
    });

  beforeAll(async () => {
    db = await startFleetTestDatabase();
    repositories = new RepositoryStore(db.client);
    pullRequests = new PullRequestStore(db.client);
    syncState = new SyncStateStore(db.client);
  });

  afterAll(async () => {
    await db?.stop();
  });

  beforeEach(async () => {
    await db.client('pull_request').delete();
    await db.client('repository').delete();
    await db.client('sync_state').delete();
  });

  async function seed(slug: string) {
    await repositories.syncWorkspace('demandai', [repository(slug)], NOW);
    const stored = await repositories.findByEntityRef(
      `component:default/${slug}`,
    );
    return stored!.id;
  }

  const clientWith = (approved: number, unreviewed: number) =>
    new FakeBitbucketClient([repository('alpha')]).withPullRequests(
      'demandai',
      'alpha',
      FakeBitbucketClient.generatePullRequests(approved, unreviewed, NOW),
    );

  it('stores pull requests for every live repository', async () => {
    await seed('alpha');

    const summary = await build(clientWith(6, 4)).ingest('demandai', NOW);

    expect(summary).toMatchObject({
      repositories: 1,
      pullRequestsWritten: 10,
      failures: 0,
    });
  });

  it('separates approved merges from self-merges', async () => {
    const id = await seed('alpha');

    await build(clientWith(6, 4)).ingest('demandai', NOW);

    await expect(
      pullRequests.reviewSummary(id, WINDOW_START),
    ).resolves.toMatchObject({ merged: 10, approved: 6 });
  });

  it('is incremental: a second pass fetches nothing new', async () => {
    await seed('alpha');
    const service = build(clientWith(3, 1));

    const first = await service.ingest('demandai', NOW);
    const second = await service.ingest('demandai', LATER);

    expect(first.pullRequestsWritten).toBe(4);
    expect(second.pullRequestsWritten).toBe(0);
  });

  it('cannot duplicate a pull request', async () => {
    const id = await seed('alpha');
    const service = build(clientWith(3, 1));

    await service.ingest('demandai', NOW);
    await service.ingest('demandai', LATER);

    await expect(pullRequests.count(id)).resolves.toBe(4);
  });

  it('refreshes an open pull request whose approvals changed', async () => {
    const id = await seed('alpha');
    const open = FakeBitbucketClient.generatePullRequests(0, 1, NOW, 'OPEN');

    await build(
      new FakeBitbucketClient([repository('alpha')]).withPullRequests(
        'demandai',
        'alpha',
        open,
      ),
    ).ingest('demandai', NOW);

    const approvedLater = [
      {
        ...open[0],
        approvalCount: 2,
        updatedAt: LATER.toISOString(),
      },
    ];
    await build(
      new FakeBitbucketClient([repository('alpha')]).withPullRequests(
        'demandai',
        'alpha',
        approvedLater,
      ),
    ).ingest('demandai', LATER);

    await expect(pullRequests.count(id)).resolves.toBe(1);
    const [row] = await db.client('pull_request').select('approval_count');
    expect(Number(row.approval_count)).toBe(2);
  });

  it('counts open pull requests separately from merged ones', async () => {
    const id = await seed('alpha');
    const mixed = [
      ...FakeBitbucketClient.generatePullRequests(2, 0, NOW, 'MERGED'),
      ...FakeBitbucketClient.generatePullRequests(0, 1, NOW, 'OPEN').map(
        pr => ({ ...pr, id: 99 }),
      ),
    ];

    await build(
      new FakeBitbucketClient([repository('alpha')]).withPullRequests(
        'demandai',
        'alpha',
        mixed,
      ),
    ).ingest('demandai', NOW);

    await expect(
      pullRequests.reviewSummary(id, WINDOW_START),
    ).resolves.toMatchObject({ merged: 2, approved: 2, open: 1 });
  });

  it('reports a median merge time', async () => {
    const id = await seed('alpha');

    await build(clientWith(3, 0)).ingest('demandai', NOW);
    const summary = await pullRequests.reviewSummary(id, WINDOW_START);

    // The generator opens each PR a day before its last update.
    expect(summary.medianMergeHours).toBeGreaterThan(0);
  });

  it('handles a repository that has never had a pull request', async () => {
    const id = await seed('alpha');

    const summary = await build(
      new FakeBitbucketClient([repository('alpha')]),
    ).ingest('demandai', NOW);

    expect(summary.pullRequestsWritten).toBe(0);
    await expect(
      pullRequests.reviewSummary(id, WINDOW_START),
    ).resolves.toMatchObject({ merged: 0, approved: 0, open: 0 });
  });

  it('carries on when one repository fails', async () => {
    await seed('alpha');
    await repositories.syncWorkspace(
      'demandai',
      [repository('alpha'), repository('beta')],
      NOW,
    );

    const flaky = stubBitbucketClient({
      listPullRequests: async (_w, slug) => {
        if (slug === 'alpha') throw new Error('unreachable');
        return FakeBitbucketClient.generatePullRequests(1, 0, NOW);
      },
    });

    const summary = await build(flaky).ingest('demandai', NOW);

    expect(summary.failures).toBe(1);
    expect(summary.pullRequestsWritten).toBe(1);
  });

  it('records a partial failure rather than claiming success', async () => {
    await seed('alpha');
    const failing = stubBitbucketClient({
      listPullRequests: async () => {
        throw new Error('boom');
      },
    });

    await build(failing).ingest('demandai', NOW);

    const state = await syncState.get('pull-requests:demandai');
    expect(Number(state!.consecutive_failures)).toBe(1);
  });

  describe('declines', () => {
    const T0 = new Date('2026-08-01T00:00:00.000Z');
    const T1 = new Date('2026-08-10T00:00:00.000Z');
    const T2 = new Date('2026-08-20T00:00:00.000Z');
    const AGO = new Date('2025-08-01T00:00:00.000Z');

    const storedState = async (prId: number) =>
      (await db.client('pull_request').where({ pr_id: prId }).first())?.state;

    /** Marks the one-time read of the whole history as already done. */
    const backfilled = () =>
      syncState.recordSuccess(
        PullRequestIngestionService.historyBackfillKey('demandai'),
        { now: NOW },
      );

    it('stores a pull request declined after it was first seen open', async () => {
      await seed('alpha');
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [one(1, 'OPEN', T1)]);
      const service = build(client);
      await service.ingest('demandai', NOW);
      client.withPullRequests('demandai', 'alpha', [one(1, 'DECLINED', T2)]);

      await service.ingest('demandai', LATER);

      expect(await storedState(1)).toBe('DECLINED');
    });

    it('repairs a pull request stuck open from before declines were fetched', async () => {
      // crm #38: stored open, declined later, and the decline is older than
      // everything else stored -- the incremental read never comes back to it.
      const id = await seed('alpha');
      await backfilled();
      await pullRequests.upsertMany(id, [
        one(1, 'OPEN', T0),
        one(2, 'MERGED', T2),
      ]);
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [
        one(1, 'DECLINED', T1),
        one(2, 'MERGED', T2),
      ]);

      const summary = await build(client).ingest('demandai', NOW);

      expect(await storedState(1)).toBe('DECLINED');
      expect(summary.rechecked).toBe(1);
    });

    it('leaves a stored open pull request alone when Bitbucket no longer returns it', async () => {
      const id = await seed('alpha');
      await backfilled();
      await pullRequests.upsertMany(id, [one(1, 'OPEN', T0)]);
      const client = new FakeBitbucketClient([repository('alpha')]);

      const summary = await build(client).ingest('demandai', NOW);

      expect(await storedState(1)).toBe('OPEN');
      expect(summary.failures).toBe(0);
    });

    it('retries the history read only for the repository whose read failed', async () => {
      // One dropped connection used to cost the whole ~115-request backfill
      // again on the next refresh.
      await repositories.syncWorkspace(
        'demandai',
        [repository('alpha'), repository('beta')],
        NOW,
      );
      const backfillReads: string[] = [];
      let betaFails = true;
      const client = stubBitbucketClient({
        listPullRequests: async (_w, slug, options) => {
          // The history read is the one with no start date.
          if (!options?.since && !options?.ids) {
            backfillReads.push(slug);
            if (slug === 'beta' && betaFails) {
              betaFails = false;
              throw new Error('fetch failed');
            }
          }
          return [];
        },
      });
      const service = build(client);

      const first = await service.ingest('demandai', NOW);
      const second = await service.ingest('demandai', LATER);
      await service.ingest('demandai', LATER);

      expect(first.failures).toBe(1);
      expect(second.failures).toBe(0);
      expect(backfillReads).toEqual(['alpha', 'beta', 'beta']);
    });

    it('reads the whole history once', async () => {
      await seed('alpha');
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [one(5, 'DECLINED', AGO)]);
      const service = build(client);
      const first = await service.ingest('demandai', NOW);
      expect(await storedState(5)).toBe('DECLINED');
      expect(first.readInFull).toBe(1);

      const before = client.requestCount;
      const second = await service.ingest('demandai', LATER);

      // The incremental read only: no second history read, nothing to re-check.
      expect(client.requestCount - before).toBe(1);
      expect(second.readInFull).toBe(0);
    });
  });

  describe('full history', () => {
    // Merged or declined a year ago: older than any incremental window, and
    // older than anything the live or local portal stored on its first pass.
    const AGO = new Date('2025-08-01T00:00:00.000Z');
    const RECENT = new Date('2026-08-20T00:00:00.000Z');

    const storedStates = async () =>
      Object.fromEntries(
        (await db.client('pull_request').select('pr_id', 'state')).map(row => [
          Number(row.pr_id),
          row.state,
        ]),
      );

    it("stores pull requests of every age and state on a repository's first pass", async () => {
      await seed('alpha');
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [
        one(1, 'MERGED', AGO),
        one(2, 'DECLINED', AGO),
        one(3, 'MERGED', RECENT),
      ]);

      await build(client).ingest('demandai', NOW);

      expect(await storedStates()).toEqual({
        1: 'MERGED',
        2: 'DECLINED',
        3: 'MERGED',
      });
    });

    it('reads the old history of a repository that already holds recent pull requests', async () => {
      // The live and local portals: pull requests stored only from 90 days
      // before each one's first pass, so "All time" started there.
      const id = await seed('alpha');
      await pullRequests.upsertMany(id, [one(3, 'MERGED', RECENT)]);
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [
        one(1, 'MERGED', AGO),
        one(3, 'MERGED', RECENT),
      ]);

      await build(client).ingest('demandai', NOW);

      expect(await storedStates()).toEqual({ 1: 'MERGED', 3: 'MERGED' });
    });

    it('reads it where only the earlier declined-only read had run', async () => {
      // The local portal ran that read before it widened to every state.
      await seed('alpha');
      await syncState.recordSuccess('pull-requests-declined:demandai', {
        now: NOW,
      });
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [one(1, 'MERGED', AGO)]);

      await build(client).ingest('demandai', NOW);

      expect(await storedStates()).toEqual({ 1: 'MERGED' });
    });

    it('costs one read per repository, not an incremental read and a history read', async () => {
      await seed('alpha');
      const client = new FakeBitbucketClient([
        repository('alpha'),
      ]).withPullRequests('demandai', 'alpha', [one(1, 'MERGED', AGO)]);

      await build(client).ingest('demandai', NOW);

      expect(client.requestCount).toBe(1);
    });

    it("is not cut short by the client's default page limit", async () => {
      const id = await seed('alpha');
      const history = Array.from({ length: 600 }, (_, i) =>
        one(i + 1, 'MERGED', AGO),
      );
      const client = stubBitbucketClient({
        // As the real client: 50 a page, and ten pages unless told otherwise.
        listPullRequests: async (_w, _s, options) =>
          options?.since || options?.ids
            ? []
            : history.slice(0, (options?.maxPages ?? 10) * 50),
      });

      await build(client).ingest('demandai', NOW);

      await expect(pullRequests.count(id)).resolves.toBe(600);
    });
  });

  it('names its sync_state resource per workspace', () => {
    expect(PullRequestIngestionService.resourceKey('demandai')).toBe(
      'pull-requests:demandai',
    );
  });
});
