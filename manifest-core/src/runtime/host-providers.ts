import { sha256Utf8Hex } from '../stdlib/sha256.ts';
import type { SemanticDiagnostic } from '../semantics/types.ts';

export type HostValueTag = 'void' | 'i64' | 'f64' | 'bool' | 'str' | 'any';

export interface HostTypedValue {
  tag: Exclude<HostValueTag, 'any'>;
  value: string;
}

export interface HostArgContract {
  name: string;
  type: HostValueTag;
  required?: boolean;
}

export interface HostFunctionContract {
  symbol: string;
  aliases: string[];
  providerId: string;
  capability: string;
  minArity: number;
  maxArity: number;
  params: HostArgContract[];
  returnType: Exclude<HostValueTag, 'any'>;
  hasReturn: boolean;
  deterministic: boolean;
  offlineAvailable: boolean;
  description: string;
}

export interface HostProviderDescriptor {
  id: string;
  displayName: string;
  capability: string;
  functions: HostFunctionContract[];
  deterministic: boolean;
  offlineAvailable: boolean;
  maxCallsPerRun: number;
  maxPayloadBytes: number;
  securityRestrictions: string[];
}

export interface HostProviderUsageStats {
  callsByProvider: Record<string, number>;
  bytesByProvider: Record<string, number>;
}

export interface HostExecutionContext {
  moduleName?: string;
  moduleRequires?: string[];
  moduleProvides?: string[];
  moduleDenies?: string[];
  grantedCapabilities: Iterable<string>;
  virtualFiles: Record<string, string>;
  stdout: string[];
  onConsoleLog?: (line: string) => void;
  networkHandler?: (url: string) => string;
  dbHandler?: (query: string) => string;
  fixedTimestampMs?: number;
  usage?: HostProviderUsageStats;
  maxCallsOverride?: Record<string, number>;
  maxBytesOverride?: Record<string, number>;
}

export type HostProviderErrorCode =
  | 'E_MVM_CAPABILITY_DENIED'
  | 'E_MVM_PROVIDER_UNAVAILABLE'
  | 'E_MVM_HOST_ARG_TYPE'
  | 'E_MVM_TYPE_ERROR'
  | 'E_MVM_HOST_RETURN_TYPE'
  | 'E_MVM_HOST_QUOTA'
  | 'E_MVM_HOST_UNSAFE_PATH'
  | 'E_MVM_HOST_ERROR';

export interface HostProviderResult {
  ok: boolean;
  tag: Exclude<HostValueTag, 'any'>;
  value: string;
  errorCode?: HostProviderErrorCode;
  error?: string;
}

export const AUTHORITATIVE_CAPABILITIES = new Set<string>([
  'pure',
  'console',
  'time',
  'fs',
  'fs.read',
  'fs.write',
  'net',
  'net.get',
  'net.post',
  'net.http',
  'db',
  'db.read',
  'db.write',
  'db.query',
  'crypto',
  'crypto.hash',
  'env',
  'process',
  'ui',
  'state',
  'token',
  'event',
]);

export function isValidCapabilityName(cap: string): boolean {
  if (!cap || typeof cap !== 'string') return false;
  return cap.split('.').every((seg) => /^[a-z0-9_]+$/.test(seg));
}

export function isKnownCapability(cap: string): boolean {
  return isValidCapabilityName(cap) && AUTHORITATIVE_CAPABILITIES.has(cap);
}

/**
 * Authoritative hierarchical capability matcher:
 * - Unknown/malformed capabilities never match (fail-closed).
 * - Exact match is permitted (`fs.read` covers `fs.read`).
 * - Parent capability covers dot-delimited child capabilities (`fs` covers `fs.read` and `fs.write`).
 * - Child capability NEVER escalates to parent (`fs.read` does NOT cover `fs`).
 * - Sibling capabilities NEVER cross-grant (`fs.read` does NOT cover `fs.write`).
 * - Partial identifier prefixes NEVER match (`fs_extra` does NOT cover `fs`).
 */
export function capabilityCovers(heldOrDeclared: string, required: string): boolean {
  if (!heldOrDeclared || !required) return false;
  if (heldOrDeclared === '*') return true;
  if (!isValidCapabilityName(heldOrDeclared) || !isValidCapabilityName(required)) {
    return false;
  }
  if (!isKnownCapability(heldOrDeclared) || !isKnownCapability(required)) {
    return false;
  }
  if (heldOrDeclared === required) return true;
  return required.startsWith(`${heldOrDeclared}.`);
}

