/**
 * Manifest Dependency Resolver (Stage 11)
 *
 * Implements:
 * - Semantic version constraint resolution
 * - Transitive dependency graph walking (sorted deterministically)
 * - Circular dependency cycle detection (E_CIRCULAR_DEPENDENCY)
 * - Version conflict detection (E_DEPENDENCY_CONFLICT)
 * - Capability escalation & denial enforcement (E_PACKAGE_CAPABILITY_CONFLICT)
 * - Deterministic v2 lockfile generation (manifest.lock) with FIPS 180-4 SHA-256 integrity
 */

import {
  ManifestLockFile,
  ManifestPackageConfig,
  PackageResolutionResult,
  PackageSourceKind,
  ResolvedDependencyNode,
} from './package-types.ts';
import { satisfiesSemVer, parseSemVer, compareSemVer } from './semver.ts';
import { sha256Utf8Hex } from '../stdlib/sha256.ts';

export interface AvailablePackageVersion {
  version: string;
  source: PackageSourceKind;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  requiredCapabilities?: string[];
  description?: string;
  repository?: string;
  ref?: string;
  resolvedCommit?: string;
  archiveUrl?: string;
  integrity?: string;
  files?: Record<string, string>;
}

export type PackageRegistryMap = Record<string, AvailablePackageVersion[]>;

export function computeRealSha256Integrity(payload: string): string {
  return `sha256:${sha256Utf8Hex(payload)}`;
}

function capabilitySatisfied(grantedList: string[], requiredCap: string): boolean {
  if (grantedList.includes(requiredCap)) return true;
  if (requiredCap === 'fs.read' || requiredCap === 'fs.write') {
    return grantedList.includes('fs');
  }
  return false;
}

function capabilityExplicitlyDenied(deniedList: string[], requiredCap: string): boolean {
  if (deniedList.includes(requiredCap)) return true;
  if ((requiredCap === 'fs.read' || requiredCap === 'fs.write') && deniedList.includes('fs')) {
    return true;
  }
  if (requiredCap === 'fs' && (deniedList.includes('fs.read') || deniedList.includes('fs.write'))) {
    return true;
  }
  return false;
}

export function checkPackageCapabilityPolicy(
  config: ManifestPackageConfig,
  pkgName: string,
  requiredCaps: string[] = []
): string | null {
  if (requiredCaps.length === 0) return null;

  const deniedSet = new Set<string>(config.deniedCapabilities || []);
  const grantedSet = new Set<string>(config.capabilities || config.requiredCapabilities || []);

  if (config.capabilitiesMap) {
    for (const [cap, enabled] of Object.entries(config.capabilitiesMap)) {
      if (enabled === true) {
        grantedSet.add(cap);
      } else if (enabled === false) {
        deniedSet.add(cap);
      }
    }
  }

  const deniedList = Array.from(deniedSet);
  const grantedList = Array.from(grantedSet);
  const hasExplicitCapabilitiesSection =
    config.capabilitiesMap !== undefined ||
    (Array.isArray(config.capabilities) && config.capabilities.length > 0) ||
    Boolean(config.build?.strictCapabilities);

  for (const cap of requiredCaps) {
    if (capabilityExplicitlyDenied(deniedList, cap)) {
      return `Package '${pkgName}' requires capability '${cap}', which is explicitly denied in manifest.toml.`;
    }
    if (hasExplicitCapabilitiesSection && !capabilitySatisfied(grantedList, cap)) {
      return `Package '${pkgName}' requires capability '${cap}', which is not permitted in root manifest.toml [capabilities].`;
    }
  }

  return null;
}

