/**
 * Pluggable Registry Providers & GitHub Immutable Commit Resolver (Stage 11)
 *
 * Security & Integrity Rules:
 * - GitHub references (`github:owner/repo@<ref>`) are ALWAYS resolved to a 40-char commit SHA.
 * - Floating branch refs (`main`, `master`, `HEAD`, etc.) are rejected (`E_UNPINNED_REFERENCE`)
 *   unless explicitly pinned to an exact 40-char commit SHA (or explicitly allowed for tag lookup).
 * - Downloaded zipballs are strictly checked by `extractAndVerifyArchive` before caching.
 * - Optional `GITHUB_TOKEN` is read only inside Node CLI/server (`process.env`) and never embedded
 *   in client code, lockfiles, or serialized error payloads.
 */

import { sha256BytesHex, sha256Utf8Hex } from '../stdlib/sha256.ts';
import {
  buildPackageArchiveZip,
  extractAndVerifyArchive,
  ArchiveVerificationResult,
} from './archive-validator.ts';
import type { PackageCache } from './package-cache.ts';
import type { AvailablePackageVersion, PackageRegistryMap } from './dependency-resolver.ts';
import { compareSemVer, parseSemVer, satisfiesSemVer } from './semver.ts';
import type { PackageDiagnosticCode, PackageSourceKind } from './package-types.ts';

export type ParsedPackageSpec =
  | {
      kind: 'github';
      rawSpec: string;
      packageName: string;
      owner: string;
      repo: string;
      ref: string;
    }
  | {
      kind: 'registry';
      rawSpec: string;
      packageName: string;
      constraint: string;
    };

const VALID_GITHUB_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const EXACT_SHA_REGEX = /^[0-9a-f]{40}$/i;
const FLOATING_BRANCH_REFS = new Set([
  '',
  'main',
  'master',
  'head',
  'dev',
  'develop',
  'trunk',
  'canary',
  'latest',
  'default',
]);

export function isExactCommitSha(ref: string): boolean {
  return EXACT_SHA_REGEX.test(ref.trim());
}

export function isFloatingBranchRef(ref: string): boolean {
  const clean = ref.trim().toLowerCase();
  if (FLOATING_BRANCH_REFS.has(clean)) return true;
  if (clean.startsWith('heads/') || clean.startsWith('refs/heads/')) return true;
  return false;
}

/**
 * Parses either standard registry specs (`json`, `^1.0.0`) or GitHub immutable specs
 * (`github:owner/repo@v1.2.3`, `github:owner/repo@<40-char-sha>`).
 */
export function parsePackageSpec(nameOrSpec: string, versionOrRef?: string): ParsedPackageSpec {
  const trimmed = nameOrSpec.trim();
  if (trimmed.toLowerCase().startsWith('github:')) {
    const rest = trimmed.slice('github:'.length);
    const atIdx = rest.indexOf('@');
    const repoPart = atIdx >= 0 ? rest.slice(0, atIdx) : rest;
    const inlineRef = atIdx >= 0 ? rest.slice(atIdx + 1).trim() : '';
    const ref = inlineRef || (versionOrRef || '').trim();
    const parts = repoPart.split('/').filter(Boolean);
    const owner = parts[0] || '';
    const repo = parts[1] || '';

    return {
      kind: 'github',
      rawSpec: trimmed,
      packageName: `github:${owner}/${repo}`,
      owner,
      repo,
      ref,
    };
  }

  // Also allow `toml` style value `github:owner/repo@ref` passed as version constraint
  if (versionOrRef && versionOrRef.trim().toLowerCase().startsWith('github:')) {
    const parsedFromVal = parsePackageSpec(versionOrRef.trim());
    if (parsedFromVal.kind === 'github') {
      return {
        ...parsedFromVal,
        packageName: trimmed || parsedFromVal.packageName,
      };
    }
  }

  return {
    kind: 'registry',
    rawSpec: trimmed,
    packageName: trimmed,
    constraint: (versionOrRef || '^1.0.0').trim(),
  };
}

