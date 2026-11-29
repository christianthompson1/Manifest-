import type { CompilerTargetId } from './target-registry.ts';

export type CompileStatus =
  | 'NOT_IMPLEMENTED'
  | 'PARTIALLY_SUPPORTED'
  | 'COMPILE_FAILED'
  | 'COMPILE_SUCCEEDED';

export type ValidationStatus =
  | 'VALIDATION_FAILED'
  | 'VALIDATION_SUCCEEDED';

export type ExecutionStatus =
  | 'EXECUTION_NOT_AVAILABLE'
  | 'EXECUTION_FAILED'
  | 'EXECUTION_SUCCEEDED';

export type TargetSupportLevel = 'complete' | 'subset' | 'source-only' | 'planned';

export type CapabilitySupportState = 'supported' | 'subset' | 'simulated' | 'unsupported';

export interface TargetCapabilityEntry {
  targetId: CompilerTargetId;
  supportLevel: TargetSupportLevel;
  dialectOrOutput: string;
  capabilities: {
    functions: CapabilitySupportState;
    recursion: CapabilitySupportState;
    loops: CapabilitySupportState;
    checkedIntegerOverflow: CapabilitySupportState;
    floats: CapabilitySupportState;
    strings: CapabilitySupportState;
    arrays: CapabilitySupportState;
    maps: CapabilitySupportState;
    structs: CapabilitySupportState;
    enumsAndMatch: CapabilitySupportState;
    resultAndTry: CapabilitySupportState;
    modulesAndImports: CapabilitySupportState;
    capabilityEnforcement: CapabilitySupportState;
    debugInfoAndSourceMaps: CapabilitySupportState;
    contractAccounts: CapabilitySupportState;
    pdas: CapabilitySupportState;
    cpi: CapabilitySupportState;
    events: CapabilitySupportState;
    realCompilation: CapabilitySupportState;
    artifactValidation: CapabilitySupportState;
    realExecution: CapabilitySupportState;
  };
  notes: string[];
}

export interface TargetVerificationReport {
  targetId: CompilerTargetId;
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
  sourceGenerated: boolean;
  externalCompiled: boolean;
  artifactValidated: boolean;
  programExecuted: boolean;
  runtimeVerified: boolean;
  toolchainAvailable: boolean;
  toolchainDetails: string;
  diagnostics: string[];
}