export function capabilityOverlaps(a: string, b: string): boolean {
  return capabilityCovers(a, b) || capabilityCovers(b, a);
}

export const AUTHORITATIVE_HOST_PROVIDERS: readonly HostProviderDescriptor[] = [
  {
    id: 'console',
    displayName: 'Console Output Provider',
    capability: 'console',
    deterministic: true,
    offlineAvailable: true,
    maxCallsPerRun: 10_000,
    maxPayloadBytes: 1_048_576,
    securityRestrictions: [
      'Captures UTF-8 stdout lines in bounded run buffer; denied if module declares denies [console] or omits console when other capabilities are required.',
    ],
    functions: [
      {
        symbol: 'console.print',
        aliases: ['console.print', 'print', 'println', 'std::io::print', 'std::io::println'],
        providerId: 'console',
        capability: 'console',
        minArity: 1,
        maxArity: 32,
        params: [{ name: 'value', type: 'any', required: true }],
        returnType: 'void',
        hasReturn: false,
        deterministic: true,
        offlineAvailable: true,
        description: 'Writes formatted values to host stdout.',
      },
    ],
  },
  {
    id: 'time',
    displayName: 'Clock & Timestamp Provider',
    capability: 'time',
    deterministic: false,
    offlineAvailable: true,
    maxCallsPerRun: 10_000,
    maxPayloadBytes: 65_536,
    securityRestrictions: [
      'Non-deterministic wall clock unless host configures fixedTimestampMs for deterministic replay.',
    ],
    functions: [
      {
        symbol: 'time.now',
        aliases: ['time.now', 'std::time::now', 'std::time::now_ms'],
        providerId: 'time',
        capability: 'time',
        minArity: 0,
        maxArity: 0,
        params: [],
        returnType: 'i64',
        hasReturn: true,
        deterministic: false,
        offlineAvailable: true,
        description: 'Returns Unix epoch timestamp in milliseconds as i64.',
      },
    ],
  },
  {
    id: 'fs',
    displayName: 'Sandboxed Virtual Filesystem Provider',
    capability: 'fs',
    deterministic: true,
    offlineAvailable: true,
    maxCallsPerRun: 5_000,
    maxPayloadBytes: 4_194_304,
    securityRestrictions: [
      'Restricted to sandboxed workspace VFS; rejects empty paths, NUL bytes, drive prefixes, leading slashes escaping workspace, and `..` path traversal.',
      'Separate fine-grained capabilities: `fs.read` for read/exists and `fs.write` for write.',
    ],
    functions: [
      {
        symbol: 'fs.read_text',
        aliases: ['fs.read_text', 'std::fs::read_text'],
        providerId: 'fs',
        capability: 'fs.read',
        minArity: 1,
        maxArity: 1,
        params: [{ name: 'path', type: 'str', required: true }],
        returnType: 'str',
        hasReturn: true,
        deterministic: true,
        offlineAvailable: true,
        description: 'Reads UTF-8 text from an allowed workspace VFS path.',
      },
      {
        symbol: 'fs.write_text',
        aliases: ['fs.write_text', 'std::fs::write_text'],
        providerId: 'fs',
        capability: 'fs.write',
        minArity: 2,
        maxArity: 2,
        params: [
          { name: 'path', type: 'str', required: true },
          { name: 'contents', type: 'str', required: true },
        ],
        returnType: 'bool',
        hasReturn: true,
        deterministic: true,
        offlineAvailable: true,
        description: 'Writes UTF-8 text to an allowed workspace VFS path.',
      },
      {
        symbol: 'fs.exists',
        aliases: ['fs.exists', 'std::fs::exists'],
        providerId: 'fs',
        capability: 'fs.read',
        minArity: 1,
        maxArity: 1,
        params: [{ name: 'path', type: 'str', required: true }],
        returnType: 'bool',
        hasReturn: true,
        deterministic: true,
        offlineAvailable: true,
        description: 'Checks whether a workspace VFS path exists.',
      },
    ],
  },
  {
    id: 'net',
    displayName: 'HTTP Client Provider',
    capability: 'net',
    deterministic: false,
    offlineAvailable: false,
    maxCallsPerRun: 256,
    maxPayloadBytes: 1_048_576,
    securityRestrictions: [
      'Requires explicit host networkHandler and `net` permission; fails closed in offline/sandboxed mode.',
    ],
    functions: [
      {
        symbol: 'net.get',
        aliases: ['net.get', 'std::net::get', 'fetch'],
        providerId: 'net',
        capability: 'net',
        minArity: 1,
        maxArity: 1,
        params: [{ name: 'url', type: 'str', required: true }],
        returnType: 'str',
        hasReturn: true,
        deterministic: false,
        offlineAvailable: false,
        description: 'Performs synchronous HTTP GET via explicit host network adapter.',
      },
    ],
  },
  {
    id: 'db',
    displayName: 'Structured Database Provider',
    capability: 'db',
    deterministic: false,
    offlineAvailable: false,
    maxCallsPerRun: 1_000,
    maxPayloadBytes: 1_048_576,
    securityRestrictions: [
      'Requires explicit host dbHandler; returns E_MVM_PROVIDER_UNAVAILABLE rather than empty mock data when unconfigured.',
    ],
    functions: [
      {
        symbol: 'db.query',
        aliases: ['db.query', 'std::db::query'],
        providerId: 'db',
        capability: 'db',
        minArity: 1,
        maxArity: 1,
        params: [{ name: 'query', type: 'str', required: true }],
        returnType: 'str',
        hasReturn: true,
        deterministic: false,
        offlineAvailable: false,
        description: 'Executes a query against an explicitly configured host database adapter.',
      },
    ],
  },
  {
    id: 'crypto',
    displayName: 'Cryptographic Primitives Provider',
    capability: 'crypto',
    deterministic: true,
    offlineAvailable: true,
    maxCallsPerRun: 10_000,
    maxPayloadBytes: 4_194_304,
    securityRestrictions: [
      'Implements deterministic FIPS 180-4 SHA-256 over UTF-8 input; requires `crypto` permission.',
    ],
    functions: [
      {
        symbol: 'crypto.hash',
        aliases: ['crypto.hash', 'std::crypto::sha256', 'std::crypto::hash'],
        providerId: 'crypto',
        capability: 'crypto',
        minArity: 1,
        maxArity: 1,
        params: [{ name: 'data', type: 'str', required: true }],
        returnType: 'str',
        hasReturn: true,
        deterministic: true,
        offlineAvailable: true,
        description: 'Computes lowercase hexadecimal SHA-256 digest of UTF-8 text.',
      },
    ],
  },
];

