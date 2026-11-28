import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import { readIdentityRegister } from '../identity/identityRegister';
import {
  accountKey,
  buildEngineerDirectory,
  type CommitAttribution,
  type CommitIdentity,
  type Engineer,
  type PullRequestIdentity,
} from './engineerDirectory';

/** The same register shape `ProductivityService.test.ts` uses. */
const register = () =>
  readIdentityRegister(
    new ConfigReader({
      people: {
        'makarand-prabhu': {
          name: 'Makarand Prabhu',
          email: 'makarand.prabhu@demandai.co',
          aliases: ['makarand.r.prabhu@gmail.com'],
        },
        'brijesh-gupta': {
          name: 'Brijesh Gupta',
          email: 'brijesh.gupta@demandai.co',
        },
        // Reviews but never commits, so has no address at all.
        'saideep-narayan-avhad': { name: 'Saideep Narayan Avhad' },
      },
      notPeople: ['noreply@anthropic.com'],
    }),
    mockServices.logger.mock(),
  );

const c = (
  email: string,
  accountId: string | null,
  name: string | null = null,
  commits = 1,
): CommitIdentity => ({ email, accountId, name, commits });

const dir = (
  commits: CommitIdentity[],
  pullRequests: PullRequestIdentity[] = [],
) => buildEngineerDirectory({ register: register(), commits, pullRequests });

function engineerOf(attribution: CommitAttribution): Engineer {
  if (attribution.kind !== 'engineer') {
    throw new Error(`expected an engineer, got ${attribution.kind}`);
  }
  return attribution.engineer;
}

