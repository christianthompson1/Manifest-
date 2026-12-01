/**
 * Manifest Persistent Offline Package Cache (Stage 11)
 *
 * Dual-environment implementation sharing one cache contract:
 * - Browser Studio: IndexedDB via `idb-keyval`
 * - Node CLI / Server: Local filesystem (`$MANIFEST_CACHE_DIR` or `~/.manifest/cache`)
 * - Isolated Test/Headless fallback: In-memory Map cache
 *
 * Every read re-computes FIPS 180-4 SHA-256 over stored archive bytes and rejects
 * corrupted or tampered cache entries cleanly (`E_INTEGRITY_MISMATCH`).
 */

import { get as idbGet, set as idbSet, del as idbDel, keys as idbKeys, clear as idbClear, createStore } from 'idb-keyval';
import { sha256BytesHex } from '../stdlib/sha256.ts';
import type { PackageSourceKind } from './package-types.ts';

export interface CachedPackageArtifact {
  cacheKey: string;
  name: string;
  version: string;
  source: PackageSourceKind;
  integrity: string; // sha256:<64 hex>
  resolvedCommit?: string;
  archiveUrl?: string;
  requiredCapabilities?: string[];
  cachedAt: string;
  archiveBytes: Uint8Array;
}

export interface CachedPackageSummary {
  cacheKey: string;
  name: string;
  version: string;
  source: PackageSourceKind;
  integrity: string;
  resolvedCommit?: string;
  byteLength: number;
  cachedAt: string;
}

export interface CacheLookupResult {
  hit: boolean;
  artifact?: CachedPackageArtifact;
  errorCode?: 'E_PACKAGE_OFFLINE_UNCACHED' | 'E_INTEGRITY_MISMATCH';
  error?: string;
}

export interface PackageCache {
  readonly backendName: 'indexeddb' | 'filesystem' | 'memory';
  getLocation(): string;
  get(cacheKey: string, expectedIntegrity?: string): Promise<CacheLookupResult>;
  put(artifact: CachedPackageArtifact): Promise<void>;
  list(): Promise<CachedPackageSummary[]>;
  delete(cacheKey: string): Promise<boolean>;
  clean(): Promise<number>;
}

/**
 * Validates and encodes a cache key into a safe, traversal-proof identifier.
 */
export function sanitizeCacheKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || trimmed.startsWith('/') || /[\x00-\x1f]/.test(trimmed)) {
    throw new Error(`Unsafe package cache key rejected: '${rawKey}'`);
  }
  return trimmed.replace(/[^a-zA-Z0-9._:@-]/g, '_');
}

function normalizeIntegrity(val: string): string {
  const lower = val.trim().toLowerCase();
  return lower.startsWith('sha256:') ? lower : `sha256:${lower}`;
}

function verifyStoredArtifactIntegrity(
  artifact: CachedPackageArtifact,
  expectedIntegrity?: string
): { ok: boolean; error?: string } {
  const actualIntegrity = `sha256:${sha256BytesHex(artifact.archiveBytes)}`;
  const recordedIntegrity = normalizeIntegrity(artifact.integrity || '');

  if (actualIntegrity !== recordedIntegrity) {
    return {
      ok: false,
      error: `Cached archive '${artifact.cacheKey}' failed SHA-256 self-check (recorded ${recordedIntegrity}, actual ${actualIntegrity}).`,
    };
  }
  if (expectedIntegrity) {
    const normalizedExpected = normalizeIntegrity(expectedIntegrity);
    if (actualIntegrity !== normalizedExpected) {
      return {
        ok: false,
        error: `Cached archive '${artifact.cacheKey}' does not match locked integrity ${normalizedExpected} (actual ${actualIntegrity}).`,
      };
    }
  }
  return { ok: true };
}

/**
 * In-memory package cache (deterministic fallback & unit test backend).
 */
export class MemoryPackageCache implements PackageCache {
  public readonly backendName = 'memory' as const;
  private store = new Map<string, CachedPackageArtifact>();