interface VfsPathValidationResult {
  ok: boolean;
  normalized: string;
  reason?: string;
}

function validateVfsPath(rawPath: string): VfsPathValidationResult {
  if (!rawPath || typeof rawPath !== 'string') {
    return { ok: false, normalized: '', reason: 'Filesystem path must be a non-empty string' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, normalized: '', reason: 'Filesystem path must not contain NUL bytes' };
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[a-zA-Z]:/.test(rawPath)) {
    return {
      ok: false,
      normalized: '',
      reason: `Absolute or drive-qualified path '${rawPath}' is outside workspace sandbox`,
    };
  }
  const normalizedRaw = rawPath.replace(/\\/g, '/');
  const segments = normalizedRaw.split('/');
  if (segments.some((s) => s === '..')) {
    return {
      ok: false,
      normalized: '',
      reason: `Parent traversal ('..') is forbidden in path '${rawPath}'`,
    };
  }
  const clean = segments.filter((s) => s.length > 0 && s !== '.').join('/');
  if (!clean) {
    return { ok: false, normalized: '', reason: `Invalid workspace path '${rawPath}'` };
  }
  return { ok: true, normalized: clean };
}

const PURE_STDLIB_IMPORT_CONTRACTS: Record<string, { arity: number; hasReturn: boolean }> = {
  'std::conv::to_str': { arity: 1, hasReturn: true },
  'to_str': { arity: 1, hasReturn: true },
  'std::conv::to_f64': { arity: 1, hasReturn: true },
  'to_f64': { arity: 1, hasReturn: true },
  'std::conv::to_i64': { arity: 1, hasReturn: true },
  'to_i64': { arity: 1, hasReturn: true },
  'std::math::abs': { arity: 1, hasReturn: true },
  'math.abs': { arity: 1, hasReturn: true },
  'abs': { arity: 1, hasReturn: true },
  'std::math::abs_f64': { arity: 1, hasReturn: true },
  'abs_f64': { arity: 1, hasReturn: true },
  'std::math::min': { arity: 2, hasReturn: true },
  'math.min': { arity: 2, hasReturn: true },
  'min': { arity: 2, hasReturn: true },
  'std::math::max': { arity: 2, hasReturn: true },
  'math.max': { arity: 2, hasReturn: true },
  'max': { arity: 2, hasReturn: true },
  'std::math::sqrt': { arity: 1, hasReturn: true },
  'math.sqrt': { arity: 1, hasReturn: true },
  'sqrt': { arity: 1, hasReturn: true },
  'std::str::len': { arity: 1, hasReturn: true },
  'str.len': { arity: 1, hasReturn: true },
  'len': { arity: 1, hasReturn: true },
  'std::str::upper': { arity: 1, hasReturn: true },
  'str.upper': { arity: 1, hasReturn: true },
  'std::str::lower': { arity: 1, hasReturn: true },
  'str.lower': { arity: 1, hasReturn: true },
  'std::str::trim': { arity: 1, hasReturn: true },
  'str.trim': { arity: 1, hasReturn: true },
  'std::str::contains': { arity: 2, hasReturn: true },
  'str.contains': { arity: 2, hasReturn: true },
};