export class DependencyResolver {
  public static resolve(
    config: ManifestPackageConfig,
    registry: PackageRegistryMap,
    options?: {
      resolvedAt?: string;
      lockfileVersion?: number;
      includeOptional?: boolean;
    }
  ): PackageResolutionResult {
    const diagnostics: PackageResolutionResult['diagnostics'] = [];
    const unsortedLocked: ManifestLockFile['packages'] = {};
    const tree: ResolvedDependencyNode[] = [];
    const selectedVersions: Map<string, string> = new Map();
    const resolvedAt = options?.resolvedAt || '1970-01-01T00:00:00.000Z';

    const resolveNode = (
      pkgName: string,
      constraint: string,
      path: string[],
      depth: number
    ): boolean => {
      // 1. Cycle detection
      if (path.includes(pkgName)) {
        const cycle = [...path, pkgName].join(' -> ');
        diagnostics.push({
          code: 'E_CIRCULAR_DEPENDENCY',
          message: `Circular dependency detected: ${cycle}`,
          package: pkgName,
        });
        return false;
      }

      // Check if already selected in this tree
      if (selectedVersions.has(pkgName)) {
        const existingVer = selectedVersions.get(pkgName)!;
        if (!satisfiesSemVer(existingVer, constraint)) {
          diagnostics.push({
            code: 'E_DEPENDENCY_CONFLICT',
            message: `Version conflict for package '${pkgName}': already resolved to ${existingVer}, but required with constraint '${constraint}'`,
            package: pkgName,
          });
          return false;
        }
        return true;
      }

      // 2. Lookup available versions
      const versions = registry[pkgName.toLowerCase()] || registry[pkgName];
      if (!versions || versions.length === 0) {
        diagnostics.push({
          code: 'E_PACKAGE_NOT_FOUND',
          message: `Package '${pkgName}' was not found in registered package sources`,
          package: pkgName,
        });
        return false;
      }

      // 3. Find highest version satisfying constraint
      const sorted = [...versions].sort((a, b) => {
        const sa = parseSemVer(a.version);
        const sb = parseSemVer(b.version);
        if (!sa || !sb) return 0;
        return compareSemVer(sb, sa); // descending
      });

      const matched = sorted.find((cand) => satisfiesSemVer(cand.version, constraint));
      if (!matched) {
        diagnostics.push({
          code: 'E_DEPENDENCY_CONFLICT',
          message: `No available version of '${pkgName}' satisfies constraint '${constraint}' (available: ${versions.map((v) => v.version).join(', ')})`,
          package: pkgName,
        });
        return false;
      }

      // 4. Capability conflict / escalation verification
      const requiredCaps = [...(matched.requiredCapabilities || [])].sort();
      const capError = checkPackageCapabilityPolicy(config, pkgName, requiredCaps);
      if (capError) {
        diagnostics.push({
          code: 'E_PACKAGE_CAPABILITY_CONFLICT',
          message: capError,
          package: pkgName,
        });
        return false;
      }

      selectedVersions.set(pkgName, matched.version);
      const subDeps = matched.dependencies || {};
      const canonicalDescriptor = JSON.stringify({
        name: pkgName,
        version: matched.version,
        source: matched.source,
        dependencies: Object.keys(subDeps)
          .sort()
          .reduce<Record<string, string>>((acc, k) => {
            acc[k] = subDeps[k];
            return acc;
          }, {}),
        requiredCapabilities: requiredCaps,
        resolvedCommit: matched.resolvedCommit || null,
        files: matched.files || null,
      });
      const integrity = matched.integrity || computeRealSha256Integrity(canonicalDescriptor);
      const provider =
        matched.source === 'std'
          ? 'std'
          : matched.source === 'github'
            ? 'github'
            : matched.source === 'local'
              ? 'local'
              : 'official';

      unsortedLocked[pkgName] = {
        version: matched.version,
        integrity,
        source: matched.source,
        provider,
        ...(matched.repository ? { repository: matched.repository } : {}),
        ...(matched.ref ? { ref: matched.ref } : {}),
        ...(matched.resolvedCommit ? { resolvedCommit: matched.resolvedCommit } : {}),
        ...(matched.archiveUrl ? { archiveUrl: matched.archiveUrl } : {}),
        requiredCapabilities: requiredCaps,
        resolvedAt,
        dependencies: subDeps,
      };

      tree.push({
        name: pkgName,
        version: matched.version,
        source: matched.source,
        provider,
        repository: matched.repository,
        ref: matched.ref,
        resolvedCommit: matched.resolvedCommit,
        archiveUrl: matched.archiveUrl,
        requiredCapabilities: requiredCaps,
        dependencies: subDeps,
        integrity,
        depth,
      });

      // 5. Recurse deterministically into child dependencies
      const nextPath = [...path, pkgName];
      for (const depName of Object.keys(subDeps).sort()) {
        const ok = resolveNode(depName, subDeps[depName], nextPath, depth + 1);
        if (!ok) return false;
      }

      return true;
    };

    // Resolve direct dependencies deterministically
    const directDeps = Object.keys(config.dependencies || {}).sort();
    for (const pkgName of directDeps) {
      const ok = resolveNode(pkgName, config.dependencies[pkgName], [config.name || 'root'], 0);
      if (!ok) {
        return {
          ok: false,
          diagnostics,
        };
      }
    }

    if (options?.includeOptional && config.optionalDependencies) {
      for (const optPkg of Object.keys(config.optionalDependencies).sort()) {
        resolveNode(optPkg, config.optionalDependencies[optPkg], [config.name || 'root'], 0);
      }
    }

    // Sort lockfile package keys deterministically
    const sortedPackages: ManifestLockFile['packages'] = {};
    for (const key of Object.keys(unsortedLocked).sort()) {
      sortedPackages[key] = unsortedLocked[key];
    }

    return {
      ok: true,
      diagnostics,
      tree,
      lockfile: {
        lockfileVersion: options?.lockfileVersion ?? 2,
        packages: sortedPackages,
      },
    };
  }
}

