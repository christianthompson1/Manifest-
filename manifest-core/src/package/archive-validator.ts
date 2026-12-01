/**
 * Untrusted Package Archive Validator (Stage 11)
 *
 * Security invariants:
 * 1. Computes and verifies real FIPS 180-4 SHA-256 digests (`sha256:...`).
 * 2. Rejects path traversal (`..`, leading `/`, backslash `\`, Windows drive prefixes, NUL/control bytes).
 * 3. Rejects symlink entries (`unixPermissions & 0o170000 === 0o120000`).
 * 4. Enforces bounded file counts, compressed byte limits, single-file size limits,
 *    and total uncompressed size limits to neutralize zip bombs.
 * 5. Never executes post-install scripts or package hooks; records stripped/ignored hook filenames.
 */

import JSZip from 'jszip';
import { sha256BytesHex } from '../stdlib/sha256.ts';

export interface ArchiveSecurityLimits {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxSingleFileBytes: number;
  maxFileCount: number;
}

export const DEFAULT_ARCHIVE_SECURITY_LIMITS: ArchiveSecurityLimits = {
  maxCompressedBytes: 10 * 1024 * 1024, // 10 MB
  maxUncompressedBytes: 32 * 1024 * 1024, // 32 MB
  maxSingleFileBytes: 5 * 1024 * 1024, // 5 MB
  maxFileCount: 500,
};

export interface ArchiveVerificationResult {
  ok: boolean;
  errorCode?: 'E_INTEGRITY_MISMATCH' | 'E_UNSAFE_ARCHIVE';
  error?: string;
  sha256Hex: string;
  integrity: string; // sha256:<hex>
  files: Record<string, Uint8Array>;
  textFiles: Record<string, string>;
  entryCount: number;
  totalUncompressedBytes: number;
  ignoredScripts: string[];
}

const TEXT_EXTENSIONS = [
  '.manifest',
  '.toml',
  '.lock',
  '.json',
  '.md',
  '.txt',
  '.ts',
  '.js',
  '.css',
  '.html',
  '.svg',
];

function isTextFilePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function normalizeExpectedSha256(expected: string): string {
  const trimmed = expected.trim().toLowerCase();
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

/**
 * Validates and normalizes an archive entry path.
 * Returns `{ ok: true, normalized }` or `{ ok: false, error }`.
 */
export function validateArchiveEntryPath(rawPath: string): {
  ok: boolean;
  normalized?: string;
  error?: string;
} {
  if (!rawPath || typeof rawPath !== 'string') {
    return { ok: false, error: 'Archive entry has an empty path.' };
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    return { ok: false, error: `Archive entry '${rawPath}' contains forbidden control/NUL characters.` };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, error: `Archive entry '${rawPath}' uses forbidden backslash separators.` };
  }
  if (rawPath.startsWith('/')) {
    return { ok: false, error: `Archive entry '${rawPath}' uses a forbidden absolute root path.` };
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    return { ok: false, error: `Archive entry '${rawPath}' uses a forbidden drive prefix.` };
  }

  const trimmedTrailing = rawPath.replace(/\/+$/, '');
  if (!trimmedTrailing) {
    return { ok: false, error: `Archive entry '${rawPath}' resolves to root.` };
  }

  const segments = trimmedTrailing.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      return { ok: false, error: `Archive entry '${rawPath}' attempts path traversal ('${seg}').` };
    }
    if (seg.length === 0) {
      return { ok: false, error: `Archive entry '${rawPath}' contains empty path segments.` };
    }
  }

  return { ok: true, normalized: segments.join('/') };
}

function isSymlinkZipEntry(entry: JSZip.JSZipObject): boolean {
  const unixPermissions = (entry as unknown as { unixPermissions?: number | null }).unixPermissions;
  if (typeof unixPermissions === 'number' && unixPermissions > 0) {
    // POSIX S_IFMT = 0o170000, S_IFLNK = 0o120000
    if ((unixPermissions & 0o170000) === 0o120000) {
      return true;
    }
  }
  return false;
}