export class HostProviderRegistry {
  private static defaultInstance: HostProviderRegistry | null = null;
  private readonly providers = new Map<string, HostProviderDescriptor>();
  private readonly aliasToContract = new Map<string, HostFunctionContract>();

  constructor(descriptors: readonly HostProviderDescriptor[] = AUTHORITATIVE_HOST_PROVIDERS) {
    for (const desc of descriptors) {
      this.providers.set(desc.id, desc);
      for (const fn of desc.functions) {
        for (const alias of fn.aliases) {
          this.aliasToContract.set(alias, fn);
        }
      }
    }
  }

  public static getDefault(): HostProviderRegistry {
    if (!this.defaultInstance) {
      this.defaultInstance = new HostProviderRegistry();
    }
    return this.defaultInstance;
  }

  public listProviders(): HostProviderDescriptor[] {
    return Array.from(this.providers.values());
  }

  public getProvider(id: string): HostProviderDescriptor | undefined {
    return this.providers.get(id);
  }

  public lookupIntrinsic(symbol: string): HostFunctionContract | undefined {
    return this.aliasToContract.get(symbol);
  }

  public lookupProviderForSymbol(symbol: string): HostProviderDescriptor | undefined {
    const fn = this.aliasToContract.get(symbol);
    return fn ? this.providers.get(fn.providerId) : undefined;
  }

  public validateMbcImport(imp: {
    symbol: string;
    capability: string;
    arity: number;
    hasReturn: boolean;
  }): string | null {
    const pureSpec = PURE_STDLIB_IMPORT_CONTRACTS[imp.symbol];
    if (pureSpec) {
      if (imp.capability !== 'pure') {
        return `Pure intrinsic '${imp.symbol}' declares capability '${imp.capability}', expected 'pure'`;
      }
      if (imp.arity !== pureSpec.arity) {
        return `Pure intrinsic '${imp.symbol}' has invalid arity ${imp.arity} (expected ${pureSpec.arity})`;
      }
      if (imp.hasReturn !== pureSpec.hasReturn) {
        return `Pure intrinsic '${imp.symbol}' has mismatched hasReturn=${imp.hasReturn} (expected ${pureSpec.hasReturn})`;
      }
      return null;
    }

    const contract = this.lookupIntrinsic(imp.symbol);
    if (!contract) {
      return `Host import '${imp.symbol}' is not a registered authoritative host function`;
    }
    if (imp.capability !== contract.capability) {
      return `Host import '${imp.symbol}' declares capability '${imp.capability}', expected '${contract.capability}'`;
    }
    if (imp.arity < contract.minArity || imp.arity > contract.maxArity) {
      return `Host import '${imp.symbol}' has invalid arity ${imp.arity} (expected ${contract.minArity}..${contract.maxArity})`;
    }
    if (imp.hasReturn !== contract.hasReturn) {
      return `Host import '${imp.symbol}' has mismatched hasReturn=${imp.hasReturn} (expected ${contract.hasReturn})`;
    }
    return null;
  }