  public getLocation(): string {
    return 'memory://manifest-package-cache';
  }

  public async get(cacheKey: string, expectedIntegrity?: string): Promise<CacheLookupResult> {
    const safeKey = sanitizeCacheKey(cacheKey);
    const entry = this.store.get(safeKey);
    if (!entry) {
      return {
        hit: false,
        errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
        error: `Package '${cacheKey}' is not present in offline cache.`,
      };
    }
    const check = verifyStoredArtifactIntegrity(entry, expectedIntegrity);
    if (!check.ok) {
      this.store.delete(safeKey);
      return {
        hit: false,
        errorCode: 'E_INTEGRITY_MISMATCH',
        error: check.error,
      };
    }
    return { hit: true, artifact: { ...entry, archiveBytes: new Uint8Array(entry.archiveBytes) } };
  }

  public async put(artifact: CachedPackageArtifact): Promise<void> {
    const safeKey = sanitizeCacheKey(artifact.cacheKey);
    const computed = `sha256:${sha256BytesHex(artifact.archiveBytes)}`;
    const declared = normalizeIntegrity(artifact.integrity || computed);
    if (computed !== declared) {
      throw new Error(`Refusing to cache '${artifact.cacheKey}': SHA-256 mismatch (${declared} != ${computed}).`);
    }
    this.store.set(safeKey, {
      ...artifact,
      integrity: computed,
      archiveBytes: new Uint8Array(artifact.archiveBytes),
    });
  }

  public async list(): Promise<CachedPackageSummary[]> {
    return Array.from(this.store.values())
      .map((a) => ({
        cacheKey: a.cacheKey,
        name: a.name,
        version: a.version,
        source: a.source,
        integrity: a.integrity,
        resolvedCommit: a.resolvedCommit,
        byteLength: a.archiveBytes.length,
        cachedAt: a.cachedAt,
      }))
      .sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
  }

  public async delete(cacheKey: string): Promise<boolean> {
    const safeKey = sanitizeCacheKey(cacheKey);
    return this.store.delete(safeKey);
  }

  public async clean(): Promise<number> {
    const count = this.store.size;
    this.store.clear();
    return count;
  }
}

interface StoredIdbRecord {
  cacheKey: string;
  name: string;
  version: string;
  source: PackageSourceKind;
  integrity: string;
  resolvedCommit?: string;
  archiveUrl?: string;
  requiredCapabilities?: string[];
  cachedAt: string;
  archiveBytes: Uint8Array;
}

/**
 * Browser IndexedDB persistent package cache powered by `idb-keyval`.
 */
export class IndexedDbPackageCache implements PackageCache {
  public readonly backendName = 'indexeddb' as const;
  private readonly storeName = 'manifest-package-cache-v2';
  private readonly idbStore = createStore('manifest-studio-packages', 'archives-v2');

  public getLocation(): string {
    return `indexeddb://${this.storeName}`;
  }

  public async get(cacheKey: string, expectedIntegrity?: string): Promise<CacheLookupResult> {
    const safeKey = sanitizeCacheKey(cacheKey);
    try {
      const record = await idbGet<StoredIdbRecord>(safeKey, this.idbStore);
      if (!record || !record.archiveBytes) {
        return {
          hit: false,
          errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
          error: `Package '${cacheKey}' is not cached in IndexedDB.`,
        };
      }
      const bytes = record.archiveBytes instanceof Uint8Array
        ? record.archiveBytes
        : new Uint8Array(record.archiveBytes);
      const artifact: CachedPackageArtifact = { ...record, archiveBytes: bytes };
      const check = verifyStoredArtifactIntegrity(artifact, expectedIntegrity);
      if (!check.ok) {
        await idbDel(safeKey, this.idbStore);
        return {
          hit: false,
          errorCode: 'E_INTEGRITY_MISMATCH',
          error: check.error,
        };
      }
      return { hit: true, artifact };
    } catch (err: any) {
      return {
        hit: false,
        errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
        error: `IndexedDB cache lookup failed for '${cacheKey}': ${err?.message || String(err)}`,
      };
    }
  }

