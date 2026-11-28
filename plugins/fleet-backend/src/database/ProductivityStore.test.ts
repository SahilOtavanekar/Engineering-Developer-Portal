import type {
  BitbucketCommit,
  BitbucketPullRequest,
  BitbucketRepository,
} from '../bitbucket/types';
import {
  startFleetTestDatabase,
  type FleetTestDatabase,
} from '../__testUtils__/database';
import { CommitStore } from './CommitStore';
import { ProductivityStore } from './ProductivityStore';
import { PullRequestStore } from './PullRequestStore';
import { RepositoryStore } from './RepositoryStore';

const NOW = new Date('2026-10-28T12:00:00.000Z');
const SINCE = new Date('2026-07-30T12:00:00.000Z');

function repository(): BitbucketRepository {
  return {
    workspace: 'demandai',
    slug: 'oxp-backend',
    name: 'oxp-backend',
    url: 'https://bitbucket.org/demandai/oxp-backend',
    isPrivate: true,
    createdAt: '2023-05-01T10:00:00.000Z',
    updatedAt: '2026-10-19T12:00:00.000Z',
  };
}

function commit(
  hash: string,
  email: string,
  name: string,
  accountId?: string,
): BitbucketCommit {
  return {
    hash,
    committedAt: NOW.toISOString(),
    message: 'Fix the thing',
    authorRaw: `${name} <${email}>`,
    authorName: name,
    authorEmail: email,
    authorAccountId: accountId,
    parentCount: 1,
  };
}

function mergedPullRequest(): BitbucketPullRequest {
  return {
    id: 1,
    state: 'MERGED',
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    closedAt: NOW.toISOString(),
    commentCount: 0,
    approvalCount: 1,
    participantCount: 1,
    authorAccountId: 'acc-jo',
    authorName: 'Jo Bloggs',
    participants: [
      {
        accountId: 'acc-ann',
        displayName: 'Ann',
        role: 'REVIEWER',
        approved: true,
      },
    ],
    closedByAccountId: 'acc-ann',
    closedByName: 'Ann',
  };
}

/**
 * Every productivity row carries the Bitbucket account id beside the address or
 * display name it groups by, so a person the identity register does not list
 * can still be recognised -- and recognised as the same person on both sides.
 */
describe('ProductivityStore', () => {
  let db: FleetTestDatabase;
  let store: ProductivityStore;
  const window = { workspace: 'demandai', since: SINCE };

  beforeAll(async () => {
    db = await startFleetTestDatabase();
    store = new ProductivityStore(db.client);

    const repositories = new RepositoryStore(db.client);
    await repositories.syncWorkspace('demandai', [repository()], NOW);
    const stored = await repositories.findByEntityRef(
      'component:default/oxp-backend',
    );
    const repositoryId = stored!.id;

    await new CommitStore(db.client).insertMany(repositoryId, [
      commit('c1', 'jo@x.co', 'Jo Bloggs', 'acc-jo'),
      commit('c2', 'jo@x.co', 'Jo Bloggs', 'acc-jo'),
      // The same address with no account: Bitbucket had not linked it yet.
      commit('c3', 'jo@x.co', 'Jo Bloggs'),
      commit('c4', 'ann@x.co', 'Ann', 'acc-ann'),
      // A merge: joins two histories, adds no work of Jo's own. Counted
      // nowhere on the page (decided 2026-11-29), so every expectation below
      // is as if it were absent.
      { ...commit('m1', 'jo@x.co', 'Jo Bloggs', 'acc-jo'), parentCount: 2 },
    ]);
    await new PullRequestStore(db.client).upsertMany(repositoryId, [
      mergedPullRequest(),
    ]);
  });

  afterAll(async () => {
    await db?.stop();
  });

  it('splits commit rows by account id and carries the author name', async () => {
    const rows = await store.commitsByAuthor(window);

    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          email: 'jo@x.co',
          accountId: 'acc-jo',
          name: 'Jo Bloggs',
          commits: 2,
        }),
        expect.objectContaining({
          email: 'jo@x.co',
          accountId: null,
          commits: 1,
        }),
        expect.objectContaining({
          email: 'ann@x.co',
          accountId: 'acc-ann',
          commits: 1,
        }),
      ]),
    );
  });

  it('carries the account id on repository rows', async () => {
    expect(await store.repositoriesByAuthor(window)).toEqual(
      expect.arrayContaining([
        {
          email: 'jo@x.co',
          accountId: 'acc-jo',
          slug: 'oxp-backend',
          commits: 2,
        },
      ]),
    );
  });

  it('carries the account id on participation rows', async () => {
    expect(await store.participation(window)).toEqual([
      { name: 'Ann', accountId: 'acc-ann', reviewed: 1, approved: 1 },
    ]);
  });

  it('carries the account id on merged-by rows', async () => {
    expect(await store.mergedBy(window)).toEqual([
      { name: 'Ann', accountId: 'acc-ann', merged: 1 },
    ]);
  });

  // Last, because it adds a pull request the tests above do not expect.
  it('counts a declined pull request someone took part in', async () => {
    // Decided 2026-11-29: a declined pull request still took review work.
    const repositories = new RepositoryStore(db.client);
    const stored = await repositories.findByEntityRef(
      'component:default/oxp-backend',
    );
    await new PullRequestStore(db.client).upsertMany(stored!.id, [
      {
        ...mergedPullRequest(),
        id: 2,
        state: 'DECLINED',
        closedAt: undefined,
        approvalCount: 0,
        participants: [
          {
            accountId: 'acc-ann',
            displayName: 'Ann',
            role: 'REVIEWER',
            approved: false,
          },
        ],
        closedByAccountId: undefined,
        closedByName: undefined,
      },
    ]);

    expect(await store.participation(window)).toEqual([
      { name: 'Ann', accountId: 'acc-ann', reviewed: 2, approved: 1 },
    ]);
  });
});