  public checkCapabilityAccess(
    requiredCap: string,
    symbol: string,
    ctx: Pick<
      HostExecutionContext,
      'moduleName' | 'moduleRequires' | 'moduleDenies' | 'grantedCapabilities'
    >
  ): { ok: boolean; error?: string } {
    if (requiredCap === 'pure') return { ok: true };
    if (!isKnownCapability(requiredCap)) {
      return {
        ok: false,
        error: `Unknown or malformed capability '${requiredCap}' for '${symbol}'`,
      };
    }

    const denies = ctx.moduleDenies ?? [];
    for (const denied of denies) {
      if (capabilityCovers(denied, requiredCap)) {
        return {
          ok: false,
          error: `Module '${ctx.moduleName || 'main'}' explicitly denies capability '${denied}' required by '${symbol}'`,
        };
      }
    }

    // Check module `requires` if provided: `provides` NEVER grants or substitutes for `requires`.
    if (ctx.moduleRequires !== undefined) {
      const reqs = ctx.moduleRequires;
      const isImplicitConsoleAllowed = requiredCap === 'console' && reqs.length === 0;
      const coveredByRequires = reqs.some((r) => capabilityCovers(r, requiredCap));
      if (!isImplicitConsoleAllowed && !coveredByRequires) {
        return {
          ok: false,
          error: `Module '${ctx.moduleName || 'main'}' uses '${symbol}' (${requiredCap}) without declaring it in requires`,
        };
      }
    }

    const grantedList = Array.from(ctx.grantedCapabilities);
    const hostGranted = grantedList.some((g) => capabilityCovers(g, requiredCap));
    if (!hostGranted) {
      return {
        ok: false,
        error: `Access to host capability '${requiredCap}' required by '${symbol}' was denied by host policy`,
      };
    }

    return { ok: true };
  }

