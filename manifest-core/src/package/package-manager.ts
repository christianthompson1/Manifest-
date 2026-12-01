/**
 * Manifest Package Manager (Stage 11)
 *
 * Provides:
 * - Expanded TOML manifest serialization & parsing (`manifest.toml`)
 * - Deterministic v2 lockfile serialization & parsing (`manifest.lock`) with immutable provenance
 * - Official registry + GitHub commit-pinned resolution
 * - Persistent offline cache installation & updates (`PackageCache`)
 * - Capability escalation verification & SHA-256 integrity checks
 * - ASCII dependency tree formatting
 */

import {
  LockedPackage,
  ManifestLockFile,
  ManifestPackageConfig,
  PackageResolutionResult,
  PackageSourceKind,
} from './package-types.ts';
import {
  checkPackageCapabilityPolicy,
  DependencyResolver,
  PackageRegistryMap,
} from './dependency-resolver.ts';
import { createDefaultPackageCache, PackageCache } from './package-cache.ts';
import {
  fetchAndVerifyPackageIntoCache,
  GitHubRegistryProvider,
  isExactCommitSha,
  OfficialRegistryProvider,
  parsePackageSpec,
  ProviderPackageResolution,
} from './registry-provider.ts';

export const OFFICIAL_PACKAGE_REGISTRY: PackageRegistryMap = {
  'std-core': [
    {
      version: '1.0.0',
      source: 'std',
      dependencies: {},
      requiredCapabilities: [],
      description: 'Core assertions, primitives, and identity helpers.',
    },
    {
      version: '1.1.0',
      source: 'std',
      dependencies: {},
      requiredCapabilities: [],
      description: 'Core assertions, primitives, and identity helpers.',
    },
  ],
  'std-math': [
    {
      version: '1.0.0',
      source: 'std',
      dependencies: { 'std-core': '^1.0.0' },
      requiredCapabilities: [],
      description: 'Deterministic pure math functions (abs, min, max, sqrt, clamp).',
    },
  ],
  'std-collections': [
    {
      version: '1.0.0',
      source: 'std',
      dependencies: { 'std-core': '^1.0.0' },
      requiredCapabilities: [],
      description: 'Typed Array, Map, Set, and Stack utilities.',
    },
  ],
  json: [
    {
      version: '1.0.0',
      source: 'registry',
      dependencies: { 'std-core': '^1.0.0' },
      requiredCapabilities: [],
      description: 'Canonical JSON serialization and object builders.',
    },
    {
      version: '1.2.0',
      source: 'registry',
      dependencies: { 'std-core': '^1.0.0' },
      requiredCapabilities: [],
      description: 'Canonical JSON serialization and object builders.',
    },
  ],
  http: [
    {
      version: '0.2.0',
      source: 'registry',
      dependencies: { json: '^1.0.0' },
      requiredCapabilities: ['net'],
      description: 'HTTP client transport and request helpers (requires net capability).',
    },
  ],
  crypto: [
    {
      version: '0.1.0',
      source: 'registry',
      dependencies: { 'std-core': '^1.0.0' },
      requiredCapabilities: ['crypto'],
      description: 'Cryptographic SHA-256 digests and hashing helpers (requires crypto capability).',
    },
  ],
};

function parseTomlValue(rawVal: string): unknown {
  const trimmed = rawVal.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }
  }
  return trimmed;
}

export interface PackageAsyncOptions {
  cache?: PackageCache;
  offline?: boolean;
  fetchImpl?: typeof fetch;
  token?: string;
  registry?: PackageRegistryMap;
  allowUnpinnedBranch?: boolean;
  resolvedAt?: string;
}

export interface PackageInstallReport {
  ok: boolean;
  toml: string;
  lock?: string;
  lockfile?: ManifestLockFile;
  installed: Array<{
    name: string;
    version: string;
    source: PackageSourceKind;
    integrity: string;
    fromCache: boolean;
    resolvedCommit?: string;
    requiredCapabilities: string[];
  }>;
  diagnostics: Array<{ code: string; message: string; package?: string }>;
}

export interface DetailedVerificationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  lockfileVersion: number;
  verifiedPackages: Array<{
    name: string;
    version: string;
    source: string;
    integrity: string;
    cacheVerified: boolean;
    resolvedCommit?: string;
    requiredCapabilities: string[];
  }>;
}

