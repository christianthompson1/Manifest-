/**
 * Manifest Package System Types (Stage 11)
 * Defines expanded manifest.toml schema, lockfile v2 schema, capability policy,
 * immutable provenance tracking, and security diagnostics.
 */

export type PackageSourceKind = 'std' | 'local' | 'registry' | 'github';

export interface ManifestPackageBuildConfig {
  target?: string;
  outDir?: string;
  optimize?: boolean;
  strictCapabilities?: boolean;
}

export interface ManifestPackageConfig {
  name: string;
  namespace?: string;
  version: string;
  manifestVersion?: string;
  runtimeVersion?: string;
  description?: string;
  authors?: string[];
  license?: string;
  entry?: string;
  source?: string;
  integrity?: string;
  exports?: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  capabilities?: string[];
  capabilitiesMap?: Record<string, boolean>;
  requiredCapabilities?: string[];
  deniedCapabilities?: string[];
  providedServices?: string[];
  targets?: string[];
  build?: ManifestPackageBuildConfig;
}

export interface LockedPackage {
  version: string;
  integrity: string; // sha256:<64 hex chars>
  source: PackageSourceKind;
  provider?: 'official' | 'github' | 'local' | 'std';
  repository?: string;
  ref?: string;
  resolvedCommit?: string; // 40-char immutable commit SHA for git/github sources
  archiveUrl?: string;
  requiredCapabilities?: string[];
  resolvedAt?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface ManifestLockFile {
  lockfileVersion: number;
  packages: Record<string, LockedPackage>;
}

export interface ResolvedDependencyNode {
  name: string;
  version: string;
  source: PackageSourceKind;
  provider?: 'official' | 'github' | 'local' | 'std';
  repository?: string;
  ref?: string;
  resolvedCommit?: string;
  archiveUrl?: string;
  requiredCapabilities?: string[];
  dependencies: Record<string, string>;
  integrity: string;
  depth: number;
}

export type PackageDiagnosticCode =
  | 'E_CIRCULAR_DEPENDENCY'
  | 'E_DEPENDENCY_CONFLICT'
  | 'E_PACKAGE_NOT_FOUND'
  | 'E_INVALID_SEMVER'
  | 'E_PACKAGE_CAPABILITY_CONFLICT'
  | 'E_INTEGRITY_MISMATCH'
  | 'E_UNPINNED_REFERENCE'
  | 'E_UNSAFE_ARCHIVE'
  | 'E_PACKAGE_OFFLINE_UNCACHED';

export interface PackageResolutionResult {
  ok: boolean;
  lockfile?: ManifestLockFile;
  tree?: ResolvedDependencyNode[];
  diagnostics: Array<{
    code: PackageDiagnosticCode;
    message: string;
    package?: string;
  }>;
}