  public invoke(
    symbol: string,
    declaredCapability: string,
    args: HostTypedValue[],
    ctx: HostExecutionContext
  ): HostProviderResult {
    const contract = this.lookupIntrinsic(symbol);
    const provider = contract ? this.providers.get(contract.providerId) : undefined;
    if (!contract || !provider) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_PROVIDER_UNAVAILABLE',
        error: `E_MVM_PROVIDER_UNAVAILABLE: Unsupported host operation '${symbol}'`,
      };
    }

    if (declaredCapability && declaredCapability !== contract.capability) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_CAPABILITY_DENIED',
        error: `E_MVM_CAPABILITY_DENIED: Host call '${symbol}' spoofed capability '${declaredCapability}' (expected '${contract.capability}')`,
      };
    }

    const capCheck = this.checkCapabilityAccess(contract.capability, symbol, ctx);
    if (!capCheck.ok) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_CAPABILITY_DENIED',
        error: `E_MVM_CAPABILITY_DENIED: ${capCheck.error}`,
      };
    }

    // Arity & argument type validation
    if (args.length < contract.minArity || args.length > contract.maxArity) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_HOST_ARG_TYPE',
        error: `E_MVM_HOST_ARG_TYPE: '${symbol}' expects ${contract.minArity}..${contract.maxArity} argument(s), got ${args.length}`,
      };
    }

    for (let i = 0; i < contract.params.length; i++) {
      const param = contract.params[i];
      const arg = args[i];
      if (!arg) {
        if (param.required !== false) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_ARG_TYPE',
            error: `E_MVM_HOST_ARG_TYPE: '${symbol}' missing required argument '${param.name}'`,
          };
        }
        continue;
      }
      if (param.type !== 'any' && arg.tag !== param.type) {
        const errCode = contract.providerId === 'crypto' ? 'E_MVM_TYPE_ERROR' : 'E_MVM_HOST_ARG_TYPE';
        return {
          ok: false,
          tag: 'void',
          value: '',
          errorCode: errCode,
          error: `${errCode}: '${symbol}' argument '${param.name}' expects '${param.type}', got '${arg.tag}'`,
        };
      }
    }

    // Quota & payload metering
    const usage: HostProviderUsageStats = ctx.usage ?? {
      callsByProvider: {},
      bytesByProvider: {},
    };
    const nextCalls = (usage.callsByProvider[provider.id] ?? 0) + 1;
    const maxCalls = ctx.maxCallsOverride?.[provider.id] ?? provider.maxCallsPerRun;
    if (nextCalls > maxCalls) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_HOST_QUOTA',
        error: `E_MVM_HOST_QUOTA: Provider '${provider.id}' call quota exceeded (${nextCalls}/${maxCalls})`,
      };
    }

    let argBytes = 0;
    for (const a of args) {
      argBytes += a.value ? new TextEncoder().encode(a.value).length : 0;
    }
    const maxBytes = ctx.maxBytesOverride?.[provider.id] ?? provider.maxPayloadBytes;
    const nextBytes = (usage.bytesByProvider[provider.id] ?? 0) + argBytes;
    if (nextBytes > maxBytes) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_HOST_QUOTA',
        error: `E_MVM_HOST_QUOTA: Provider '${provider.id}' payload quota exceeded (${nextBytes}/${maxBytes} bytes)`,
      };
    }

    usage.callsByProvider[provider.id] = nextCalls;
    usage.bytesByProvider[provider.id] = nextBytes;
    if (ctx.usage === undefined) {
      ctx.usage = usage;
    }

    // Provider dispatch
    let outTag: Exclude<HostValueTag, 'any'> = contract.returnType;
    let outVal = '';

    switch (contract.symbol) {
      case 'console.print': {
        const line = args.map((a) => a.value).join(' ');
        ctx.stdout.push(line);
        if (ctx.onConsoleLog) ctx.onConsoleLog(line);
        outTag = 'void';
        outVal = '';
        break;
      }
      case 'time.now': {
        const ts = ctx.fixedTimestampMs !== undefined ? ctx.fixedTimestampMs : Date.now();
        outTag = 'i64';
        outVal = String(Math.trunc(ts));
        break;
      }
      case 'fs.read_text': {
        const pathCheck = validateVfsPath(args[0].value);
        if (!pathCheck.ok) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_UNSAFE_PATH',
            error: `E_MVM_HOST_UNSAFE_PATH: ${pathCheck.reason}`,
          };
        }
        const key = args[0].value in ctx.virtualFiles ? args[0].value : pathCheck.normalized;
        if (!(key in ctx.virtualFiles)) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_ERROR',
            error: `E_MVM_HOST_ERROR: File '${args[0].value}' not found in workspace`,
          };
        }
        outTag = 'str';
        outVal = ctx.virtualFiles[key];
        break;
      }
      case 'fs.write_text': {
        const pathCheck = validateVfsPath(args[0].value);
        if (!pathCheck.ok) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_UNSAFE_PATH',
            error: `E_MVM_HOST_UNSAFE_PATH: ${pathCheck.reason}`,
          };
        }
        const writeBytes = new TextEncoder().encode(args[1].value).length;
        const postWriteBytes = usage.bytesByProvider[provider.id] + writeBytes;
        if (postWriteBytes > maxBytes) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_QUOTA',
            error: `E_MVM_HOST_QUOTA: Provider '${provider.id}' write payload exceeded quota (${postWriteBytes}/${maxBytes} bytes)`,
          };
        }
        usage.bytesByProvider[provider.id] = postWriteBytes;
        ctx.virtualFiles[pathCheck.normalized] = args[1].value;
        outTag = 'bool';
        outVal = 'true';
        break;
      }
      case 'fs.exists': {
        const pathCheck = validateVfsPath(args[0].value);
        if (!pathCheck.ok) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_UNSAFE_PATH',
            error: `E_MVM_HOST_UNSAFE_PATH: ${pathCheck.reason}`,
          };
        }
        const exists = args[0].value in ctx.virtualFiles || pathCheck.normalized in ctx.virtualFiles;
        outTag = 'bool';
        outVal = exists ? 'true' : 'false';
        break;
      }
      case 'net.get': {
        const url = args[0].value;
        if (!ctx.networkHandler) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_PROVIDER_UNAVAILABLE',
            error: `E_MVM_PROVIDER_UNAVAILABLE: Network provider ('net.get') requires an explicit online host adapter for '${url}'`,
          };
        }
        const rawOut = ctx.networkHandler(url);
        if (typeof rawOut !== 'string') {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_RETURN_TYPE',
            error: `E_MVM_HOST_RETURN_TYPE: Network adapter returned non-string result`,
          };
        }
        outTag = 'str';
        outVal = rawOut;
        break;
      }
      case 'db.query': {
        const q = args[0].value;
        if (!ctx.dbHandler) {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_PROVIDER_UNAVAILABLE',
            error: `E_MVM_PROVIDER_UNAVAILABLE: Database provider ('db.query') is not configured in this host environment`,
          };
        }
        const rawOut = ctx.dbHandler(q);
        if (typeof rawOut !== 'string') {
          return {
            ok: false,
            tag: 'void',
            value: '',
            errorCode: 'E_MVM_HOST_RETURN_TYPE',
            error: `E_MVM_HOST_RETURN_TYPE: Database adapter returned non-string result`,
          };
        }
        outTag = 'str';
        outVal = rawOut;
        break;
      }
      case 'crypto.hash': {
        outTag = 'str';
        outVal = sha256Utf8Hex(args[0].value);
        break;
      }
    }

    // Strict return contract check
    if (outTag !== contract.returnType) {
      return {
        ok: false,
        tag: 'void',
        value: '',
        errorCode: 'E_MVM_HOST_RETURN_TYPE',
        error: `E_MVM_HOST_RETURN_TYPE: Provider '${provider.id}' returned '${outTag}', expected '${contract.returnType}'`,
      };
    }

    return {
      ok: true,
      tag: outTag,
      value: outVal,
    };
  }
}

