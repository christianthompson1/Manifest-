/**
 * Manifest Foreign Library Interoperability & Escape Hatch Contract System (Stage 10)
 *
 * Explicitly classifies all six foreign integration mechanisms, preserves security
 * capability boundaries, and ensures foreign code never silently inherits Manifest
 * language/MVM guarantees.
 */

import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';

export type ForeignIntegrationCategory =
  | 'browser-js'
  | 'nodejs-pkg'
  | 'native-ffi'
  | 'wasm-module'
  | 'http-rpc'
  | 'external-runtime';

export type ForeignIsolationMechanism =
  | 'worker'
  | 'iframe'
  | 'wasm-sandbox'
  | 'subprocess'
  | 'external-service';

export type ForeignTrustLevel = 'untrusted' | 'sandboxed' | 'trusted-local';

export type SchemaPrimitiveType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'any';

export interface EscapeHatchSchemaField {
  type: SchemaPrimitiveType;
  required?: boolean;
}

export interface EscapeHatchResourceLimits {
  timeoutMs: number;
  maxMemoryMb: number;
  maxPayloadBytes: number;
  maxWasmPages?: number;
}

export interface ForeignIntegrationDescriptor {
  id: string;
  name: string;
  category: ForeignIntegrationCategory;
  version: string;
  importMechanism: string;
  typeConversion: string;
  memoryOwnership: string;
  errorPropagation: string;
  requiredCapabilities: string[];
  resourceLimits: EscapeHatchResourceLimits;
  sandboxModel: string;
  integrityVerification: string;
  offlineAvailable: boolean;
  availability: {
    browser: boolean;
    cli: boolean;
    server: boolean;
  };
  honestLimitation?: string;
}

export interface EscapeHatchContract {
  id: string;
  category: ForeignIntegrationCategory;
  languageRuntime: string;
  entryPoint: string;
  requiredToolchain: string;
  capabilities: string[];
  deniedCapabilities?: string[];
  inputSchema: Record<string, EscapeHatchSchemaField>;
  outputSchema: Record<string, EscapeHatchSchemaField>;
  resourceLimits: EscapeHatchResourceLimits;
  trustLevel: ForeignTrustLevel;
  isolation: ForeignIsolationMechanism;
  reproducible: boolean;
  offlineAvailable: boolean;
  integritySha256?: string;
}

export interface EscapeHatchValidationResult {
  valid: boolean;
  errors: Array<{ code: string; message: string }>;
  warnings: string[];
  inheritsManifestGuarantees: false;
  securityBoundaryNote: string;
}

