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
      contractAccounts: 'subset',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'subset',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Authoritative Rust compiler frontend + Rust MVM bytecode verifier and metered GC runtime (WASM & native) for general-purpose modules.',
      'Canonical Stage 12 contracts (`contract` / `CONTRACT`) execute in multi-transaction isolated host sessions via ContractExecutionSession with atomic rollback and capability enforcement.',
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
      loops: 'subset',
      checkedIntegerOverflow: 'supported',
      floats: 'unsupported',
      strings: 'supported',
      arrays: 'unsupported',
      maps: 'subset',
      structs: 'supported',
      enumsAndMatch: 'unsupported',
      resultAndTry: 'supported',
      modulesAndImports: 'supported',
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
      'Compiles canonical Stage 12 contracts (`contract`/`CONTRACT`, `state`, single-key `StateMap` PDAs, `Address`/`Signer<Address>`, `error`/`event`, `check ... else fail`, `token.deposit`/`token.transfer`) and standalone `PROGRAM ... END` contracts into Anchor 0.30+ Rust + IDL JSON.',
      'Nested StateMaps are rejected with E_SOLANA_UNSUPPORTED_STATEMAP; SBF `.so` binary compilation requires external `cargo-build-sbf` / `anchor`.',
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
      'Lowers canonical Stage 12 contracts (`state`, `StateMap`, `Address`/`Signer<Address>`, custom `error`/`event`, `init`/`entry`/`view`/`payable`, `token.deposit`/`token.transfer`) and general-purpose MIR to Solidity ^0.8.20.',
      'Compiled in Node/CLI/server via real `solc` (0.8.39) and executed in single or multi-transaction sessions on `@ethereumjs/evm`. Floats and host FS/Net intrinsics fail with E_EVM_UNSUPPORTED_*.',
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
      maps: 'subset',
      structs: 'supported',
      enumsAndMatch: 'unsupported',
      resultAndTry: 'unsupported',
      modulesAndImports: 'supported',
      capabilityEnforcement: 'supported',
      debugInfoAndSourceMaps: 'unsupported',
      contractAccounts: 'supported',
      pdas: 'unsupported',
      cpi: 'unsupported',
      events: 'supported',
      realCompilation: 'subset',
      artifactValidation: 'subset',
      realExecution: 'subset',
    },
    notes: [
      'Lowers canonical Stage 12 contracts (resource `has key` state, `aptos_std::table::Table` for `StateMap`, `&signer`/`address`, `assert!` errors, `#[event]`, `#[view]`) and compatible MIR to Aptos Move unsigned `u64` modules.',
      'Negative integer literals, floats, algebraic enums, and host syscalls fail cleanly with E_MOVE_*; bytecode compilation and Move VM execution invoke host `aptos`/`move` CLI when present and report EXECUTION_NOT_AVAILABLE when absent.',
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
      events: 'supported',
      realCompilation: 'supported',
      artifactValidation: 'supported',
      realExecution: 'supported',
    },
    notes: [
      'Lowers canonical Stage 12 contracts (`state`, `StateMap<i64|Address, ...>`, `Address`/`Signer<Address>`, `require` errors, `emit` messages, `init`/`entry`/`view`/`payable`, `token.deposit`/`token.transfer`) and general-purpose MIR to Tact.',
      'Compiled in Node/CLI/server via real `@tact-lang/compiler` -> FunC + BoC and executed in multi-transaction sessions on `@ton/sandbox` TVM. String-keyed StateMaps fail explicitly with E_TACT_UNSUPPORTED_STATEMAP_KEY.',
    ],
  },
};

export function getTargetCapabilityEntry(targetId: CompilerTargetId): TargetCapabilityEntry {
  return TARGET_CAPABILITY_MATRIX[targetId];
}