interface ParsedCapabilityHeader {
  moduleName: string;
  requires: Array<{ name: string; line: number; col: number }>;
  provides: Array<{ name: string; line: number; col: number }>;
  denies: Array<{ name: string; line: number; col: number }>;
  imports: Array<{ from: string; line: number }>;
}

function parseCapList(raw: string): string[] {
  return raw
    .replace(/[\[\]]/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && isValidCapabilityName(s));
}

function extractCapabilitiesAndImports(source: string, fallbackName: string): ParsedCapabilityHeader {
  const requires: Array<{ name: string; line: number; col: number }> = [];
  const provides: Array<{ name: string; line: number; col: number }> = [];
  const denies: Array<{ name: string; line: number; col: number }> = [];
  const imports: Array<{ from: string; line: number }> = [];
  let moduleName = fallbackName;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i].replace(/\/\/.*$/, '').replace(/#.*$/, '').trim();
    if (!rawLine) continue;

    const modMatch = rawLine.match(/^(?:module|mod|MODULE)\s+([a-zA-Z0-9_.]+)/);
    if (modMatch) {
      moduleName = modMatch[1];
    }

    const reqMatch = rawLine.match(/^(?:requires|REQUIRES)\s+(.+?);?$/);
    if (reqMatch) {
      for (const c of parseCapList(reqMatch[1])) {
        requires.push({ name: c, line: lineNum, col: 1 });
      }
    }

    const provMatch = rawLine.match(/^(?:provides|PROVIDES)\s+(.+?);?$/);
    if (provMatch) {
      for (const c of parseCapList(provMatch[1])) {
        provides.push({ name: c, line: lineNum, col: 1 });
      }
    }

    const denMatch = rawLine.match(/^(?:denies|DENIES)\s+(.+?);?$/);
    if (denMatch) {
      for (const c of parseCapList(denMatch[1])) {
        denies.push({ name: c, line: lineNum, col: 1 });
      }
    }

    const impMatch = rawLine.match(/^(?:import|IMPORT)\b.*?\b(?:from|FROM)\s+["']([^"']+)["']/);
    if (impMatch) {
      imports.push({ from: impMatch[1], line: lineNum });
    }
  }

  return { moduleName, requires, provides, denies, imports };
}