export interface ProviderPackageResolution {
  name: string;
  version: string;
  source: PackageSourceKind;
  provider: 'official' | 'github' | 'local' | 'std';
  repository?: string;
  ref?: string;
  resolvedCommit?: string;
  archiveUrl?: string;
  integrity?: string;
  dependencies: Record<string, string>;
  requiredCapabilities: string[];
  cacheKey: string;
}

export interface ProviderResolveOutcome {
  ok: boolean;
  resolution?: ProviderPackageResolution;
  errorCode?: PackageDiagnosticCode;
  error?: string;
}

export interface RegistryProviderOptions {
  offline?: boolean;
  expectedIntegrity?: string;
  allowUnpinnedBranch?: boolean;
  fetchImpl?: typeof fetch;
  token?: string;
  resolvedAt?: string;
}

export interface PackageArchiveInstallOutcome {
  ok: boolean;
  fromCache: boolean;
  resolution?: ProviderPackageResolution;
  integrity?: string;
  extracted?: ArchiveVerificationResult;
  errorCode?: PackageDiagnosticCode;
  error?: string;
}

export interface PackageRegistryProvider {
  readonly id: string;
  supports(spec: ParsedPackageSpec): boolean;
  resolve(spec: ParsedPackageSpec, options?: RegistryProviderOptions): Promise<ProviderResolveOutcome>;
  fetchArchiveBytes(resolution: ProviderPackageResolution, options?: RegistryProviderOptions): Promise<Uint8Array>;
}

/**
 * Deterministically builds a canonical zip package archive for official catalog packages
 * so official packages participate in real archive SHA-256 verification and offline caching.
 */
