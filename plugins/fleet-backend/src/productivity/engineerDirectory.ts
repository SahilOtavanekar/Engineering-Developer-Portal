import type { LoggerService } from '@backstage/backend-plugin-api';
import { normaliseName } from '../ownership/identity';
import {
  isNotAPerson,
  normaliseAddress,
  resolveEngineer,
  type IdentityRegister,
  type RegisteredEngineer,
} from '../identity/identityRegister';

/**
 * Bitbucket's own address for pipeline and app commits. The same domain
 * `CommitStore` keeps out of ownership: a bot writes code but is not an
 * engineer, so it is never given a row of its own however it is linked.
 */
export const BITBUCKET_BOT_DOMAIN = '@bots.bitbucket.org';

/** The person a productivity row belongs to. */
export interface Engineer {
  /** Register slug, or `bitbucket-<account>` for someone it does not list. */
  key: string;
  name: string;
  email?: string;
  /** True when only Bitbucket's account id identifies them. */
  unregistered: boolean;
}

/** One address as the commit rows carry it. */
export interface CommitIdentity {
  email: string;
  accountId: string | null;
  /** The git author name, whatever that machine's config says. */
  name: string | null;
  commits: number;
}

/** One person as the pull request rows carry them. */
export interface PullRequestIdentity {
  /** Bitbucket display name. */
  name: string;
  accountId: string | null;
}

/**
 * Who a commit row belongs to. "Not a person" and "unattributed" stay apart:
 * the first is the register saying nobody, the second is somebody uncounted.
 */
export type CommitAttribution =
  | { kind: 'engineer'; engineer: Engineer }
  | { kind: 'not-a-person' }
  | { kind: 'unattributed' };

export interface EngineerDirectory {
  forCommit(email: string, accountId: string | null): CommitAttribution;
  forPullRequest(name: string, accountId: string | null): Engineer | undefined;
  /**
   * Whether an account belongs to something that is not a person -- a bot or
   * a `notPeople` address. Its pull requests are left out entirely rather
   * than reported as unattributed: there is nobody to add to the register.
   */
  excludesAccount(accountId: string | null): boolean;
}

/** A stable key for someone known only by their Bitbucket account id. */
export function accountKey(accountId: string): string {
  const slug = accountId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `bitbucket-${slug}`;
}

/**
 * Decides who each productivity row belongs to: the identity register first,
 * then Bitbucket's account id, otherwise nobody yet.
 *
 * The account id is what lets someone the register has never heard of appear
 * by themselves -- measured 2026-10-28, 17 of 19 commit addresses carry one on
 * every commit, and every pull request author and participant does -- and it
 * is the same id on both sides, so their commits and pull requests land on one
 * row without any string matching.
 *
 * An account is **linked** to a registered person when one of their
 * registered addresses, or a pull request under their registered name, carries
 * it. Linking is what keeps a registered person one row when they commit from
 * a new address or their Bitbucket name differs from the register's. An
 * account linked to two different people is ambiguous and identifies nobody:
 * guessing would credit one person with the other's work.
 */