function isPotentialInstallScript(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = lower.split('/').pop() || '';
  return (
    base === 'install.sh' ||
    base === 'postinstall.sh' ||
    base === 'preinstall.sh' ||
    base === 'install.js' ||
    base === 'postinstall.js' ||
    base === 'build.sh'
  );
}

/**
 * Verifies cryptographic SHA-256 integrity, enforces archive containment & zip-bomb limits,
 * rejects symlinks and path traversal, and extracts files safely without executing scripts.
 */
export async function extractAndVerifyArchive(
  zipBytes: Uint8Array,
  options?: {
    expectedIntegrity?: string;
    stripCommonRootPrefix?: boolean;
    limits?: Partial<ArchiveSecurityLimits>;
  }
): Promise<ArchiveVerificationResult> {
  const limits: ArchiveSecurityLimits = {
    ...DEFAULT_ARCHIVE_SECURITY_LIMITS,
    ...(options?.limits || {}),
  };

  if (!(zipBytes instanceof Uint8Array) || zipBytes.length === 0) {
    return {
      ok: false,
      errorCode: 'E_UNSAFE_ARCHIVE',
      error: 'Archive buffer is empty.',
      sha256Hex: '',
      integrity: '',
      files: {},
      textFiles: {},
      entryCount: 0,
      totalUncompressedBytes: 0,
      ignoredScripts: [],
    };
  }

  if (zipBytes.length > limits.maxCompressedBytes) {
    return {
      ok: false,
      errorCode: 'E_UNSAFE_ARCHIVE',
      error: `Archive compressed size (${zipBytes.length} bytes) exceeds maximum limit (${limits.maxCompressedBytes} bytes).`,
      sha256Hex: '',
      integrity: '',
      files: {},
      textFiles: {},
      entryCount: 0,
      totalUncompressedBytes: 0,
      ignoredScripts: [],
    };
  }

  const sha256Hex = sha256BytesHex(zipBytes);
  const integrity = `sha256:${sha256Hex}`;

  if (options?.expectedIntegrity) {
    const expectedHex = normalizeExpectedSha256(options.expectedIntegrity);
    if (!/^[0-9a-f]{64}$/.test(expectedHex) || sha256Hex !== expectedHex) {
      return {
        ok: false,
        errorCode: 'E_INTEGRITY_MISMATCH',
        error: `Archive SHA-256 integrity mismatch: expected ${options.expectedIntegrity}, computed ${integrity}.`,
        sha256Hex,
        integrity,
        files: {},
        textFiles: {},
        entryCount: 0,
        totalUncompressedBytes: 0,
        ignoredScripts: [],
      };
    }
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBytes);
  } catch (err: any) {
    return {
      ok: false,
      errorCode: 'E_UNSAFE_ARCHIVE',
      error: `Invalid or corrupted ZIP archive: ${err?.message || String(err)}`,
      sha256Hex,
      integrity,
      files: {},
      textFiles: {},
      entryCount: 0,
      totalUncompressedBytes: 0,
      ignoredScripts: [],
    };
  }

  const rawEntries = Object.keys(zip.files).sort();
  if (rawEntries.length > limits.maxFileCount) {
    return {
      ok: false,
      errorCode: 'E_UNSAFE_ARCHIVE',
      error: `Archive entry count (${rawEntries.length}) exceeds maximum safe limit (${limits.maxFileCount}).`,
      sha256Hex,
      integrity,
      files: {},
      textFiles: {},
      entryCount: rawEntries.length,
      totalUncompressedBytes: 0,
      ignoredScripts: [],
    };
  }

  const validatedFileEntries: Array<{ rawKey: string; normalized: string; entry: JSZip.JSZipObject }> = [];
  for (const rawKey of rawEntries) {
    const entry = zip.files[rawKey];
    if (isSymlinkZipEntry(entry)) {
      return {
        ok: false,
        errorCode: 'E_UNSAFE_ARCHIVE',
        error: `Symlink archive entry '${rawKey}' rejected for security.`,
        sha256Hex,
        integrity,
        files: {},
        textFiles: {},
        entryCount: 0,
        totalUncompressedBytes: 0,
        ignoredScripts: [],
      };
    }

    const pathCheck = validateArchiveEntryPath(rawKey);
    if (!pathCheck.ok || !pathCheck.normalized) {
      return {
        ok: false,
        errorCode: 'E_UNSAFE_ARCHIVE',
        error: pathCheck.error || `Unsafe archive entry path '${rawKey}'.`,
        sha256Hex,
        integrity,
        files: {},
        textFiles: {},
        entryCount: 0,
        totalUncompressedBytes: 0,
        ignoredScripts: [],
      };
    }

    if (!entry.dir) {
      validatedFileEntries.push({ rawKey, normalized: pathCheck.normalized, entry });
    }
  }

  // Optionally strip a single GitHub tarball root wrapper directory (e.g. "owner-repo-commitSha/...")
  let commonRootPrefix: string | null = null;
  if (options?.stripCommonRootPrefix && validatedFileEntries.length > 0) {
    const firstSegs = validatedFileEntries.map((item) => item.normalized.split('/')[0]);
    const candidate = firstSegs[0];
    if (
      candidate &&
      firstSegs.every((seg) => seg === candidate) &&
      validatedFileEntries.every((item) => item.normalized.includes('/'))
    ) {
      commonRootPrefix = `${candidate}/`;
    }
  }

  const files: Record<string, Uint8Array> = {};
  const textFiles: Record<string, string> = {};
  const ignoredScripts: string[] = [];
  let totalUncompressedBytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });

  for (const item of validatedFileEntries) {
    const finalPath =
      commonRootPrefix && item.normalized.startsWith(commonRootPrefix)
        ? item.normalized.slice(commonRootPrefix.length)
        : item.normalized;

    const bytes = await item.entry.async('uint8array');
    if (bytes.length > limits.maxSingleFileBytes) {
      return {
        ok: false,
        errorCode: 'E_UNSAFE_ARCHIVE',
        error: `Archive file '${finalPath}' (${bytes.length} bytes) exceeds per-file limit (${limits.maxSingleFileBytes} bytes).`,
        sha256Hex,
        integrity,
        files: {},
        textFiles: {},
        entryCount: 0,
        totalUncompressedBytes,
        ignoredScripts,
      };
    }

    totalUncompressedBytes += bytes.length;
    if (totalUncompressedBytes > limits.maxUncompressedBytes) {
      return {
        ok: false,
        errorCode: 'E_UNSAFE_ARCHIVE',
        error: `Archive total uncompressed size exceeds maximum safe limit (${limits.maxUncompressedBytes} bytes).`,
        sha256Hex,
        integrity,
        files: {},
        textFiles: {},
        entryCount: 0,
        totalUncompressedBytes,
        ignoredScripts,
      };
    }

    if (isPotentialInstallScript(finalPath)) {
      ignoredScripts.push(finalPath);
    }

    files[finalPath] = bytes;
    if (isTextFilePath(finalPath)) {
      textFiles[finalPath] = decoder.decode(bytes);
    }
  }

  return {
    ok: true,
    sha256Hex,
    integrity,
    files,
    textFiles,
    entryCount: Object.keys(files).length,
    totalUncompressedBytes,
    ignoredScripts,
  };
}

/**
 * Helper to create deterministic ZIP archives from file maps.
 * Used both for Official Registry packaging and test fixtures.
 */
export async function buildPackageArchiveZip(
  entries: Record<string, string | Uint8Array>,
  unixPermissionsByPath?: Record<string, number>
): Promise<Uint8Array> {
  const zip = new JSZip();
  const sortedNames = Object.keys(entries).sort();
  const fixedDate = new Date('2025-01-01T00:00:00.000Z');
  for (const name of sortedNames) {
    const perm = unixPermissionsByPath?.[name];
    zip.file(name, entries[name], {
      date: fixedDate,
      ...(typeof perm === 'number' ? { unixPermissions: perm } : {}),
    });
  }
  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    platform: 'UNIX',
  });
}