function resolveImportCandidates(fromPath: string, spec: string): string[] {
  const clean = spec.trim().replace(/^\.\//, '');
  const dir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const combined = dir ? `${dir}/${clean}` : clean;
  const normSegs = (s: string) => {
    const out: string[] = [];
    for (const p of s.split('/')) {
      if (!p || p === '.') continue;
      if (p === '..') out.pop();
      else out.push(p);
    }
    return out.join('/');
  };
  const norm = normSegs(combined);
  const candidates = [norm];
  if (!norm.endsWith('.manifest')) candidates.push(`${norm}.manifest`);
  if (!clean.endsWith('.manifest')) candidates.push(`${clean}.manifest`);
  candidates.push(clean);
  return Array.from(new Set(candidates));
}

/**
 * Audits single-module and cross-module `requires`/`provides`/`denies` contracts across workspace files:
 * - Rejects `provides` overlapping `denies` (within any module or across imported modules).
 * - Rejects `requires` overlapping `denies` hierarchically (within any module or across imported modules).
 * - Ensures `provides` metadata never escalates or bypasses missing `requires` or explicit `denies`.
 */
export function auditWorkspaceCapabilityPolicy(
  entrySource: string,
  entryFile = 'src/main.manifest',
  files: Record<string, string> = {}
): {
  diagnostics: SemanticDiagnostic[];
  aggregatedRequires: string[];
  aggregatedProvides: string[];
  aggregatedDenies: string[];
} {
  const diagnostics: SemanticDiagnostic[] = [];
  const visited = new Set<string>();
  const modHeaders: Array<{ path: string; header: ParsedCapabilityHeader }> = [];

  const visit = (pathKey: string, src: string) => {
    if (visited.has(pathKey)) return;
    visited.add(pathKey);
    const header = extractCapabilitiesAndImports(src, pathKey);
    modHeaders.push({ path: pathKey, header });
    for (const imp of header.imports) {
      const normalizedStd = imp.from.startsWith('std.')
        ? imp.from.replace('std.', 'std::')
        : imp.from;
      if (normalizedStd.startsWith('std::')) continue;
      const candidates = resolveImportCandidates(pathKey, imp.from);
      const found = candidates.find((c) => Object.prototype.hasOwnProperty.call(files, c));
      if (found) {
        visit(found, files[found]);
      }
    }
  };

  visit(entryFile, entrySource);

  const allRequires: Array<{ path: string; moduleName: string; name: string; line: number; col: number }> = [];
  const allProvides: Array<{ path: string; moduleName: string; name: string; line: number; col: number }> = [];
  const allDenies: Array<{ path: string; moduleName: string; name: string; line: number; col: number }> = [];

  for (const { path, header } of modHeaders) {
    // Intra-module checks
    for (const p of header.provides) {
      for (const d of header.denies) {
        if (capabilityOverlaps(d.name, p.name)) {
          diagnostics.push({
            code: 'E_CAPABILITY_CONTRADICTION',
            severity: 'error',
            message: `Capability '${p.name}' cannot be both provided and denied ('${d.name}') in module '${header.moduleName}'`,
            line: p.line,
            column: p.col,
            file: path,
          });
        }
      }
      allProvides.push({ path, moduleName: header.moduleName, ...p });
    }
    for (const r of header.requires) {
      for (const d of header.denies) {
        if (capabilityOverlaps(d.name, r.name)) {
          diagnostics.push({
            code: 'E_CAPABILITY_CONTRADICTION',
            severity: 'error',
            message: `Capability '${r.name}' cannot be both required and denied ('${d.name}') in module '${header.moduleName}'`,
            line: r.line,
            column: r.col,
            file: path,
          });
        }
      }
      allRequires.push({ path, moduleName: header.moduleName, ...r });
    }
    for (const d of header.denies) {
      allDenies.push({ path, moduleName: header.moduleName, ...d });
    }
  }

  // Cross-module contradictions across dependency graph
  if (modHeaders.length > 1) {
    for (const req of allRequires) {
      for (const den of allDenies) {
        if (req.path === den.path) continue;
        if (capabilityOverlaps(den.name, req.name)) {
          diagnostics.push({
            code: 'E_CAPABILITY_CONTRADICTION',
            severity: 'error',
            message: `Cross-module capability conflict: module '${req.moduleName}' requires '${req.name}', but module '${den.moduleName}' explicitly denies '${den.name}'`,
            line: req.line,
            column: req.col,
            file: req.path,
          });
        }
      }
    }
    for (const prov of allProvides) {
      for (const den of allDenies) {
        if (prov.path === den.path) continue;
        if (capabilityOverlaps(den.name, prov.name)) {
          diagnostics.push({
            code: 'E_CAPABILITY_CONTRADICTION',
            severity: 'error',
            message: `Cross-module capability conflict: module '${prov.moduleName}' provides '${prov.name}', but module '${den.moduleName}' explicitly denies '${den.name}'`,
            line: prov.line,
            column: prov.col,
            file: prov.path,
          });
        }
      }
    }
  }

  return {
    diagnostics,
    aggregatedRequires: Array.from(new Set(allRequires.map((r) => r.name))),
    aggregatedProvides: Array.from(new Set(allProvides.map((p) => p.name))),
    aggregatedDenies: Array.from(new Set(allDenies.map((d) => d.name))),
  };
}