describe('buildEngineerDirectory', () => {
  it('identifies an unregistered address by its Bitbucket account', () => {
    const d = dir([
      c(
        'jagadeeshk.garlapati@demandai.co',
        'acc-jg',
        'Jagadeeshk Garlapati',
        12,
      ),
    ]);

    expect(d.forCommit('jagadeeshk.garlapati@demandai.co', 'acc-jg')).toEqual({
      kind: 'engineer',
      engineer: {
        key: 'bitbucket-acc-jg',
        name: 'Jagadeeshk Garlapati',
        email: 'jagadeeshk.garlapati@demandai.co',
        unregistered: true,
      },
    });
  });

  it('gives commits and pull requests of one account the same engineer', () => {
    const d = dir(
      [c('jg@x.co', 'acc-jg')],
      [{ name: 'Jagadeeshk Garlapati', accountId: 'acc-jg' }],
    );

    expect(d.forPullRequest('Jagadeeshk Garlapati', 'acc-jg')?.key).toBe(
      'bitbucket-acc-jg',
    );
  });

  it('names an account engineer by their Bitbucket display name', () => {
    // A git name is whatever that machine's config says; the display name
    // belongs to the account.
    const d = dir(
      [c('jg@x.co', 'acc-jg', 'jg')],
      [{ name: 'Jagadeeshk Garlapati', accountId: 'acc-jg' }],
    );

    expect(engineerOf(d.forCommit('jg@x.co', 'acc-jg')).name).toBe(
      'Jagadeeshk Garlapati',
    );
  });

  it('falls back to the address when an account has no name anywhere', () => {
    const d = dir([c('jg@x.co', 'acc-jg', null)]);

    expect(engineerOf(d.forCommit('jg@x.co', 'acc-jg')).name).toBe('jg@x.co');
  });

  it('shows an account known only from pull requests, with no address', () => {
    const d = dir([], [{ name: 'Paras Jain', accountId: 'acc-pj' }]);

    expect(d.forPullRequest('Paras Jain', 'acc-pj')).toEqual({
      key: 'bitbucket-acc-pj',
      name: 'Paras Jain',
      email: undefined,
      unregistered: true,
    });
  });

  it('attributes an unregistered address to the registered person using the same account', () => {
    // A new laptop's address: nobody added it to the register, but Bitbucket
    // knows whose account it is.
    const d = dir([
      c('brijesh.gupta@demandai.co', 'acc-bg'),
      c('brijesh@laptop.local', 'acc-bg'),
    ]);

    expect(
      engineerOf(d.forCommit('brijesh@laptop.local', 'acc-bg')),
    ).toMatchObject({ key: 'brijesh-gupta', unregistered: false });
  });

  it('matches a pull request to a registered person by account when the display name differs', () => {
    const d = dir([c('brijesh.gupta@demandai.co', 'acc-bg')]);

    expect(d.forPullRequest('B. Gupta', 'acc-bg')?.key).toBe('brijesh-gupta');
  });

  it('keeps a name-only registered reviewer one person when they start committing', () => {
    // Saideep has no address in the register; the pull request matches him by
    // name, which is what links his account to him.
    const d = dir(
      [c('saideep@new.co', 'acc-sna')],
      [{ name: 'Saideep Narayan Avhad', accountId: 'acc-sna' }],
    );

    expect(engineerOf(d.forCommit('saideep@new.co', 'acc-sna')).key).toBe(
      'saideep-narayan-avhad',
    );
  });

  it('never merges two registered people who appear to share an account', () => {
    // A shared machine or a copied git config. Guessing which of the two owns
    // the account would credit one person with the other's work.
    const logger = mockServices.logger.mock();
    const d = buildEngineerDirectory({
      register: register(),
      logger,
      pullRequests: [],
      commits: [
        c('brijesh.gupta@demandai.co', 'acc-x'),
        c('makarand.prabhu@demandai.co', 'acc-x'),
        c('someone@else.co', 'acc-x'),
      ],
    });

    expect(
      engineerOf(d.forCommit('brijesh.gupta@demandai.co', 'acc-x')).key,
    ).toBe('brijesh-gupta');
    expect(
      engineerOf(d.forCommit('makarand.prabhu@demandai.co', 'acc-x')).key,
    ).toBe('makarand-prabhu');
    expect(d.forCommit('someone@else.co', 'acc-x')).toEqual({
      kind: 'unattributed',
    });
    expect(d.forPullRequest('Nobody Registered', 'acc-x')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('leaves a Bitbucket bot unattributed even when it carries an account', () => {
    const d = dir([c('7gxtj5eq@bots.bitbucket.org', 'acc-bot')]);

    expect(d.forCommit('7gxtj5eq@bots.bitbucket.org', 'acc-bot')).toEqual({
      kind: 'unattributed',
    });
  });

  it('never turns a bot account seen on a pull request into an engineer', () => {
    // The commit side refuses the bot by its address; a pull request carries
    // no address, only the same account id.
    const d = dir(
      [c('7gxtj5eq@bots.bitbucket.org', 'acc-bot')],
      [{ name: 'Bitbucket Pipeline', accountId: 'acc-bot' }],
    );

    expect(d.forPullRequest('Bitbucket Pipeline', 'acc-bot')).toBeUndefined();
    expect(d.excludesAccount('acc-bot')).toBe(true);
  });

  it('excludes the account of an address the register says is not a person', () => {
    const d = dir([c('noreply@anthropic.com', 'acc-ai')]);

    expect(d.excludesAccount('acc-ai')).toBe(true);
    expect(d.forPullRequest('Claude', 'acc-ai')).toBeUndefined();
  });

  it('attributes every commit of an address to its account when only some carry the id', () => {
    // Commits made before the address was linked to the account carry no id.
    const d = dir([c('jg@x.co', 'acc-jg'), c('jg@x.co', null)]);

    expect(engineerOf(d.forCommit('jg@x.co', null)).key).toBe(
      'bitbucket-acc-jg',
    );
  });

  it('leaves an unregistered address with no account unattributed', () => {
    expect(dir([c('new@x.co', null)]).forCommit('new@x.co', null)).toEqual({
      kind: 'unattributed',
    });
  });

  it('keeps an excluded address out entirely', () => {
    expect(
      dir([c('noreply@anthropic.com', 'acc-ai')]).forCommit(
        'noreply@anthropic.com',
        'acc-ai',
      ),
    ).toEqual({ kind: 'not-a-person' });
  });

  it('leaves a pull request name with no account and no register match unattributed', () => {
    expect(dir([]).forPullRequest('Someone Unknown', null)).toBeUndefined();
  });

  it('derives a key safe for a URL from the account id', () => {
    expect(accountKey('557058:3F1e-9a')).toBe('bitbucket-557058-3f1e-9a');
  });
});