  public async put(artifact: CachedPackageArtifact): Promise<void> {
    const safeKey = sanitizeCacheKey(artifact.cacheKey);
    const computed = `sha256:${sha256BytesHex(artifact.archiveBytes)}`;
    const declared = normalizeIntegrity(artifact.integrity || computed);
    if (computed !== declared) {
      throw new Error(`Refusing to cache '${artifact.cacheKey}': SHA-256 mismatch.`);
    }
    const record: StoredIdbRecord = {
      cacheKey: artifact.cacheKey,
      name: artifact.name,
      version: artifact.version,
      source: artifact.source,
      integrity: computed,
      resolvedCommit: artifact.resolvedCommit,
      archiveUrl: artifact.archiveUrl,
      requiredCapabilities: artifact.requiredCapabilities,
      cachedAt: artifact.cachedAt,
      archiveBytes: new Uint8Array(artifact.archiveBytes),
    };
    await idbSet(safeKey, record, this.idbStore);
  }

  public async list(): Promise<CachedPackageSummary[]> {
    const allKeys = await idbKeys(this.idbStore);
    const out: CachedPackageSummary[] = [];
    for (const k of allKeys) {
      const rec = await idbGet<StoredIdbRecord>(k, this.idbStore);
      if (rec) {
        const bytes = rec.archiveBytes instanceof Uint8Array ? rec.archiveBytes : new Uint8Array(rec.archiveBytes || []);
        out.push({
          cacheKey: rec.cacheKey,
          name: rec.name,
          version: rec.version,
          source: rec.source,
          integrity: rec.integrity,
          resolvedCommit: rec.resolvedCommit,
          byteLength: bytes.length,
          cachedAt: rec.cachedAt,
        });
      }
    }
    return out.sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
  }

  public async delete(cacheKey: string): Promise<boolean> {
    const safeKey = sanitizeCacheKey(cacheKey);
    const existing = await idbGet(safeKey, this.idbStore);
    if (!existing) return false;
    await idbDel(safeKey, this.idbStore);
    return true;
  }

  public async clean(): Promise<number> {
    const existing = await idbKeys(this.idbStore);
    await idbClear(this.idbStore);
    return existing.length;
  }
}

/**
 * Node.js local filesystem package cache (`$MANIFEST_CACHE_DIR` or `~/.manifest/cache`).
 * Uses dynamic Node imports so browser builds never bundle `node:fs`.
 */
export class FilesystemPackageCache implements PackageCache {
  public readonly backendName = 'filesystem' as const;
  private customDir?: string;
  private resolvedDir?: string;

  constructor(customDir?: string) {
    this.customDir = customDir;
  }

  private async getCacheDir(): Promise<string> {
    if (this.resolvedDir) return this.resolvedDir;
    const path = await import('node:path');
    const os = await import('node:os');
    const base =
      this.customDir ||
      (typeof process !== 'undefined' && process.env?.MANIFEST_CACHE_DIR) ||
      path.join(os.homedir(), '.manifest', 'cache');
    this.resolvedDir = path.resolve(base, 'packages');
    return this.resolvedDir;
  }

  public getLocation(): string {
    if (this.resolvedDir) return this.resolvedDir;
    if (this.customDir) return this.customDir;
    if (typeof process !== 'undefined' && process.env?.MANIFEST_CACHE_DIR) {
      return process.env.MANIFEST_CACHE_DIR;
    }
    return '~/.manifest/cache/packages';
  }

