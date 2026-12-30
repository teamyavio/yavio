import { createHmac } from "node:crypto";
import type { Database } from "@yavio/db/client";
import { apiKeys } from "@yavio/db/schema";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { LruCache } from "./lru-cache.js";

export interface ResolvedKey {
  projectId: string;
  workspaceId: string;
}

interface CachedKey extends ResolvedKey {
  /** When a rotated key stops working; null while the key has no end. */
  revokedAt: Date | null;
}

const CACHE_TTL_MS = 60_000; // 60 seconds
const CACHE_MAX_SIZE = 10_000;

export class ApiKeyResolver {
  private readonly cache: LruCache<CachedKey | null>;

  constructor(
    private readonly db: Database,
    private readonly hashSecret: string,
  ) {
    this.cache = new LruCache(CACHE_MAX_SIZE, CACHE_TTL_MS);
  }

  /** Hash a raw API key to match the stored `key_hash` column. */
  hashKey(rawKey: string): string {
    return createHmac("sha256", this.hashSecret).update(rawKey).digest("hex");
  }

  /**
   * Resolve a raw API key to its project/workspace.
   * Returns `null` if the key is invalid or revoked. A rotated key works until
   * its grace period ends, which is a `revoked_at` in the future.
   */
  async resolve(rawKey: string): Promise<ResolvedKey | null> {
    const hash = this.hashKey(rawKey);

    const cached = this.cache.get(hash);
    if (cached !== undefined) return usable(cached);

    const rows = await this.db
      .select({
        projectId: apiKeys.projectId,
        workspaceId: apiKeys.workspaceId,
        id: apiKeys.id,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.keyHash, hash),
          or(isNull(apiKeys.revokedAt), gt(apiKeys.revokedAt, new Date())),
        ),
      )
      .limit(1);

    if (rows.length === 0) {
      this.cache.set(hash, null);
      return null;
    }

    const key: CachedKey = {
      projectId: rows[0].projectId,
      workspaceId: rows[0].workspaceId,
      revokedAt: rows[0].revokedAt,
    };

    this.cache.set(hash, key);

    // Fire-and-forget lastUsedAt update
    this.db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, rows[0].id))
      .then(() => {})
      .catch(() => {});

    return usable(key);
  }

  clearCache(): void {
    this.cache.clear();
  }
}

/** The project of a key, unless its grace period ended while it was cached. */
function usable(key: CachedKey | null): ResolvedKey | null {
  if (!key || (key.revokedAt && key.revokedAt <= new Date())) return null;
  return { projectId: key.projectId, workspaceId: key.workspaceId };
}