export async function buildOfficialPackageArchive(
  pkgName: string,
  entry: AvailablePackageVersion
): Promise<{ bytes: Uint8Array; integrity: string }> {
  const safeName = pkgName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const caps = entry.requiredCapabilities || [];
  const depsLines = Object.entries(entry.dependencies || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k} = "${v}"`)
    .join('\n');

  const manifestToml = `[package]
name = "${pkgName}"
version = "${entry.version}"
manifest-version = "1.0.0"
source = "${entry.source}"

[dependencies]
${depsLines}

[required-capabilities]
${caps.map((c) => `${c} = true`).join('\n')}
`;

  const moduleSource =
    entry.files?.['src/lib.manifest'] ||
    `module ${safeName};\n` +
      (caps.length > 0 ? `requires [${caps.join(', ')}];\n` : '') +
      `\nexport fn package_version() -> str {\n  return "${pkgName}@${entry.version}";\n}\n`;

  const bytes = await buildPackageArchiveZip({
    'manifest.toml': manifestToml,
    'src/lib.manifest': moduleSource,
    ...(entry.files || {}),
  });

  const integrity = `sha256:${sha256BytesHex(bytes)}`;
  return { bytes, integrity };
}

/**
 * Official Manifest Registry Provider backed by `PackageRegistryMap`.
 */
export class OfficialRegistryProvider implements PackageRegistryProvider {
  public readonly id = 'official';
  private registry: PackageRegistryMap;

  constructor(registry: PackageRegistryMap) {
    this.registry = registry;
  }

  public supports(spec: ParsedPackageSpec): boolean {
    return spec.kind === 'registry';
  }

  public async resolve(spec: ParsedPackageSpec): Promise<ProviderResolveOutcome> {
    if (spec.kind !== 'registry') {
      return {
        ok: false,
        errorCode: 'E_PACKAGE_NOT_FOUND',
        error: `OfficialRegistryProvider does not handle '${spec.rawSpec}'.`,
      };
    }

    const versions = this.registry[spec.packageName.toLowerCase()] || this.registry[spec.packageName];
    if (!versions || versions.length === 0) {
      return {
        ok: false,
        errorCode: 'E_PACKAGE_NOT_FOUND',
        error: `Package '${spec.packageName}' was not found in Official Manifest Registry.`,
      };
    }

    const sorted = [...versions].sort((a, b) => {
      const sa = parseSemVer(a.version);
      const sb = parseSemVer(b.version);
      if (!sa || !sb) return 0;
      return compareSemVer(sb, sa);
    });

    const matched = sorted.find((cand) => satisfiesSemVer(cand.version, spec.constraint));
    if (!matched) {
      return {
        ok: false,
        errorCode: 'E_DEPENDENCY_CONFLICT',
        error: `No version of '${spec.packageName}' satisfies '${spec.constraint}'.`,
      };
    }

    const pkgArchive = await buildOfficialPackageArchive(spec.packageName, matched);
    return {
      ok: true,
      resolution: {
        name: spec.packageName,
        version: matched.version,
        source: matched.source,
        provider: matched.source === 'std' ? 'std' : 'official',
        integrity: pkgArchive.integrity,
        dependencies: { ...(matched.dependencies || {}) },
        requiredCapabilities: [...(matched.requiredCapabilities || [])],
        cacheKey: `${spec.packageName}@${matched.version}`,
      },
    };
  }

  public async fetchArchiveBytes(resolution: ProviderPackageResolution): Promise<Uint8Array> {
    const versions = this.registry[resolution.name.toLowerCase()] || this.registry[resolution.name] || [];
    const matched = versions.find((v) => v.version === resolution.version) || {
      version: resolution.version,
      source: resolution.source,
      dependencies: resolution.dependencies,
      requiredCapabilities: resolution.requiredCapabilities,
    };
    const pkgArchive = await buildOfficialPackageArchive(resolution.name, matched);
    return pkgArchive.bytes;
  }
}

/**
 * GitHub Package Registry Provider (`github:<owner>/<repo>@<tag-or-40char-sha>`).
 * Resolves tags via GitHub REST API to an immutable 40-character commit SHA and downloads
 * the immutable commit zipball.
 */
export class GitHubRegistryProvider implements PackageRegistryProvider {
  public readonly id = 'github';
  private readonly defaultFetch?: typeof fetch;
  private readonly defaultToken?: string;

  constructor(config?: { fetchImpl?: typeof fetch; token?: string }) {
    this.defaultFetch = config?.fetchImpl;
    this.defaultToken = config?.token;
  }

  public supports(spec: ParsedPackageSpec): boolean {
    return spec.kind === 'github';
  }

  private getFetch(options?: RegistryProviderOptions): typeof fetch | undefined {
    return options?.fetchImpl || this.defaultFetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  }

  private getNodeToken(options?: RegistryProviderOptions): string | undefined {
    if (options?.token) return options.token;
    if (this.defaultToken) return this.defaultToken;
    // Security invariant: never read GITHUB_TOKEN in browser contexts.
    if (typeof window === 'undefined' && typeof process !== 'undefined' && process.versions?.node) {
      return process.env?.GITHUB_TOKEN || undefined;
    }
    return undefined;
  }

  private buildGitHubHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Manifest-Package-Manager/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  public async resolve(
    spec: ParsedPackageSpec,
    options?: RegistryProviderOptions
  ): Promise<ProviderResolveOutcome> {
    if (spec.kind !== 'github') {
      return {
        ok: false,
        errorCode: 'E_PACKAGE_NOT_FOUND',
        error: `GitHubRegistryProvider does not support spec '${spec.rawSpec}'.`,
      };
    }

    if (!VALID_GITHUB_SEGMENT.test(spec.owner) || !VALID_GITHUB_SEGMENT.test(spec.repo)) {
      return {
        ok: false,
        errorCode: 'E_PACKAGE_NOT_FOUND',
        error: `Invalid GitHub repository coordinate '${spec.rawSpec}'. Expected github:<owner>/<repo>@<tag-or-sha>.`,
      };
    }

    if (!spec.ref) {
      return {
        ok: false,
        errorCode: 'E_UNPINNED_REFERENCE',
        error: `GitHub dependency '${spec.packageName}' requires an explicit version tag or 40-character commit SHA.`,
      };
    }

    if (isFloatingBranchRef(spec.ref) && !options?.allowUnpinnedBranch) {
      return {
        ok: false,
        errorCode: 'E_UNPINNED_REFERENCE',
        error: `Floating GitHub branch reference '@${spec.ref}' is forbidden. Pin to a release tag (e.g. @v1.0.0) or exact 40-character commit SHA.`,
      };
    }

    const repository = `${spec.owner}/${spec.repo}`;
    let resolvedCommit: string;

    if (isExactCommitSha(spec.ref)) {
      resolvedCommit = spec.ref.toLowerCase();
    } else {
      if (options?.offline) {
        return {
          ok: false,
          errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
          error: `Cannot resolve GitHub ref '${repository}@${spec.ref}' in offline mode without a pinned commit SHA in manifest.lock.`,
        };
      }

      const fetchFn = this.getFetch(options);
      if (!fetchFn) {
        return {
          ok: false,
          errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
          error: `No HTTP fetch implementation available to resolve GitHub ref '${repository}@${spec.ref}'.`,
        };
      }

      const token = this.getNodeToken(options);
      const url = `https://api.github.com/repos/${spec.owner}/${spec.repo}/commits/${encodeURIComponent(spec.ref)}`;
      const res = await fetchFn(url, { headers: this.buildGitHubHeaders(token) });
      if (!res.ok) {
        return {
          ok: false,
          errorCode: res.status === 404 ? 'E_PACKAGE_NOT_FOUND' : 'E_UNPINNED_REFERENCE',
          error: `Failed to resolve GitHub ref '${repository}@${spec.ref}' (HTTP ${res.status}).`,
        };
      }

      const json = (await res.json()) as { sha?: string };
      if (!json?.sha || !isExactCommitSha(json.sha)) {
        return {
          ok: false,
          errorCode: 'E_UNPINNED_REFERENCE',
          error: `GitHub API did not return a valid 40-character commit SHA for '${repository}@${spec.ref}'.`,
        };
      }
      resolvedCommit = json.sha.toLowerCase();
    }

    const archiveUrl = `https://api.github.com/repos/${spec.owner}/${spec.repo}/zipball/${resolvedCommit}`;
    const parsedTagVer = parseSemVer(spec.ref);
    const version = parsedTagVer
      ? `${parsedTagVer.major}.${parsedTagVer.minor}.${parsedTagVer.patch}${parsedTagVer.prerelease ? `-${parsedTagVer.prerelease}` : ''}`
      : `0.0.0+${resolvedCommit.slice(0, 12)}`;

    return {
      ok: true,
      resolution: {
        name: spec.packageName,
        version,
        source: 'github',
        provider: 'github',
        repository,
        ref: spec.ref,
        resolvedCommit,
        archiveUrl,
        dependencies: {},
        requiredCapabilities: [],
        cacheKey: `github_${spec.owner}_${spec.repo}@${resolvedCommit}`,
      },
    };
  }

  public async fetchArchiveBytes(
    resolution: ProviderPackageResolution,
    options?: RegistryProviderOptions
  ): Promise<Uint8Array> {
    if (!resolution.resolvedCommit || !isExactCommitSha(resolution.resolvedCommit)) {
      throw new Error(`Refusing unpinned GitHub archive fetch for '${resolution.name}' without 40-char commit SHA.`);
    }
    if (!resolution.archiveUrl) {
      throw new Error(`Missing archiveUrl for '${resolution.name}'.`);
    }
    const fetchFn = this.getFetch(options);
    if (!fetchFn) {
      throw new Error(`No fetch implementation available to download '${resolution.archiveUrl}'.`);
    }
    const token = this.getNodeToken(options);
    const res = await fetchFn(resolution.archiveUrl, {
      headers: this.buildGitHubHeaders(token),
    });
    if (!res.ok) {
      throw new Error(`GitHub archive download failed (${res.status}) for ${resolution.archiveUrl}`);
    }
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }
}

