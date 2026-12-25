import { handlePattern } from '../bsky/oauth';
import { importMasterKey } from '../crypto/vault';

/** Single tenant (README D1). Every row is still keyed by owner. */
export const OWNER_ID = 'owner';
/** Scope of every stored ref and budget. Bluesky is one network, not many servers. */
export const NETWORK = 'bsky.app';

export interface OwnerConfig {
  /** Bootstrap owner handles from the OWNER_ACTORS secret, `me.bsky.social`, lowercase. */
  readonly ownerHandles: ReadonlySet<string>;
  readonly masterKey: CryptoKey;
  readonly uiOrigin: string;
  readonly allowHttpLoopback: boolean;
}

/**
 * Parses OWNER_ACTORS: handles separated by commas or whitespace, an optional
 * leading `@`. Invalid entries are dropped. Callers treat an empty set as
 * "not configured".
 */
export function parseOwnerHandles(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(/[\s,]+/)) {
    const h = part.trim().toLowerCase().replace(/^@/, '');
    if (handlePattern.test(h)) out.add(h);
  }
  return out;
}

/** Reads owner config from the environment, or null if it isn't set up. */
export async function readOwnerConfig(env: Env): Promise<OwnerConfig | null> {
  const ownerHandles = parseOwnerHandles(env.OWNER_ACTORS);
  if (ownerHandles.size === 0 || !env.TOKEN_MASTER_KEY) return null;
  let masterKey: CryptoKey;
  try {
    masterKey = await importMasterKey(env.TOKEN_MASTER_KEY);
  } catch {
    return null;
  }
  return {
    ownerHandles,
    masterKey,
    uiOrigin: env.OWNER_UI_ORIGIN,
    allowHttpLoopback: env.ALLOW_HTTP_LOOPBACK === 'true',
  };
}