  public async get(cacheKey: string, expectedIntegrity?: string): Promise<CacheLookupResult> {
    const safeKey = sanitizeCacheKey(cacheKey);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = await this.getCacheDir();
    const metaPath = path.join(dir, `${safeKey}.meta.json`);
    const zipPath = path.join(dir, `${safeKey}.zip`);

    if (!fs.existsSync(metaPath) || !fs.existsSync(zipPath)) {
      return {
        hit: false,
        errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
        error: `Package '${cacheKey}' not found in local cache (${dir}).`,
      };
    }

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Omit<CachedPackageArtifact, 'archiveBytes'>;
      const bytes = new Uint8Array(fs.readFileSync(zipPath));
      const artifact: CachedPackageArtifact = { ...meta, archiveBytes: bytes };
      const check = verifyStoredArtifactIntegrity(artifact, expectedIntegrity);
      if (!check.ok) {
        try {
          fs.unlinkSync(metaPath);
          fs.unlinkSync(zipPath);
        } catch {
          // ignore cleanup failure
        }
        return {
          hit: false,
          errorCode: 'E_INTEGRITY_MISMATCH',
          error: check.error,
        };
      }
      return { hit: true, artifact };
    } catch (err: any) {
      return {
        hit: false,
        errorCode: 'E_INTEGRITY_MISMATCH',
        error: `Failed to read cached artifact '${cacheKey}': ${err?.message || String(err)}`,
      };
    }
  }

  public async put(artifact: CachedPackageArtifact): Promise<void> {
    const safeKey = sanitizeCacheKey(artifact.cacheKey);
    const computed = `sha256:${sha256BytesHex(artifact.archiveBytes)}`;
    const declared = normalizeIntegrity(artifact.integrity || computed);
    if (computed !== declared) {
      throw new Error(`Refusing to cache '${artifact.cacheKey}': SHA-256 mismatch.`);
    }

    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = await this.getCacheDir();
    fs.mkdirSync(dir, { recursive: true });

    const metaPath = path.join(dir, `${safeKey}.meta.json`);
    const zipPath = path.join(dir, `${safeKey}.zip`);
    const { archiveBytes: _ignore, ...metaOnly } = artifact;
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ...metaOnly, integrity: computed }, null, 2) + '\n',
      'utf-8'
    );
    fs.writeFileSync(zipPath, artifact.archiveBytes);
  }

  public async list(): Promise<CachedPackageSummary[]> {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = await this.getCacheDir();
    if (!fs.existsSync(dir)) return [];

    const out: CachedPackageSummary[] = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.meta.json')) continue;
      try {
        const metaPath = path.join(dir, entry);
        const safeKey = entry.slice(0, -'.meta.json'.length);
        const zipPath = path.join(dir, `${safeKey}.zip`);
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Omit<CachedPackageArtifact, 'archiveBytes'>;
        const statSize = fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 0;
        out.push({
          cacheKey: meta.cacheKey,
          name: meta.name,
          version: meta.version,
          source: meta.source,
          integrity: meta.integrity,
          resolvedCommit: meta.resolvedCommit,
          byteLength: statSize,
          cachedAt: meta.cachedAt,
        });
      } catch {
        // skip corrupted meta entries in list
      }
    }
    return out.sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
  }

  public async delete(cacheKey: string): Promise<boolean> {
    const safeKey = sanitizeCacheKey(cacheKey);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = await this.getCacheDir();
    const metaPath = path.join(dir, `${safeKey}.meta.json`);
    const zipPath = path.join(dir, `${safeKey}.zip`);
    let removed = false;
    for (const p of [metaPath, zipPath]) {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed = true;
      }
    }
    return removed;
  }

  public async clean(): Promise<number> {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = await this.getCacheDir();
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith('.meta.json')) count++;
      if (entry.endsWith('.meta.json') || entry.endsWith('.zip')) {
        fs.unlinkSync(path.join(dir, entry));
      }
    }
    return count;
  }
}

/**
 * Selects the appropriate persistent cache backend for the current runtime.
 */
export function createDefaultPackageCache(customNodeDir?: string): PackageCache {
  if (!customNodeDir && typeof indexedDB !== 'undefined' && typeof window !== 'undefined') {
    return new IndexedDbPackageCache();
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    return new FilesystemPackageCache(customNodeDir);
  }
  return new MemoryPackageCache();
}
