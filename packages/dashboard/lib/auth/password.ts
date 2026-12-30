import { hash as bcryptHash, compare } from "@node-rs/bcrypt";

const COST_FACTOR = 12;

/** Hashes computed at once, on Node's thread pool, which file and DNS access share. */
export const MAX_ACTIVE_HASHES = 2;
/** Hashes that may wait for one of those; a further one is refused. */
export const MAX_WAITING_HASHES = 20;

/** Too many hashes are waiting already; the caller answers "try again shortly". */
export class PasswordBusyError extends Error {
  constructor() {
    super("Too many password operations are in progress");
    this.name = "PasswordBusyError";
  }
}

let active = 0;
const waiting: Array<() => void> = [];

async function queued<T>(work: () => Promise<T>): Promise<T> {
  if (active < MAX_ACTIVE_HASHES) {
    active++;
  } else {
    if (waiting.length >= MAX_WAITING_HASHES) throw new PasswordBusyError();
    // Resolved by a finishing hash, which hands its place over.
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return queued(() => bcryptHash(password, { cost: COST_FACTOR }));
}

/** The hash of a random password nobody knows, for `verifyPassword` without an account. */
export const NO_ACCOUNT_HASH = "$2b$12$1uJ6ctQ9FQz8urbfV8qOqObYedZgsMxbSK5shfNc/3U3AoYim2VoW";

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return queued(() => compare(password, hash));
}