export class PackageManager {
  /**
   * Generates a starter manifest.toml for a new Manifest project or package.
   */
  public static initPackage(
    name: string,
    description = 'A Manifest project',
    options?: { namespace?: string; targets?: string[] }
  ): string {
    const cleanName = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'manifest-app';
    const ns = options?.namespace || 'local';
    const targets = options?.targets || ['mvm', 'web-js'];
    return `[package]
name = "${cleanName}"
namespace = "${ns}"
version = "0.1.0"
manifest-version = "1.0.0"
runtime-version = ">=1.0.0"
description = "${description}"
authors = ["Manifest Developer <dev@manifest.lang>"]
license = "MIT"
entry = "src/main.manifest"
targets = ${JSON.stringify(targets)}

[exports]
"." = "src/main.manifest"

[dependencies]
std-core = "^1.0.0"

[capabilities]
console = true

[build]
target = "mvm"
out-dir = "build"
`;
  }

  /**
   * Parses an expanded TOML package file into ManifestPackageConfig.
   * Backward-compatible with Stage 5/6 minimal manifest.toml files.
   */
  public static parsePackageToml(toml: string): ManifestPackageConfig {
    const config: ManifestPackageConfig = {
      name: 'unnamed',
      version: '0.1.0',
      dependencies: {},
    };

    let currentSection = 'package';
    const lines = toml.split('\n');

    for (const rawLine of lines) {
      const strippedComment = rawLine.replace(/\s+#.*$/, '').trim();
      const line = strippedComment;
      if (!line || line.startsWith('#')) continue;

      const secMatch = line.match(/^\[([a-zA-Z0-9_.-]+)\]$/);
      if (secMatch) {
        currentSection = secMatch[1].toLowerCase();
        if (currentSection === 'capabilities' && !config.capabilitiesMap) {
          config.capabilitiesMap = {};
        }
        continue;
      }

      const eqIdx = line.indexOf('=');
      if (eqIdx < 0) continue;

      const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
      const val = parseTomlValue(line.slice(eqIdx + 1));

      if (currentSection === 'package') {
        if (key === 'name') config.name = String(val);
        else if (key === 'namespace') config.namespace = String(val);
        else if (key === 'version') config.version = String(val);
        else if (key === 'manifest-version' || key === 'manifestversion') config.manifestVersion = String(val);
        else if (key === 'runtime-version' || key === 'runtimeversion') config.runtimeVersion = String(val);
        else if (key === 'description') config.description = String(val);
        else if (key === 'license') config.license = String(val);
        else if (key === 'entry') config.entry = String(val);
        else if (key === 'source') config.source = String(val);
        else if (key === 'integrity') config.integrity = String(val);
        else if (key === 'authors' && Array.isArray(val)) config.authors = val.map(String);
        else if (key === 'targets' && Array.isArray(val)) config.targets = val.map(String);
        else if ((key === 'required-capabilities' || key === 'requiredcapabilities') && Array.isArray(val)) {
          config.requiredCapabilities = val.map(String);
        } else if ((key === 'denied-capabilities' || key === 'denies') && Array.isArray(val)) {
          config.deniedCapabilities = val.map(String);
        } else if ((key === 'provided-services' || key === 'provides') && Array.isArray(val)) {
          config.providedServices = val.map(String);
        }
      } else if (currentSection === 'exports') {
        if (!config.exports) config.exports = {};
        config.exports[key] = String(val);
      } else if (currentSection === 'dependencies') {
        config.dependencies[key] = String(val);
      } else if (currentSection === 'dev-dependencies' || currentSection === 'devdependencies') {
        if (!config.devDependencies) config.devDependencies = {};
        config.devDependencies[key] = String(val);
      } else if (currentSection === 'optional-dependencies' || currentSection === 'optionaldependencies') {
        if (!config.optionalDependencies) config.optionalDependencies = {};
        config.optionalDependencies[key] = String(val);
      } else if (currentSection === 'targets') {
        if (!config.targets) config.targets = [];
        if (val === true && !config.targets.includes(key)) {
          config.targets.push(key);
        }
      } else if (currentSection === 'capabilities') {
        if (!config.capabilitiesMap) config.capabilitiesMap = {};
        if (!config.capabilities) config.capabilities = [];
        if (!config.deniedCapabilities) config.deniedCapabilities = [];
        if (val === true) {
          config.capabilitiesMap[key] = true;
          if (!config.capabilities.includes(key)) config.capabilities.push(key);
        } else if (val === false) {
          config.capabilitiesMap[key] = false;
          if (!config.deniedCapabilities.includes(key)) config.deniedCapabilities.push(key);
        }
      } else if (currentSection === 'required-capabilities' || currentSection === 'requiredcapabilities') {
        if (!config.requiredCapabilities) config.requiredCapabilities = [];
        if (key === 'allow' && Array.isArray(val)) {
          for (const cap of val.map(String)) {
            if (!config.requiredCapabilities.includes(cap)) config.requiredCapabilities.push(cap);
          }
        } else if (val === true && !config.requiredCapabilities.includes(key)) {
          config.requiredCapabilities.push(key);
        }
      } else if (currentSection === 'denied-capabilities' || currentSection === 'deniedcapabilities') {
        if (!config.deniedCapabilities) config.deniedCapabilities = [];
        if (key === 'deny' && Array.isArray(val)) {
          for (const cap of val.map(String)) {
            if (!config.deniedCapabilities.includes(cap)) config.deniedCapabilities.push(cap);
          }
        } else if (val === true && !config.deniedCapabilities.includes(key)) {
          config.deniedCapabilities.push(key);
        }
      } else if (currentSection === 'provided-services' || currentSection === 'providedservices') {
        if (!config.providedServices) config.providedServices = [];
        if (key === 'services' && Array.isArray(val)) {
          for (const svc of val.map(String)) {
            if (!config.providedServices.includes(svc)) config.providedServices.push(svc);
          }
        } else if (val === true && !config.providedServices.includes(key)) {
          config.providedServices.push(key);
        }
      } else if (currentSection === 'build') {
        if (!config.build) config.build = {};
        if (key === 'target') config.build.target = String(val);
        else if (key === 'out-dir' || key === 'outdir') config.build.outDir = String(val);
        else if (key === 'optimize') config.build.optimize = Boolean(val);
        else if (key === 'strict-capabilities' || key === 'strictcapabilities') {
          config.build.strictCapabilities = Boolean(val);
        }
      }
    }

    return config;
  }

  /**
   * Serializes a ManifestPackageConfig back to clean deterministic TOML format.
   */
  public static serializePackageToml(config: ManifestPackageConfig): string {
    const lines: string[] = ['[package]'];
    lines.push(`name = "${config.name}"`);
    if (config.namespace) lines.push(`namespace = "${config.namespace}"`);
    lines.push(`version = "${config.version}"`);
    if (config.manifestVersion) lines.push(`manifest-version = "${config.manifestVersion}"`);
    if (config.runtimeVersion) lines.push(`runtime-version = "${config.runtimeVersion}"`);
    if (config.description) lines.push(`description = "${config.description}"`);
    if (config.authors && config.authors.length > 0) {
      lines.push(`authors = ${JSON.stringify(config.authors)}`);
    }
    if (config.license) lines.push(`license = "${config.license}"`);
    if (config.entry) lines.push(`entry = "${config.entry}"`);
    if (config.source) lines.push(`source = "${config.source}"`);
    if (config.integrity) lines.push(`integrity = "${config.integrity}"`);
    if (config.targets && config.targets.length > 0) {
      lines.push(`targets = ${JSON.stringify(config.targets)}`);
    }

    if (config.exports && Object.keys(config.exports).length > 0) {
      lines.push('');
      lines.push('[exports]');
      for (const expKey of Object.keys(config.exports).sort()) {
        const quotedKey = /^[a-zA-Z0-9_-]+$/.test(expKey) ? expKey : `"${expKey}"`;
        lines.push(`${quotedKey} = "${config.exports[expKey]}"`);
      }
    }

    lines.push('');
    lines.push('[dependencies]');
    for (const dep of Object.keys(config.dependencies).sort()) {
      const quotedKey = /^[a-zA-Z0-9_-]+$/.test(dep) ? dep : `"${dep}"`;
      lines.push(`${quotedKey} = "${config.dependencies[dep]}"`);
    }

    if (config.devDependencies && Object.keys(config.devDependencies).length > 0) {
      lines.push('');
      lines.push('[dev-dependencies]');
      for (const dep of Object.keys(config.devDependencies).sort()) {
        const quotedKey = /^[a-zA-Z0-9_-]+$/.test(dep) ? dep : `"${dep}"`;
        lines.push(`${quotedKey} = "${config.devDependencies[dep]}"`);
      }
    }

    if (config.optionalDependencies && Object.keys(config.optionalDependencies).length > 0) {
      lines.push('');
      lines.push('[optional-dependencies]');
      for (const dep of Object.keys(config.optionalDependencies).sort()) {
        const quotedKey = /^[a-zA-Z0-9_-]+$/.test(dep) ? dep : `"${dep}"`;
        lines.push(`${quotedKey} = "${config.optionalDependencies[dep]}"`);
      }
    }

    const capEntries = new Map<string, boolean>();
    if (config.capabilitiesMap) {
      for (const [k, v] of Object.entries(config.capabilitiesMap)) {
        capEntries.set(k, v);
      }
    } else if (config.capabilities) {
      for (const c of config.capabilities) capEntries.set(c, true);
    }
    if (config.deniedCapabilities) {
      for (const d of config.deniedCapabilities) capEntries.set(d, false);
    }

    if (capEntries.size > 0) {
      lines.push('');
      lines.push('[capabilities]');
      for (const cap of Array.from(capEntries.keys()).sort()) {
        lines.push(`${cap} = ${capEntries.get(cap) ? 'true' : 'false'}`);
      }
    }

    if (config.requiredCapabilities && config.requiredCapabilities.length > 0) {
      lines.push('');
      lines.push('[required-capabilities]');
      for (const cap of [...config.requiredCapabilities].sort()) {
        lines.push(`${cap} = true`);
      }
    }

    if (config.providedServices && config.providedServices.length > 0) {
      lines.push('');
      lines.push('[provided-services]');
      for (const svc of [...config.providedServices].sort()) {
        lines.push(`${svc} = true`);
      }
    }

    if (config.build) {
      lines.push('');
      lines.push('[build]');
      if (config.build.target) lines.push(`target = "${config.build.target}"`);
      if (config.build.outDir) lines.push(`out-dir = "${config.build.outDir}"`);
      if (typeof config.build.optimize === 'boolean') lines.push(`optimize = ${config.build.optimize}`);
      if (typeof config.build.strictCapabilities === 'boolean') {
        lines.push(`strict-capabilities = ${config.build.strictCapabilities}`);
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Serializes a lockfile deterministically to JSON format.
   */
  public static serializeLockfile(lock: ManifestLockFile): string {
    const sortedPackages: ManifestLockFile['packages'] = {};
    for (const k of Object.keys(lock.packages || {}).sort()) {
      sortedPackages[k] = lock.packages[k];
    }
    return JSON.stringify(
      {
        lockfileVersion: lock.lockfileVersion || 2,
        packages: sortedPackages,
      },
      null,
      2
    ) + '\n';
  }

  /**
   * Parses a lockfile (supports v1 and v2).
   */
  public static parseLockfile(content: string): ManifestLockFile {
    const parsed = JSON.parse(content) as ManifestLockFile;
    return {
      lockfileVersion: parsed.lockfileVersion || 1,
      packages: parsed.packages || {},
    };
  }

  /**
   * Synchronously adds/updates an official registry dependency in manifest.toml and resolves manifest.lock.
   */
  public static addDependency(
    tomlContent: string,
    pkgName: string,
    versionConstraint = '^1.0.0',
    registry: PackageRegistryMap = OFFICIAL_PACKAGE_REGISTRY
  ): { ok: boolean; toml: string; lock?: string; result: PackageResolutionResult } {
    const config = this.parsePackageToml(tomlContent);
    config.dependencies[pkgName] = versionConstraint;

    const result = DependencyResolver.resolve(config, registry);
    if (!result.ok || !result.lockfile) {
      return { ok: false, toml: tomlContent, result };
    }

    const updatedToml = this.serializePackageToml(config);
    const updatedLock = this.serializeLockfile(result.lockfile);
    return { ok: true, toml: updatedToml, lock: updatedLock, result };
  }

  /**
   * Removes a dependency from manifest.toml and re-resolves manifest.lock.
   */
  public static removeDependency(
    tomlContent: string,
    pkgName: string,
    registry: PackageRegistryMap = OFFICIAL_PACKAGE_REGISTRY
  ): { ok: boolean; toml: string; lock?: string; result: PackageResolutionResult } {
    const config = this.parsePackageToml(tomlContent);
    delete config.dependencies[pkgName];

    // Re-resolve remaining official registry deps synchronously (preserve GitHub deps in lockfile via async sync if mixed)
    const remainingRegistryOnly: ManifestPackageConfig = {
      ...config,
      dependencies: Object.fromEntries(
        Object.entries(config.dependencies).filter(([k, v]) => !k.startsWith('github:') && !String(v).startsWith('github:'))
      ),
    };

    const result = DependencyResolver.resolve(remainingRegistryOnly, registry);
    if (!result.ok || !result.lockfile) {
      return { ok: false, toml: tomlContent, result };
    }

    const updatedToml = this.serializePackageToml(config);
    const updatedLock = this.serializeLockfile(result.lockfile);
    return { ok: true, toml: updatedToml, lock: updatedLock, result };
  }

  /**
   * Validates package configuration, capability policy, and lockfile SHA-256 integrity.
   */
  public static verifyPackage(
    tomlContent: string,
    lockContent?: string,
    registry: PackageRegistryMap = OFFICIAL_PACKAGE_REGISTRY
  ): { ok: boolean; errors: string[] } {
    const errors: string[] = [];
    let config: ManifestPackageConfig;
    try {
      config = this.parsePackageToml(tomlContent);
    } catch (err: any) {
      return { ok: false, errors: [`Malformed manifest.toml: ${err.message}`] };
    }

    if (!config.name || config.name === 'unnamed') {
      errors.push('Package is missing a valid [package] name');
    }
    if (!config.version) {
      errors.push('Package is missing a valid [package] version');
    }

    // Separate registry-backed dependencies vs github-backed dependencies
    const registryDeps: Record<string, string> = {};
    const githubDeps: Array<{ key: string; spec: string }> = [];
    for (const [depKey, depVal] of Object.entries(config.dependencies)) {
      if (depKey.startsWith('github:') || String(depVal).startsWith('github:')) {
        githubDeps.push({ key: depKey, spec: String(depVal).startsWith('github:') ? String(depVal) : `${depKey}@${depVal}` });
      } else {
        registryDeps[depKey] = depVal;
      }
    }

    const resolution = DependencyResolver.resolve({ ...config, dependencies: registryDeps }, registry);
    if (!resolution.ok) {
      for (const diag of resolution.diagnostics) {
        errors.push(`[${diag.code}] ${diag.message}`);
      }
    }

    if (lockContent) {
      try {
        const lock = this.parseLockfile(lockContent);
        const sha256Pattern = /^sha256:[0-9a-f]{64}$/i;
        for (const [depName, locked] of Object.entries(lock.packages)) {
          if (!locked.integrity || !sha256Pattern.test(locked.integrity)) {
            errors.push(`[E_INTEGRITY_MISMATCH] Invalid SHA-256 integrity checksum for locked package '${depName}'`);
          }
          if (locked.source === 'github') {
            if (!locked.resolvedCommit || !isExactCommitSha(locked.resolvedCommit)) {
              errors.push(`[E_UNPINNED_REFERENCE] Locked GitHub package '${depName}' is missing an immutable 40-char commit SHA.`);
            }
          }
          if (locked.requiredCapabilities && locked.requiredCapabilities.length > 0) {
            const capErr = checkPackageCapabilityPolicy(config, depName, locked.requiredCapabilities);
            if (capErr) {
              errors.push(`[E_PACKAGE_CAPABILITY_CONFLICT] ${capErr}`);
            }
          }
        }
        // Ensure all direct dependencies appear in lockfile
        for (const directDep of Object.keys(config.dependencies)) {
          if (!lock.packages[directDep]) {
            errors.push(`Direct dependency '${directDep}' is missing from manifest.lock`);
          }
        }
      } catch (err: any) {
        errors.push(`Invalid manifest.lock format: ${err.message}`);
      }
    } else if (githubDeps.length > 0) {
      errors.push('GitHub dependencies require a pinned manifest.lock with resolved commit SHAs.');
    }

    return { ok: errors.length === 0, errors };
  }

  /**
   * Stage 11 async dependency add supporting BOTH official registry deps AND `github:owner/repo@tag-or-sha`.
   */
  public static async addDependencyAsync(
    tomlContent: string,
    pkgOrSpec: string,
    constraintOrRef = '^1.0.0',
    options?: PackageAsyncOptions
  ): Promise<PackageInstallReport> {
    const config = this.parsePackageToml(tomlContent);
    const parsed = parsePackageSpec(pkgOrSpec, constraintOrRef);

    if (parsed.kind === 'github') {
      config.dependencies[parsed.packageName] = parsed.ref
        ? (isExactCommitSha(parsed.ref) ? parsed.ref : parsed.ref)
        : constraintOrRef;
    } else {
      config.dependencies[parsed.packageName] = parsed.constraint;
    }

    const updatedToml = this.serializePackageToml(config);
    const installRes = await this.installDependencies(updatedToml, undefined, options);
    if (!installRes.ok) {
      return {
        ...installRes,
        toml: tomlContent,
      };
    }
    return installRes;
  }

  /**
   * Resolves all dependencies (official + GitHub), enforces capability conflict/escalation checks,
   * verifies zip archive safety & SHA-256 digests, populates offline PackageCache, and outputs lockfile v2.
   */
  public static async installDependencies(
    tomlContent: string,
    existingLockContent?: string,
    options?: PackageAsyncOptions
  ): Promise<PackageInstallReport> {
    const config = this.parsePackageToml(tomlContent);
    const registry = options?.registry || OFFICIAL_PACKAGE_REGISTRY;
    const cache = options?.cache || createDefaultPackageCache();
    const officialProvider = new OfficialRegistryProvider(registry);
    const githubProvider = new GitHubRegistryProvider({
      fetchImpl: options?.fetchImpl,
      token: options?.token,
    });
    const resolvedAt = options?.resolvedAt || new Date().toISOString();
    const existingLock = existingLockContent ? this.parseLockfile(existingLockContent) : undefined;

    const diagnostics: PackageInstallReport['diagnostics'] = [];
    const lockedMap: Record<string, LockedPackage> = {};
    const installed: PackageInstallReport['installed'] = [];

    // 1. Resolve official registry deps (direct + transitive) via DependencyResolver
    const officialDepsOnly: Record<string, string> = {};
    const githubSpecs: Array<{ key: string; spec: ReturnType<typeof parsePackageSpec> }> = [];

    for (const [key, val] of Object.entries(config.dependencies)) {
      const parsed = parsePackageSpec(key, val);
      if (parsed.kind === 'github') {
        githubSpecs.push({ key, spec: parsed });
      } else {
        officialDepsOnly[key] = val;
      }
    }

    if (Object.keys(officialDepsOnly).length > 0) {
      const syncRes = DependencyResolver.resolve(
        { ...config, dependencies: officialDepsOnly },
        registry,
        { resolvedAt, lockfileVersion: 2 }
      );
      if (!syncRes.ok || !syncRes.tree) {
        return {
          ok: false,
          toml: tomlContent,
          installed: [],
          diagnostics: syncRes.diagnostics,
        };
      }

      for (const node of syncRes.tree) {
        const resObj: ProviderPackageResolution = {
          name: node.name,
          version: node.version,
          source: node.source,
          provider: node.source === 'std' ? 'std' : 'official',
          dependencies: node.dependencies,
          requiredCapabilities: node.requiredCapabilities || [],
          cacheKey: `${node.name}@${node.version}`,
        };

        const lockedBefore = existingLock?.packages?.[node.name];
        const expectedIntegrity =
          lockedBefore && lockedBefore.version === node.version ? lockedBefore.integrity : undefined;

        const cacheOutcome = await fetchAndVerifyPackageIntoCache(officialProvider, resObj, cache, {
          offline: options?.offline,
          expectedIntegrity,
          resolvedAt,
        });

        if (!cacheOutcome.ok || !cacheOutcome.integrity) {
          diagnostics.push({
            code: cacheOutcome.errorCode || 'E_INTEGRITY_MISMATCH',
            message: cacheOutcome.error || `Failed verifying archive for '${node.name}'.`,
            package: node.name,
          });
          return { ok: false, toml: tomlContent, installed: [], diagnostics };
        }

        const capErr = checkPackageCapabilityPolicy(
          config,
          node.name,
          cacheOutcome.resolution?.requiredCapabilities || []
        );
        if (capErr) {
          diagnostics.push({
            code: 'E_PACKAGE_CAPABILITY_CONFLICT',
            message: capErr,
            package: node.name,
          });
          return { ok: false, toml: tomlContent, installed: [], diagnostics };
        }

        const reqCaps = cacheOutcome.resolution?.requiredCapabilities || [];
        lockedMap[node.name] = {
          version: node.version,
          integrity: cacheOutcome.integrity,
          source: node.source,
          provider: node.source === 'std' ? 'std' : 'official',
          requiredCapabilities: reqCaps,
          resolvedAt,
          dependencies: node.dependencies,
        };
        installed.push({
          name: node.name,
          version: node.version,
          source: node.source,
          integrity: cacheOutcome.integrity,
          fromCache: cacheOutcome.fromCache,
          requiredCapabilities: reqCaps,
        });
      }
    }

    // 2. Resolve & verify GitHub dependencies
    for (const { key, spec } of githubSpecs) {
      if (spec.kind !== 'github') continue;

      const lockedExisting = existingLock?.packages?.[key];
      let resolution: ProviderPackageResolution | undefined;

      if (options?.offline && lockedExisting?.resolvedCommit && isExactCommitSha(lockedExisting.resolvedCommit)) {
        // Offline pinned lockfile path: resolve directly using locked immutable SHA + cache
        resolution = {
          name: key,
          version: lockedExisting.version,
          source: 'github',
          provider: 'github',
          repository: lockedExisting.repository || `${spec.owner}/${spec.repo}`,
          ref: lockedExisting.ref || spec.ref,
          resolvedCommit: lockedExisting.resolvedCommit,
          archiveUrl:
            lockedExisting.archiveUrl ||
            `https://api.github.com/repos/${spec.owner}/${spec.repo}/zipball/${lockedExisting.resolvedCommit}`,
          integrity: lockedExisting.integrity,
          dependencies: lockedExisting.dependencies || {},
          requiredCapabilities: lockedExisting.requiredCapabilities || [],
          cacheKey: `github_${spec.owner}_${spec.repo}@${lockedExisting.resolvedCommit}`,
        };
      } else {
        const resOutcome = await githubProvider.resolve(spec, {
          offline: options?.offline,
          allowUnpinnedBranch: options?.allowUnpinnedBranch,
          fetchImpl: options?.fetchImpl,
          token: options?.token,
        });
        if (!resOutcome.ok || !resOutcome.resolution) {
          diagnostics.push({
            code: resOutcome.errorCode || 'E_PACKAGE_NOT_FOUND',
            message: resOutcome.error || `Failed resolving GitHub package '${key}'.`,
            package: key,
          });
          return { ok: false, toml: tomlContent, installed: [], diagnostics };
        }
        resolution = { ...resOutcome.resolution, name: key };
      }

      const expectedIntegrity =
        lockedExisting && lockedExisting.resolvedCommit === resolution.resolvedCommit
          ? lockedExisting.integrity
          : undefined;

      const installOutcome = await fetchAndVerifyPackageIntoCache(githubProvider, resolution, cache, {
        offline: options?.offline,
        expectedIntegrity,
        fetchImpl: options?.fetchImpl,
        token: options?.token,
        resolvedAt,
      });

      if (!installOutcome.ok || !installOutcome.integrity || !installOutcome.resolution) {
        diagnostics.push({
          code: installOutcome.errorCode || 'E_UNSAFE_ARCHIVE',
          message: installOutcome.error || `Failed archive verification for '${key}'.`,
          package: key,
        });
        return { ok: false, toml: tomlContent, installed: [], diagnostics };
      }

      const reqCaps = installOutcome.resolution.requiredCapabilities || [];
      const capErr = checkPackageCapabilityPolicy(config, key, reqCaps);
      if (capErr) {
        diagnostics.push({
          code: 'E_PACKAGE_CAPABILITY_CONFLICT',
          message: capErr,
          package: key,
        });
        return { ok: false, toml: tomlContent, installed: [], diagnostics };
      }

      lockedMap[key] = {
        version: installOutcome.resolution.version,
        integrity: installOutcome.integrity,
        source: 'github',
        provider: 'github',
        repository: installOutcome.resolution.repository,
        ref: installOutcome.resolution.ref,
        resolvedCommit: installOutcome.resolution.resolvedCommit,
        archiveUrl: installOutcome.resolution.archiveUrl,
        requiredCapabilities: reqCaps,
        resolvedAt,
        dependencies: installOutcome.resolution.dependencies,
      };
      installed.push({
        name: key,
        version: installOutcome.resolution.version,
        source: 'github',
        integrity: installOutcome.integrity,
        fromCache: installOutcome.fromCache,
        resolvedCommit: installOutcome.resolution.resolvedCommit,
        requiredCapabilities: reqCaps,
      });
    }

    const sortedPackages: Record<string, LockedPackage> = {};
    for (const k of Object.keys(lockedMap).sort()) {
      sortedPackages[k] = lockedMap[k];
    }

    const lockfile: ManifestLockFile = {
      lockfileVersion: 2,
      packages: sortedPackages,
    };

    return {
      ok: true,
      toml: this.serializePackageToml(config),
      lock: this.serializeLockfile(lockfile),
      lockfile,
      installed,
      diagnostics,
    };
  }

  /**
   * Re-resolves dependencies (or a single package) cleanly and refreshes manifest.lock & cache.
   */
  public static async updateDependencies(
    tomlContent: string,
    existingLockContent?: string,
    targetPkg?: string,
    options?: PackageAsyncOptions
  ): Promise<PackageInstallReport> {
    if (!targetPkg) {
      return this.installDependencies(tomlContent, undefined, options);
    }
    const existingLock = existingLockContent ? this.parseLockfile(existingLockContent) : undefined;
    if (existingLock?.packages?.[targetPkg]) {
      delete existingLock.packages[targetPkg];
    }
    return this.installDependencies(
      tomlContent,
      existingLock ? this.serializeLockfile(existingLock) : undefined,
      options
    );
  }

  /**
   * Async comprehensive package verification combining `verifyPackage` + offline `PackageCache`
   * byte-level SHA-256 checks.
   */
  public static async verifyPackageDetailed(
    tomlContent: string,
    lockContent?: string,
    options?: PackageAsyncOptions & { strictCache?: boolean }
  ): Promise<DetailedVerificationReport> {
    const base = this.verifyPackage(tomlContent, lockContent, options?.registry || OFFICIAL_PACKAGE_REGISTRY);
    const errors = [...base.errors];
    const warnings: string[] = [];
    const verifiedPackages: DetailedVerificationReport['verifiedPackages'] = [];

    if (!lockContent) {
      return {
        ok: errors.length === 0,
        errors,
        warnings,
        lockfileVersion: 0,
        verifiedPackages,
      };
    }

    let lock: ManifestLockFile;
    try {
      lock = this.parseLockfile(lockContent);
    } catch {
      return {
        ok: false,
        errors,
        warnings,
        lockfileVersion: 0,
        verifiedPackages,
      };
    }

    const cache = options?.cache || createDefaultPackageCache();
    for (const pkgName of Object.keys(lock.packages).sort()) {
      const locked = lock.packages[pkgName];
      const cacheKey =
        locked.source === 'github' && locked.repository && locked.resolvedCommit
          ? `github_${locked.repository.replace('/', '_')}@${locked.resolvedCommit}`
          : `${pkgName}@${locked.version}`;

      const lookup = await cache.get(cacheKey, locked.integrity);
      if (lookup.errorCode === 'E_INTEGRITY_MISMATCH') {
        errors.push(`[E_INTEGRITY_MISMATCH] ${lookup.error}`);
      } else if (!lookup.hit) {
        if (options?.strictCache) {
          errors.push(`[E_PACKAGE_OFFLINE_UNCACHED] Package '${pkgName}@${locked.version}' is not cached locally.`);
        } else {
          warnings.push(`Package '${pkgName}@${locked.version}' not yet downloaded to local cache.`);
        }
      }

      verifiedPackages.push({
        name: pkgName,
        version: locked.version,
        source: locked.source,
        integrity: locked.integrity,
        cacheVerified: lookup.hit,
        resolvedCommit: locked.resolvedCommit,
        requiredCapabilities: locked.requiredCapabilities || [],
      });
    }

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      lockfileVersion: lock.lockfileVersion,
      verifiedPackages,
    };
  }

  /**
   * Formats a deterministic ASCII dependency graph tree with capabilities and lockfile provenance.
   */
  public static formatDependencyTree(
    tomlContent: string,
    lockContent?: string,
    registry: PackageRegistryMap = OFFICIAL_PACKAGE_REGISTRY
  ): string {
    const config = this.parsePackageToml(tomlContent);
    const lock = lockContent ? this.parseLockfile(lockContent) : undefined;
    const lines: string[] = [`${config.name}@${config.version}`];

    const visited = new Set<string>();
    const renderChildren = (deps: Record<string, string>, prefix: string) => {
      const names = Object.keys(deps).sort();
      names.forEach((name, idx) => {
        const isLast = idx === names.length - 1;
        const connector = isLast ? '└── ' : '├── ';
        const childPrefix = prefix + (isLast ? '    ' : '│   ');

        const locked = lock?.packages?.[name];
        const regEntries = registry[name.toLowerCase()] || registry[name];
        const ver = locked?.version || regEntries?.[0]?.version || deps[name];
        const source = locked?.source || regEntries?.[0]?.source || 'unknown';
        const caps = locked?.requiredCapabilities || regEntries?.[0]?.requiredCapabilities || [];
        const commitSuffix = locked?.resolvedCommit ? ` commit:${locked.resolvedCommit.slice(0, 12)}` : '';
        const capBadge = caps.length > 0 ? ` [caps: ${caps.join(', ')}]` : ' [pure]';
        const shaSuffix = locked?.integrity ? ` (${locked.integrity.slice(0, 19)}...)` : '';

        if (visited.has(name)) {
          lines.push(`${prefix}${connector}${name}@${ver} (${source}) (*)`);
          return;
        }
        visited.add(name);
        lines.push(`${prefix}${connector}${name}@${ver} [${source}]${commitSuffix}${capBadge}${shaSuffix}`);

        const childDeps = locked?.dependencies || regEntries?.[0]?.dependencies || {};
        if (Object.keys(childDeps).length > 0) {
          renderChildren(childDeps, childPrefix);
        }
      });
    };

    if (Object.keys(config.dependencies).length === 0) {
      lines.push('└── (no dependencies)');
    } else {
      renderChildren(config.dependencies, '');
    }

    return lines.join('\n');
  }
}