/**
 * Installs or reads a resolved package into `PackageCache` with strict archive validation & SHA-256 verification.
 */
export async function fetchAndVerifyPackageIntoCache(
  provider: PackageRegistryProvider,
  resolution: ProviderPackageResolution,
  cache: PackageCache,
  options?: RegistryProviderOptions
): Promise<PackageArchiveInstallOutcome> {
  const expectedIntegrity = options?.expectedIntegrity || resolution.integrity;

  // 1. Check persistent offline cache first
  const cached = await cache.get(resolution.cacheKey, expectedIntegrity);
  if (cached.hit && cached.artifact) {
    const extracted = await extractAndVerifyArchive(cached.artifact.archiveBytes, {
      expectedIntegrity: cached.artifact.integrity,
      stripCommonRootPrefix: resolution.source === 'github',
    });
    if (!extracted.ok) {
      await cache.delete(resolution.cacheKey);
      return {
        ok: false,
        fromCache: true,
        errorCode: extracted.errorCode || 'E_UNSAFE_ARCHIVE',
        error: extracted.error,
      };
    }
    return {
      ok: true,
      fromCache: true,
      resolution: {
        ...resolution,
        integrity: extracted.integrity,
        requiredCapabilities:
          cached.artifact.requiredCapabilities || resolution.requiredCapabilities,
      },
      integrity: extracted.integrity,
      extracted,
    };
  }

  if (cached.errorCode === 'E_INTEGRITY_MISMATCH') {
    if (options?.offline) {
      return {
        ok: false,
        fromCache: true,
        errorCode: 'E_INTEGRITY_MISMATCH',
        error: cached.error,
      };
    }
  }

  if (options?.offline) {
    return {
      ok: false,
      fromCache: false,
      errorCode: 'E_PACKAGE_OFFLINE_UNCACHED',
      error: cached.error || `Package '${resolution.name}@${resolution.version}' is not in offline cache.`,
    };
  }

  // 2. Fetch archive bytes from provider
  let archiveBytes: Uint8Array;
  try {
    archiveBytes = await provider.fetchArchiveBytes(resolution, options);
  } catch (err: any) {
    return {
      ok: false,
      fromCache: false,
      errorCode: 'E_PACKAGE_NOT_FOUND',
      error: err?.message || String(err),
    };
  }

  // 3. Verify integrity, reject path traversal/symlinks/zip-bombs, extract
  const extracted = await extractAndVerifyArchive(archiveBytes, {
    expectedIntegrity,
    stripCommonRootPrefix: resolution.source === 'github',
  });
  if (!extracted.ok) {
    return {
      ok: false,
      fromCache: false,
      errorCode: extracted.errorCode || 'E_UNSAFE_ARCHIVE',
      error: extracted.error,
    };
  }

  // 4. Inspect optional extracted manifest.toml for required-capabilities metadata
  const innerToml = extracted.textFiles['manifest.toml'];
  const discoveredCaps = new Set<string>(resolution.requiredCapabilities || []);
  if (innerToml) {
    const reqSecMatch = innerToml.match(/\[required-capabilities\]([\s\S]*?)(\n\[|$)/i);
    if (reqSecMatch) {
      for (const line of reqSecMatch[1].split('\n')) {
        const kv = line.trim().match(/^([a-zA-Z0-9_.-]+)\s*=\s*true$/i);
        if (kv) discoveredCaps.add(kv[1]);
      }
    }
  }

  const finalCaps = Array.from(discoveredCaps).sort();
  const cachedAt = options?.resolvedAt || new Date().toISOString();

  await cache.put({
    cacheKey: resolution.cacheKey,
    name: resolution.name,
    version: resolution.version,
    source: resolution.source,
    integrity: extracted.integrity,
    resolvedCommit: resolution.resolvedCommit,
    archiveUrl: resolution.archiveUrl,
    requiredCapabilities: finalCaps,
    cachedAt,
    archiveBytes,
  });

  return {
    ok: true,
    fromCache: false,
    resolution: {
      ...resolution,
      integrity: extracted.integrity,
      requiredCapabilities: finalCaps,
    },
    integrity: extracted.integrity,
    extracted,
  };
}

export function computeCanonicalMetadataDigest(input: string): string {
  return `sha256:${sha256Utf8Hex(input)}`;
}