export const TARGET_CAPABILITY_MATRIX: Record<CompilerTargetId, TargetCapabilityEntry> = {
  mvm: {
    targetId: 'mvm',
    supportLevel: 'complete',
    dialectOrOutput: 'Manifest Bytecode (.mbc v1.0) + Rust MVM',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'supported',
      strings: 'supported',
      arrays: 'supported',
      maps: 'supported',
      structs: 'supported',
      enumsAndMatch: 'supported',
      resultAndTry: 'supported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'supported',
      contractAccounts: 'unsupported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'unsupported',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Authoritative Rust compiler frontend + Rust MVM bytecode verifier and metered GC runtime (WASM & native).',
    ],
  },
  'web-js': {
    targetId: 'web-js',
    supportLevel: 'complete',
    dialectOrOutput: 'Capability-Restricted ES Module (.js + .js.map + .html)',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'supported',
      strings: 'supported',
      arrays: 'supported',
      maps: 'supported',
      structs: 'supported',
      enumsAndMatch: 'supported',
      resultAndTry: 'supported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'supported',
      contractAccounts: 'unsupported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'unsupported',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Uses BigInt checked i64 arithmetic, bounds-checked arrays, strict MapGet KeyNotFound traps, SHA-256, and SourceMap v3.',
      'Synchronous net.get is blocked unless an async host bridge is attached; never emits synthetic HTTP 200 responses.',
    ],
  },
  wasm: {
    targetId: 'wasm',
    supportLevel: 'subset',
    dialectOrOutput: 'W3C WebAssembly Binary (.wasm + .wat)',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'supported',
      strings: 'unsupported',
      arrays: 'unsupported',
      maps: 'unsupported',
      structs: 'unsupported',
      enumsAndMatch: 'subset',
      resultAndTry: 'unsupported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'subset',
      contractAccounts: 'unsupported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'unsupported',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Numeric/control-flow subset (i64, f64, bool, globals, recursion, loops, literal match) with explicit Wasm traps (unreachable) on checked i64 overflow and f64 div-by-zero.',
      'Heap types (str, Array, Map, struct, enum payloads) fail cleanly with E_WASM_UNSUPPORTED_CONSTRUCT.',
    ],
  },
  native: {
    targetId: 'native',
    supportLevel: 'source-only',
    dialectOrOutput: 'Standalone Safe Rust (.rs) -> Host Native Executable via rustc',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'supported',
      strings: 'supported',
      arrays: 'supported',
      maps: 'supported',
      structs: 'supported',
      enumsAndMatch: 'supported',
      resultAndTry: 'supported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'unsupported',
      contractAccounts: 'unsupported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'unsupported',
      realCompilation: 'subset',
      artifactValidation: 'subset',
      realExecution: 'subset',
    },
    notes: [
      'Lowers all general-purpose MIR constructs to standalone zero-dependency Rust source with checked arithmetic, BTreeMap, enums, match, Result, and bounds traps.',
      'Machine executable compilation & execution require host `rustc` on PATH; reports EXECUTION_NOT_AVAILABLE when `rustc` is absent.',
    ],
  },
  'solana-sbf': {
    targetId: 'solana-sbf',
    supportLevel: 'subset',
    dialectOrOutput: 'Anchor Rust Program + IDL JSON + Deterministic Account Simulator',
    capabilities: {
      functions: 'subset',
      recursion: 'unsupported',
      loops: 'unsupported',
      checkedIntegerOverflow: 'supported',
      floats: 'unsupported',
      strings: 'supported',
      arrays: 'unsupported',
      maps: 'unsupported',
      structs: 'supported',
      enumsAndMatch: 'unsupported',
      resultAndTry: 'supported',
      modulesAndImports: 'unsupported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'supported',
      contractAccounts: 'supported',
      pdas: 'supported',
      cpi: 'subset',
      events: 'supported',
      realCompilation: 'subset',
      artifactValidation: 'subset',
      realExecution: 'simulated',
    },
    notes: [
      'Compiles standalone `PROGRAM ... END` contracts through semantic validation into Anchor Rust + IDL JSON.',
      'Unbound event fields and unsupported custom CPIs fail validation instead of emitting placeholders. SBF `.so` compilation requires external `cargo-build-sbf` / `anchor`.',
    ],
  },
  'evm-solidity': {
    targetId: 'evm-solidity',
    supportLevel: 'subset',
    dialectOrOutput: 'Solidity ^0.8.20 (.sol) -> Real `solc` Bytecode + `@ethereumjs/evm`',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'unsupported',
      strings: 'supported',
      arrays: 'subset',
      maps: 'subset',
      structs: 'supported',
      enumsAndMatch: 'subset',
      resultAndTry: 'unsupported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'unsupported',
      contractAccounts: 'supported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'supported',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Lowers MIR integer, bool, string, struct, global storage, loop, array, and capability-checked modules to Solidity ^0.8.20 with native overflow/div0 reverts.',
      'Compiled in Node/CLI/server via real `solc` (0.8.39) and deployed/executed on `@ethereumjs/evm`. Floats and host FS/Net intrinsics fail cleanly with E_EVM_UNSUPPORTED_*.',
    ],
  },
  move: {
    targetId: 'move',
    supportLevel: 'source-only',
    dialectOrOutput: 'Aptos Move Module (sources/*.move + Move.toml)',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'subset',
      floats: 'unsupported',
      strings: 'subset',
      arrays: 'supported',
      maps: 'unsupported',
      structs: 'supported',
      enumsAndMatch: 'unsupported',
      resultAndTry: 'unsupported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'unsupported',
      contractAccounts: 'subset',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'unsupported',
      realCompilation: 'subset',
      artifactValidation: 'subset',
      realExecution: 'subset',
    },
    notes: [
      'Explicitly targets Aptos Move unsigned `u64` semantics: negative integer literals, floats, maps, enums, and host syscalls fail cleanly with E_MOVE_UNSUPPORTED_*.',
      'Bytecode compilation & Move VM execution invoke host `aptos`/`move` CLI when present and report EXECUTION_NOT_AVAILABLE when absent.',
    ],
  },
  'ton-tact': {
    targetId: 'ton-tact',
    supportLevel: 'subset',
    dialectOrOutput: 'TON Tact Contract (.tact + tact.config.json) -> BoC + `@ton/sandbox` TVM',
    capabilities: {
      functions: 'supported',
      recursion: 'supported',
      loops: 'supported',
      checkedIntegerOverflow: 'supported',
      floats: 'unsupported',
      strings: 'subset',
      arrays: 'unsupported',
      maps: 'subset',
      structs: 'supported',
      enumsAndMatch: 'subset',
      resultAndTry: 'unsupported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'unsupported',
      contractAccounts: 'supported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'subset',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Lowers MIR integer, bool, struct, global storage, control flow, and getter/receiver entrypoints to Tact enforcing 64-bit checked range bounds and div-by-zero traps.',
      'Compiled in Node/CLI/server via real `@tact-lang/compiler` -> FunC + BoC and deployed/executed on `@ton/sandbox` TVM. Floats, dynamic arrays, and host FS/Net fail with E_TACT_UNSUPPORTED_*.',
    ],
  },
};

export function getTargetCapabilityEntry(targetId: CompilerTargetId): TargetCapabilityEntry {
  return TARGET_CAPABILITY_MATRIX[targetId];
}