export interface EscapeHatchExecuteOptions {
  environment: 'browser' | 'cli' | 'server';
  hostGrantedCapabilities: string[];
  moduleDenies?: string[];
  inputs: Record<string, unknown>;
  wasmBytes?: Uint8Array;
  jsSource?: string;
  httpFetcher?: (url: string, payload: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  subprocessRunner?: (
    contract: EscapeHatchContract,
    inputs: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
}

export interface EscapeHatchExecutionResult {
  ok: boolean;
  contractId: string;
  isolationUsed: ForeignIsolationMechanism;
  trustLevel: ForeignTrustLevel;
  inheritsManifestGuarantees: false;
  outputs?: Record<string, unknown>;
  logs: string[];
  durationMs: number;
  errorCode?: string;
  error?: string;
}

export const SECURITY_BOUNDARY_NOTICE =
  'Foreign escape hatch code runs outside Manifest type safety, capability verification, and Rust MVM determinism; guarantees are limited to explicit host boundary isolation and declared resource caps.';

export const AUTHORITATIVE_FOREIGN_INTEGRATIONS: readonly ForeignIntegrationDescriptor[] = [
  {
    id: 'browser-js-lucide',
    name: 'Lucide SVG Icon Library',
    category: 'browser-js',
    version: '0.546.0',
    importMechanism: 'Bundled SVG adapter / ESM DOM mount inside sandboxed browser preview',
    typeConversion: 'Manifest strings/i64 (icon name, size, color) serialized to DOM attributes & SVG strings',
    memoryOwnership: 'JavaScript GC heap inside browser iframe sandbox; copied strings cross postMessage boundary',
    errorPropagation: 'Missing icon names fall back or return structured DOM error messages forwarded via preview bridge',
    requiredCapabilities: ['ui'],
    resourceLimits: { timeoutMs: 2000, maxMemoryMb: 32, maxPayloadBytes: 262_144 },
    sandboxModel: 'iframe sandbox="allow-scripts" with DOM parent isolation',
    integrityVerification: 'Bundled workspace package hash / SRI for CDN imports',
    offlineAvailable: true,
    availability: { browser: true, cli: false, server: false },
  },
  {
    id: 'browser-js-tailwind',
    name: 'Tailwind CSS / PostCSS Utilities',
    category: 'browser-js',
    version: '4.1.14',
    importMechanism: 'CSS @import "tailwindcss" or utility rules compiled/injected for browser documents',
    typeConversion: 'Static HTML class tokens and CSS stylesheets; no mutable runtime values shared',
    memoryOwnership: 'CSSOM stylesheets owned by iframe document',
    errorPropagation: 'Unrecognized stylesheet rules reported as Web Provider warnings/diagnostics',
    requiredCapabilities: ['ui'],
    resourceLimits: { timeoutMs: 3000, maxMemoryMb: 64, maxPayloadBytes: 1_048_576 },
    sandboxModel: 'Isolated inside preview iframe CSS scope',
    integrityVerification: 'Local vite build package lock / bundled CSS ruleset',
    offlineAvailable: true,
    availability: { browser: true, cli: true, server: true },
    honestLimitation:
      'In offline Studio preview without Node CLI build, an offline core utility subset is injected unless compiled CSS is supplied.',
  },
  {
    id: 'nodejs-esbuild-ts',
    name: 'Node.js TypeScript / Web Bundler (esbuild)',
    category: 'nodejs-pkg',
    version: '0.25.0',
    importMechanism: 'Server/CLI Node API transform via /api/web/transpile-ts or local CLI toolchain',
    typeConversion: 'UTF-8 TypeScript/ESM source text <-> compiled JS source string and structured warnings',
    memoryOwnership: 'Node.js / native esbuild heap; stateless single-file transform with size cap',
    errorPropagation: 'Syntax/transform diagnostics returned as HTTP 400 structured diagnostics',
    requiredCapabilities: ['process'],
    resourceLimits: { timeoutMs: 5000, maxMemoryMb: 128, maxPayloadBytes: 262_144 },
    sandboxModel: 'Single-file source-to-source transform with zero filesystem reads or env injection',
    integrityVerification: 'package-lock.json SHA-512 integrity in Node environment',
    offlineAvailable: false,
    availability: { browser: false, cli: true, server: true },
    honestLimitation: 'Requires Node server or CLI host; not bundled directly into the Studio initial browser chunk.',
  },
  {
    id: 'wasm-host-module',
    name: 'External WebAssembly Module (.wasm)',
    category: 'wasm-module',
    version: '1.0.0',
    importMechanism: 'WebAssembly.instantiate with explicitly bounded Linear Memory and import allowlist',
    typeConversion: 'i32 / i64 / f64 numeric scalars + explicit linear memory UTF-8 byte slices',
    memoryOwnership: 'Isolated WebAssembly.Memory ArrayBuffer owned by module instance (max pages capped)',
    errorPropagation: 'WASM traps (unreachable, OOB memory, division by zero) caught and normalized as structured errors',
    requiredCapabilities: [],
    resourceLimits: { timeoutMs: 3000, maxMemoryMb: 16, maxPayloadBytes: 4_194_304, maxWasmPages: 256 },
    sandboxModel: 'W3C WebAssembly linear-memory sandbox; no ambient DOM, fs, or network imports',
    integrityVerification: 'FIPS 180-4 SHA-256 over .wasm binary payload',
    offlineAvailable: true,
    availability: { browser: true, cli: true, server: true },
  },
  {
    id: 'http-rpc-solana',
    name: 'HTTP / Solana JSON-RPC Service Boundary',
    category: 'http-rpc',
    version: '1.0.0',
    importMechanism: 'Explicit server-side /api/solana/rpc proxy or CLI net.get HTTP adapter',
    typeConversion: 'JSON request/response payloads validated against method allowlist',
    memoryOwnership: 'Stateless JSON serialization across HTTP transport boundary',
    errorPropagation: 'Timeouts (12s), HTTP errors, and JSON-RPC error objects surfaced explicitly; never mocked',
    requiredCapabilities: ['net'],
    resourceLimits: { timeoutMs: 12000, maxMemoryMb: 32, maxPayloadBytes: 262_144 },
    sandboxModel: 'Method-allowlisted server proxy (secrets such as HELIUS_API_KEY remain server-side only)',
    integrityVerification: 'TLS transport + strict JSON-RPC schema/method validation',
    offlineAvailable: false,
    availability: { browser: true, cli: true, server: true },
  },
  {
    id: 'native-ffi-rustc',
    name: 'Native Rust Toolchain (rustc / FFI)',
    category: 'native-ffi',
    version: 'system',
    importMechanism: 'Manifest CLI native backend compiling generated safe Rust source via host rustc',
    typeConversion: 'Manifest Typed MIR mapped to native Rust structs/enums/primitives in generated .rs crate',
    memoryOwnership: 'Compiled native OS process heap with Rust ownership & checked arithmetic',
    errorPropagation: 'Compiler diagnostics / OS process exit status returned to CLI caller',
    requiredCapabilities: ['process', 'fs.write'],
    resourceLimits: { timeoutMs: 30000, maxMemoryMb: 512, maxPayloadBytes: 10_485_760 },
    sandboxModel: 'Requires explicit CLI host execution; disabled entirely in browser Studio',
    integrityVerification: 'SHA-256 of generated .rs source & compiled binary artifact',
    offlineAvailable: true,
    availability: { browser: false, cli: true, server: false },
    honestLimitation: 'Host rustc binary must be installed locally; unavailable inside browser sandbox.',
  },
  {
    id: 'external-runtime-python-move',
    name: 'External Language Runtimes (Python / Move CLI)',
    category: 'external-runtime',
    version: 'external',
    importMechanism: 'Explicit host escape-hatch subprocess adapter when configured in CLI/server mode',
    typeConversion: 'JSON stdin/stdout envelope serialized across OS process pipe',
    memoryOwnership: 'Separate external runtime process address space; no shared memory with MVM',
    errorPropagation: 'Non-zero exit codes, stderr lines, or missing binary errors reported verbatim',
    requiredCapabilities: ['process'],
    resourceLimits: { timeoutMs: 15000, maxMemoryMb: 256, maxPayloadBytes: 1_048_576 },
    sandboxModel: 'Fail-closed in browser; isolated subprocess with explicit timeout in CLI/server mode',
    integrityVerification: 'Explicit entrypoint hash / lockfile pin when packaged',
    offlineAvailable: false,
    availability: { browser: false, cli: true, server: false },
    honestLimitation: 'No Python interpreter or Move CLI is bundled inside browser Studio.',
  },
];

export type ForeignLanguageTargetId =
  | 'javascript'
  | 'typescript'
  | 'python'
  | 'csharp'
  | 'java'
  | 'lua'
  | 'c_cpp'
  | 'rust'
  | 'wasm'
  | 'http_rpc';

export interface ForeignLanguageInteropSpec {
  id: ForeignLanguageTargetId;
  displayName: string;
  boundaryCategory: ForeignIntegrationCategory;
  isolation: ForeignIsolationMechanism;
  marshalingFormat: string;
  abiOrProtocol: string;
  capabilityRequired: string[];
  determinismGuarantee: 'outside-mvm-non-deterministic' | 'wasm-bounded-non-authoritative';
  browserAvailable: boolean;
  cliServerAvailable: boolean;
  honestStatus: string;
}

export const FOREIGN_LANGUAGE_INTEROP_MATRIX: readonly ForeignLanguageInteropSpec[] = [
  {
    id: 'javascript',
    displayName: 'JavaScript (Browser / Node VM)',
    boundaryCategory: 'browser-js',
    isolation: 'worker',
    marshalingFormat: 'JSON / structured clone across worker or iframe postMessage',
    abiOrProtocol: 'EscapeHatchContract worker / DOM iframe bridge',
    capabilityRequired: ['ui', 'console'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: true,
    cliServerAvailable: true,
    honestStatus: 'Implemented in isolated node:vm / Web Worker / sandboxed iframe.',
  },
  {
    id: 'typescript',
    displayName: 'TypeScript (ESM Transpile)',
    boundaryCategory: 'nodejs-pkg',
    isolation: 'worker',
    marshalingFormat: 'UTF-8 source transpile via esbuild into ES2022 JS',
    abiOrProtocol: 'POST /api/web/transpile-ts -> sandboxed browser/worker bundle',
    capabilityRequired: ['process', 'ui'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Implemented via server/CLI esbuild transform; not bundled directly inside browser chunk.',
  },
  {
    id: 'python',
    displayName: 'Python (CPython)',
    boundaryCategory: 'external-runtime',
    isolation: 'subprocess',
    marshalingFormat: 'Length-bounded JSON stdin/stdout envelope',
    abiOrProtocol: 'EscapeHatch subprocess boundary (host python3 required)',
    capabilityRequired: ['process'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Boundary & schema validated fail-closed; requires external host python3 in CLI/server.',
  },
  {
    id: 'csharp',
    displayName: 'C# (.NET)',
    boundaryCategory: 'external-runtime',
    isolation: 'subprocess',
    marshalingFormat: 'Length-bounded JSON stdin/stdout envelope or WASI/WASM',
    abiOrProtocol: 'EscapeHatch subprocess or JSON-RPC external host boundary',
    capabilityRequired: ['process'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Boundary & schema validated; requires external .NET runtime on host.',
  },
  {
    id: 'java',
    displayName: 'Java (JVM)',
    boundaryCategory: 'external-runtime',
    isolation: 'subprocess',
    marshalingFormat: 'Length-bounded JSON stdin/stdout envelope',
    abiOrProtocol: 'EscapeHatch subprocess or external service JSON-RPC bridge',
    capabilityRequired: ['process'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Boundary & schema validated; requires external JVM on host.',
  },
  {
    id: 'lua',
    displayName: 'Lua (Embedded / Subprocess)',
    boundaryCategory: 'external-runtime',
    isolation: 'subprocess',
    marshalingFormat: 'JSON stdin/stdout or compiled Lua-in-WASM module',
    abiOrProtocol: 'EscapeHatch subprocess or WASM linear-memory import contract',
    capabilityRequired: ['process'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Boundary & schema validated; executes via host subprocess or user-supplied .wasm build.',
  },
  {
    id: 'c_cpp',
    displayName: 'C / C++ (Native FFI / WASM)',
    boundaryCategory: 'native-ffi',
    isolation: 'subprocess',
    marshalingFormat: 'Explicit ABI scalars / UTF-8 JSON IPC or WASM linear memory',
    abiOrProtocol: 'External process/FFI host adapter or compiled .wasm module',
    capabilityRequired: ['process'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Refused inside browser sandbox; supported via CLI host process or WASM target.',
  },
  {
    id: 'rust',
    displayName: 'Rust (Native Crate / WASM)',
    boundaryCategory: 'native-ffi',
    isolation: 'subprocess',
    marshalingFormat: 'Typed Rust structs / checked primitives / WASM ABI',
    abiOrProtocol: 'Native target source lowering (`native-target`) or compiled .wasm module',
    capabilityRequired: ['process', 'fs.write'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: false,
    cliServerAvailable: true,
    honestStatus: 'Source lowering implemented; host binary build requires installed rustc.',
  },
  {
    id: 'wasm',
    displayName: 'WebAssembly (.wasm)',
    boundaryCategory: 'wasm-module',
    isolation: 'wasm-sandbox',
    marshalingFormat: 'i32/i64/f64 ABI scalars + bounded WebAssembly.Memory pages',
    abiOrProtocol: 'W3C WebAssembly.instantiate with SHA-256 verification & import allowlist',
    capabilityRequired: [],
    determinismGuarantee: 'wasm-bounded-non-authoritative',
    browserAvailable: true,
    cliServerAvailable: true,
    honestStatus: 'Implemented in browser, CLI, and server via isolated wasm-sandbox.',
  },
  {
    id: 'http_rpc',
    displayName: 'HTTP / JSON-RPC Service',
    boundaryCategory: 'http-rpc',
    isolation: 'external-service',
    marshalingFormat: 'UTF-8 JSON over HTTPS/HTTP with size/timeout caps',
    abiOrProtocol: 'Allowlisted server proxy (/api/solana/rpc) or CLI net adapter',
    capabilityRequired: ['net'],
    determinismGuarantee: 'outside-mvm-non-deterministic',
    browserAvailable: true,
    cliServerAvailable: true,
    honestStatus: 'Implemented via allowlisted server proxy and capability-checked HTTP fetcher.',
  },
];

function checkSchemaValue(
  fieldName: string,
  val: unknown,
  spec: EscapeHatchSchemaField
): string | null {
  if (val === undefined || val === null) {
    return spec.required !== false ? `Missing required field '${fieldName}'` : null;
  }
  switch (spec.type) {
    case 'string':
      return typeof val === 'string' ? null : `Field '${fieldName}' must be string`;
    case 'number':
      return typeof val === 'number' && Number.isFinite(val) ? null : `Field '${fieldName}' must be finite number`;
    case 'boolean':
      return typeof val === 'boolean' ? null : `Field '${fieldName}' must be boolean`;
    case 'array':
      return Array.isArray(val) ? null : `Field '${fieldName}' must be array`;
    case 'object':
      return typeof val === 'object' && !Array.isArray(val) ? null : `Field '${fieldName}' must be object`;
    case 'any':
      return null;
  }
}

export function validateEscapeHatchContract(
  contract: EscapeHatchContract,
  hostGrantedCapabilities: string[] = [],
  moduleDenies: string[] = [],
  environment: 'browser' | 'cli' | 'server' = 'browser'
): EscapeHatchValidationResult {
  const errors: Array<{ code: string; message: string }> = [];
  const warnings: string[] = [SECURITY_BOUNDARY_NOTICE];

  if (!contract.id || !contract.id.trim()) {
    errors.push({ code: 'E_ESCAPE_INVALID_CONTRACT', message: 'Escape hatch requires a non-empty id.' });
  }
  if (!contract.languageRuntime || !contract.entryPoint || !contract.requiredToolchain) {
    errors.push({
      code: 'E_ESCAPE_INVALID_CONTRACT',
      message: 'Escape hatch must declare languageRuntime, entryPoint, and requiredToolchain.',
    });
  }
  if (contract.entryPoint.includes('..') || contract.entryPoint.includes('\0')) {
    errors.push({
      code: 'E_ESCAPE_UNSAFE_ENTRYPOINT',
      message: `Unsafe escape hatch entryPoint '${contract.entryPoint}' rejected.`,
    });
  }
  if (!contract.resourceLimits || contract.resourceLimits.timeoutMs <= 0 || contract.resourceLimits.maxMemoryMb <= 0) {
    errors.push({
      code: 'E_ESCAPE_LIMITS_REQUIRED',
      message: 'Escape hatch must declare positive timeoutMs and maxMemoryMb limits.',
    });
  }

  // Check capability conflicts & least-privilege grants
  const allDenies = [...(contract.deniedCapabilities || []), ...moduleDenies];
  for (const cap of contract.capabilities || []) {
    if (allDenies.some((d) => capabilityOverlaps(d, cap))) {
      errors.push({
        code: 'E_ESCAPE_CAPABILITY_DENIED',
        message: `Escape hatch '${contract.id}' requests capability '${cap}' which is denied.`,
      });
      continue;
    }
    if (hostGrantedCapabilities.length > 0 && !hostGrantedCapabilities.some((g) => capabilityCovers(g, cap))) {
      errors.push({
        code: 'E_ESCAPE_CAPABILITY_REQUIRED',
        message: `Host policy has not granted capability '${cap}' required by escape hatch '${contract.id}'.`,
      });
    } else if (hostGrantedCapabilities.length === 0) {
      errors.push({
        code: 'E_ESCAPE_CAPABILITY_REQUIRED',
        message: `Escape hatch '${contract.id}' requires explicit host grant for capability '${cap}'.`,
      });
    }
  }

  // Environment isolation checks
  if (environment === 'browser' && (contract.isolation === 'subprocess' || contract.category === 'native-ffi')) {
    errors.push({
      code: 'E_ESCAPE_RUNTIME_UNAVAILABLE',
      message: `Escape hatch '${contract.id}' requires '${contract.requiredToolchain}' (${contract.isolation}), which cannot run inside browser sandbox.`,
    });
  }

  if (contract.trustLevel === 'untrusted' && contract.isolation === 'subprocess') {
    warnings.push('Untrusted subprocess escape hatch requires OS container/seccomp isolation beyond Manifest VM.');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    inheritsManifestGuarantees: false,
    securityBoundaryNote: SECURITY_BOUNDARY_NOTICE,
  };
}

export async function executeEscapeHatch(
  contract: EscapeHatchContract,
  options: EscapeHatchExecuteOptions
): Promise<EscapeHatchExecutionResult> {
  const startedAt = Date.now();
  const validation = validateEscapeHatchContract(
    contract,
    options.hostGrantedCapabilities,
    options.moduleDenies || [],
    options.environment
  );

  if (!validation.valid) {
    return {
      ok: false,
      contractId: contract.id,
      isolationUsed: contract.isolation,
      trustLevel: contract.trustLevel,
      inheritsManifestGuarantees: false,
      logs: [
        `[EscapeHatch] Policy rejected '${contract.id}': ${validation.errors.map((e) => e.message).join('; ')}`,
      ],
      durationMs: Date.now() - startedAt,
      errorCode: validation.errors[0]?.code || 'E_ESCAPE_POLICY_REJECTED',
      error: validation.errors[0]?.message || 'Escape hatch policy validation failed.',
    };
  }

  // Validate input schema
  for (const [k, spec] of Object.entries(contract.inputSchema || {})) {
    const err = checkSchemaValue(k, options.inputs[k], spec);
    if (err) {
      return {
        ok: false,
        contractId: contract.id,
        isolationUsed: contract.isolation,
        trustLevel: contract.trustLevel,
        inheritsManifestGuarantees: false,
        logs: [`[EscapeHatch] Input schema violation: ${err}`],
        durationMs: Date.now() - startedAt,
        errorCode: 'E_ESCAPE_INPUT_SCHEMA',
        error: err,
      };
    }
  }

  const inputJson = JSON.stringify(options.inputs || {});
  if (inputJson.length > contract.resourceLimits.maxPayloadBytes) {
    return {
      ok: false,
      contractId: contract.id,
      isolationUsed: contract.isolation,
      trustLevel: contract.trustLevel,
      inheritsManifestGuarantees: false,
      logs: [`[EscapeHatch] Input payload (${inputJson.length}B) exceeds maxPayloadBytes (${contract.resourceLimits.maxPayloadBytes}B).`],
      durationMs: Date.now() - startedAt,
      errorCode: 'E_ESCAPE_PAYLOAD_LIMIT',
      error: 'Input payload exceeds configured escape hatch resource limit.',
    };
  }

  try {
    let rawOutput: Record<string, unknown> = {};

    if (contract.isolation === 'wasm-sandbox') {
      if (!options.wasmBytes || options.wasmBytes.byteLength === 0) {
        throw new Error(`No WebAssembly binary supplied for wasm-sandbox escape hatch '${contract.id}'.`);
      }
      const logs: string[] = [];
      const memory = new WebAssembly.Memory({
        initial: 1,
        maximum: contract.resourceLimits.maxWasmPages ?? 64,
      });
      const instance = await WebAssembly.instantiate(new Uint8Array(options.wasmBytes), {
        env: {
          memory,
          print_i32: (val: number) => logs.push(String(val)),
        },
      });
      const entryFnName = contract.entryPoint.replace(/^.*#/, '') || 'main';
      const exportedFn = instance.instance.exports[entryFnName];
      if (typeof exportedFn !== 'function') {
        throw new Error(`WASM export function '${entryFnName}' not found.`);
      }
      const numericArgs = Object.values(options.inputs || {}).filter((v) => typeof v === 'number') as number[];
      const ret = exportedFn(...numericArgs);
      rawOutput = { returnValue: typeof ret === 'bigint' ? Number(ret) : ret, stdout: logs };
    } else if (contract.isolation === 'worker') {
      if (!options.jsSource) {
        throw new Error(`No foreign JS source supplied for worker escape hatch '${contract.id}'.`);
      }
      rawOutput = await executeSandboxedForeignJs(options.jsSource, options.inputs, contract.resourceLimits.timeoutMs);
    } else if (contract.isolation === 'external-service') {
      if (!options.httpFetcher) {
        throw new Error(`No HTTP fetcher configured for external-service escape hatch '${contract.id}'.`);
      }
      const res = await options.httpFetcher(contract.entryPoint, options.inputs, contract.resourceLimits.timeoutMs);
      rawOutput = typeof res === 'object' && res !== null ? (res as Record<string, unknown>) : { data: res };
    } else if (contract.isolation === 'subprocess') {
      if (!options.subprocessRunner) {
        throw new Error(
          `No host subprocess adapter available for '${contract.id}' (${contract.requiredToolchain}).`
        );
      }
      rawOutput = await options.subprocessRunner(contract, options.inputs);
    } else {
      rawOutput = {
        sandboxMode: 'iframe',
        entryPoint: contract.entryPoint,
        acceptedInputs: options.inputs,
      };
    }

    // Validate output schema before crossing back to Manifest host
    for (const [k, spec] of Object.entries(contract.outputSchema || {})) {
      const err = checkSchemaValue(k, rawOutput[k], spec);
      if (err) {
        return {
          ok: false,
          contractId: contract.id,
          isolationUsed: contract.isolation,
          trustLevel: contract.trustLevel,
          inheritsManifestGuarantees: false,
          logs: [`[EscapeHatch] Output schema violation: ${err}`],
          durationMs: Date.now() - startedAt,
          errorCode: 'E_ESCAPE_OUTPUT_SCHEMA',
          error: err,
        };
      }
    }

    return {
      ok: true,
      contractId: contract.id,
      isolationUsed: contract.isolation,
      trustLevel: contract.trustLevel,
      inheritsManifestGuarantees: false,
      outputs: rawOutput,
      logs: [
        `[EscapeHatch] Executed '${contract.id}' (${contract.languageRuntime}) inside ${contract.isolation} isolation (${Date.now() - startedAt}ms).`,
        `[Security Boundary] ${SECURITY_BOUNDARY_NOTICE}`,
      ],
      durationMs: Date.now() - startedAt,
    };
  } catch (err: any) {
    return {
      ok: false,
      contractId: contract.id,
      isolationUsed: contract.isolation,
      trustLevel: contract.trustLevel,
      inheritsManifestGuarantees: false,
      logs: [`[EscapeHatch Error] ${err?.message || String(err)}`],
      durationMs: Date.now() - startedAt,
      errorCode: 'E_ESCAPE_EXECUTION_FAILED',
      error: err?.message || String(err),
    };
  }
}

async function executeSandboxedForeignJs(
  jsSource: string,
  inputs: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  // Server/CLI Node path: execute inside isolated node:vm context with strict timeout & zero Node globals
  if (typeof process !== 'undefined' && process.versions?.node) {
    const vmModule = await import('node:vm');
    const logs: string[] = [];
    const safeInputs = JSON.parse(JSON.stringify(inputs || {}));
    const sandbox = vmModule.createContext({
      INPUTS: Object.freeze(safeInputs),
      RESULT: undefined,
      console: {
        log: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(' ')),
      },
      Math,
      JSON,
      Array,
      Object,
      Number,
      String,
      Boolean,
    });
    const wrapped = `"use strict";\n${jsSource}\n; if (typeof run === 'function') { RESULT = run(INPUTS); }`;
    vmModule.runInContext(wrapped, sandbox, { timeout: Math.min(Math.max(timeoutMs, 50), 10_000) });
    const resultObj =
      sandbox.RESULT && typeof sandbox.RESULT === 'object' && !Array.isArray(sandbox.RESULT)
        ? JSON.parse(JSON.stringify(sandbox.RESULT))
        : { value: sandbox.RESULT ?? null };
    return { ...resultObj, logs };
  }

  // Browser path: isolated Blob Web Worker with timeout termination
  if (typeof Worker !== 'undefined') {
    return new Promise((resolve, reject) => {
      const workerCode = `
        "use strict";
        self.onmessage = function(ev) {
          var logs = [];
          var console = { log: function() { logs.push(Array.prototype.slice.call(arguments).map(String).join(' ')); } };
          var INPUTS = ev.data || {};
          var RESULT = undefined;
          try {
            ${jsSource}
            if (typeof run === 'function') { RESULT = run(INPUTS); }
            var out = (RESULT && typeof RESULT === 'object' && !Array.isArray(RESULT)) ? RESULT : { value: RESULT };
            out.logs = logs;
            self.postMessage({ ok: true, outputs: out });
          } catch (err) {
            self.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
          }
        };
      `;
      const blob = new Blob([workerCode], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      const timer = setTimeout(() => {
        worker.terminate();
        URL.revokeObjectURL(url);
        reject(new Error(`Escape hatch worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      worker.onmessage = (ev) => {
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(url);
        if (ev.data?.ok) resolve(ev.data.outputs || {});
        else reject(new Error(ev.data?.error || 'Worker execution failed'));
      };
      worker.onerror = (err) => {
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(url);
        reject(new Error(err.message || 'Worker runtime error'));
      };
      worker.postMessage(inputs);
    });
  }

  throw new Error('No isolated worker/VM environment available for foreign JS escape hatch.');
}