export function buildEngineerDirectory(options: {
  register: IdentityRegister;
  commits: CommitIdentity[];
  pullRequests: PullRequestIdentity[];
  logger?: LoggerService;
}): EngineerDirectory {
  const { register, commits, pullRequests, logger } = options;

  const byName = new Map<string, RegisteredEngineer>();
  for (const person of register.people) {
    const key = normaliseName(person.name);
    if (key && !byName.has(key)) byName.set(key, person);
  }

  // null marks an account seen on two different people.
  const registeredByAccount = new Map<string, RegisteredEngineer | null>();
  const link = (accountId: string, person: RegisteredEngineer) => {
    if (!registeredByAccount.has(accountId)) {
      registeredByAccount.set(accountId, person);
      return;
    }
    const existing = registeredByAccount.get(accountId);
    if (existing && existing.key !== person.key) {
      registeredByAccount.set(accountId, null);
      logger?.warn(
        `Productivity: Bitbucket account ${accountId} appears on both ` +
          `'${existing.key}' and '${person.key}'; it will identify neither`,
      );
    }
  };

  const isMachine = (email: string) =>
    isNotAPerson(register, email) ||
    normaliseAddress(email).endsWith(BITBUCKET_BOT_DOMAIN);

  // Accounts seen on a bot or `notPeople` address. A pull request carries no
  // address, only this id, so without it a bot merging pull requests would
  // become an engineer of its own.
  const machineAccounts = new Set<string>();

  // null marks an address seen with two different accounts.
  const accountByAddress = new Map<string, string | null>();
  for (const identity of commits) {
    if (!identity.accountId) continue;
    if (isMachine(identity.email)) {
      machineAccounts.add(identity.accountId);
      continue;
    }
    const person = resolveEngineer(register, identity.email);
    if (person) link(identity.accountId, person);

    const address = normaliseAddress(identity.email);
    const known = accountByAddress.get(address);
    if (known === undefined) accountByAddress.set(address, identity.accountId);
    else if (known !== identity.accountId) accountByAddress.set(address, null);
  }
  for (const identity of pullRequests) {
    if (!identity.accountId) continue;
    const person = byName.get(normaliseName(identity.name));
    if (person) link(identity.accountId, person);
  }

  const registered = new Map<string, Engineer>();
  const asEngineer = (person: RegisteredEngineer): Engineer => {
    const cached = registered.get(person.key);
    if (cached) return cached;
    const engineer: Engineer = {
      key: person.key,
      name: person.name,
      email: person.email,
      unregistered: false,
    };
    registered.set(person.key, engineer);
    return engineer;
  };

  const unregistered = new Map<string, Engineer>();
  const forAccount = (accountId: string): Engineer => {
    const key = accountKey(accountId);
    const cached = unregistered.get(key);
    if (cached) return cached;

    // The busiest address speaks for the account; the display name, which
    // belongs to the account rather than to one machine, names it.
    const busiest = commits
      .filter(identity => identity.accountId === accountId)
      .reduce<CommitIdentity | undefined>(
        (best, identity) =>
          !best || identity.commits > best.commits ? identity : best,
        undefined,
      );
    const displayName = pullRequests.find(
      identity => identity.accountId === accountId,
    )?.name;

    const engineer: Engineer = {
      key,
      name: displayName ?? busiest?.name ?? busiest?.email ?? key,
      email: busiest?.email,
      unregistered: true,
    };
    unregistered.set(key, engineer);
    return engineer;
  };

  /** Undefined for an ambiguous account, which identifies nobody. */
  const byAccount = (accountId: string): Engineer | undefined => {
    if (!registeredByAccount.has(accountId)) return forAccount(accountId);
    const person = registeredByAccount.get(accountId);
    return person ? asEngineer(person) : undefined;
  };

  // A registered person's link wins: an account the register names is a human.
  const excludesAccount = (accountId: string | null) =>
    Boolean(
      accountId &&
        machineAccounts.has(accountId) &&
        !registeredByAccount.get(accountId),
    );

  return {
    forCommit(email, accountId) {
      if (isNotAPerson(register, email)) return { kind: 'not-a-person' };
      const person = resolveEngineer(register, email);
      if (person) return { kind: 'engineer', engineer: asEngineer(person) };

      const address = normaliseAddress(email);
      if (address.endsWith(BITBUCKET_BOT_DOMAIN))
        return { kind: 'unattributed' };

      const account = accountId ?? accountByAddress.get(address) ?? null;
      if (excludesAccount(account)) return { kind: 'not-a-person' };
      const engineer = account ? byAccount(account) : undefined;
      return engineer
        ? { kind: 'engineer', engineer }
        : { kind: 'unattributed' };
    },

    forPullRequest(name, accountId) {
      const linked = accountId ? registeredByAccount.get(accountId) : undefined;
      if (linked) return asEngineer(linked);
      if (excludesAccount(accountId)) return undefined;

      const person = byName.get(normaliseName(name));
      if (person) return asEngineer(person);

      if (!accountId || registeredByAccount.has(accountId)) return undefined;
      return forAccount(accountId);
    },

    excludesAccount,
  };
}
