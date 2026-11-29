import type { CompileStatus, ExecutionStatus, TargetSupportLevel, ValidationStatus } from './target-contract.ts';

export type CompilerTargetId =
  | 'mvm'
  | 'web-js'
  | 'wasm'
  | 'native'
  | 'solana-sbf'
  | 'evm-solidity'
  | 'move'
  | 'ton-tact';

export type CompilerTargetStatus =
  | 'available'
  | 'available-with-limitations'
  | 'requires-toolchain'
  | 'planned';

export interface CompilerTargetArtifact {
  filename: string;
  mimeType: string;
  isBinary: boolean;
  bytes?: Uint8Array;
  text?: string;
}

export interface CompilerTargetSpec {
  id: CompilerTargetId;
  aliases: string[];
  name: string;
  shortLabel: string;
  status: CompilerTargetStatus;
  supportLevel: TargetSupportLevel;
  defaultCompileStatus: CompileStatus;
  defaultValidationStatus: ValidationStatus;
  defaultExecutionStatus: ExecutionStatus;
  canRunInStudio: boolean;
  canBuildInStudio: boolean;
  canCompileInNode: boolean;
  canExecuteInNode: boolean;
  artifactExtensions: string[];
  requiredToolchains: string[];
  limitations: string[];
  description: string;
}

export const COMPILER_TARGETS: CompilerTargetSpec[] = [
  {
    id: 'mvm',
    aliases: ['mbc', 'vm', 'manifest-vm'],
    name: 'Manifest VM (.mbc)',
    shortLabel: 'Manifest VM (.mbc)',
    status: 'available',
    supportLevel: 'complete',
    defaultCompileStatus: 'COMPILE_SUCCEEDED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_SUCCEEDED',
    canRunInStudio: true,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['.mbc', '.disasm.txt', '.mir.txt'],
    requiredToolchains: ['Built-in Rust MVM (WASM & Native CLI)'],
    limitations: [],
    description:
      'Compiles to portable binary Manifest Bytecode (.mbc v1.0), statically verifies stack/jump/capability invariants, and executes on the Rust Manifest Virtual Machine.',
  },
  {
    id: 'web-js',
    aliases: ['js', 'web', 'javascript'],
    name: 'JavaScript / Web',
    shortLabel: 'JavaScript / Web',
    status: 'available',
    supportLevel: 'complete',
    defaultCompileStatus: 'COMPILE_SUCCEEDED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_SUCCEEDED',
    canRunInStudio: true,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['.js', '.js.map', '.html'],
    requiredToolchains: ['Sandboxed Browser / Node ES Runtime'],
    limitations: [
      'Filesystem capability (fs.read / fs.write) uses virtual workspace storage in browser sandboxes; synchronous net.get requires an async host bridge instead of returning stubbed HTTP payloads.',
    ],
    description:
      'Compiles general-purpose Manifest modules to capability-restricted ES modules, SourceMap v3 files, and sandboxed HTML previews.',
  },
  {
    id: 'wasm',
    aliases: ['webassembly'],
    name: 'WebAssembly (.wasm)',
    shortLabel: 'WebAssembly (.wasm)',
    status: 'available-with-limitations',
    supportLevel: 'subset',
    defaultCompileStatus: 'COMPILE_SUCCEEDED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_SUCCEEDED',
    canRunInStudio: true,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['.wasm', '.wat'],
    requiredToolchains: ['Built-in W3C WASM Binary Emitter'],
    limitations: [
      'Direct .wasm codegen supports numeric types (i64, f64, bool), globals, functions, recursion, loops, conditionals, checked i64 overflow/f64 div-zero traps, and numeric console output. Heap-allocated strings, maps, structs, and algebraic enums require the Manifest VM (.mbc) target.',
    ],
    description:
      'Compiles Manifest numeric and control-flow functions directly to standalone W3C WebAssembly (.wasm) binaries verified with WebAssembly.validate().',
  },
  {
    id: 'native',
    aliases: ['bin', 'elf', 'executable'],
    name: 'Native Executable',
    shortLabel: 'Native',
    status: 'requires-toolchain',
    supportLevel: 'source-only',
    defaultCompileStatus: 'PARTIALLY_SUPPORTED',
    defaultValidationStatus: 'VALIDATION_FAILED',
    defaultExecutionStatus: 'EXECUTION_NOT_AVAILABLE',
    canRunInStudio: false,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['', '.rs'],
    requiredToolchains: ['Host Rust Compiler (rustc >= 1.75)'],
    limitations: [
      'Browser builds emit verified standalone safe Rust source (.rs) without invoking rustc. Native machine executable compilation and execution require `rustc` on the host PATH.',
    ],
    description:
      'Lowers Typed Manifest IR to standalone zero-dependency Rust source and invokes host `rustc` when available to emit and run a native OS executable.',
  },
  {
    id: 'solana-sbf',
    aliases: ['solana', 'anchor'],
    name: 'Solana (SBF)',
    shortLabel: 'Solana (SBF)',
    status: 'available-with-limitations',
    supportLevel: 'subset',
    defaultCompileStatus: 'PARTIALLY_SUPPORTED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_NOT_AVAILABLE',
    canRunInStudio: true,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: false,
    artifactExtensions: ['.rs', '.idl.json'],
    requiredToolchains: ['Anchor / cargo-build-sbf (for deployable .so ELF binary)'],
    limitations: [
      'Compiles standalone `PROGRAM ... END` contracts to Anchor Rust source and Anchor IDL JSON with semantic validation and deterministic simulation; compiling deployable SBF `.so` binaries requires external `cargo-build-sbf` / `anchor`.',
    ],
    description:
      'Compiles Manifest smart contracts (`PROGRAM ... END`) to Anchor 0.30+ Rust programs and IDL JSON with semantic invariant checks and local account simulation.',
  },
  {
    id: 'evm-solidity',
    aliases: ['evm', 'solidity'],
    name: 'Solidity / EVM',
    shortLabel: 'Solidity / EVM',
    status: 'available-with-limitations',
    supportLevel: 'subset',
    defaultCompileStatus: 'COMPILE_SUCCEEDED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_SUCCEEDED',
    canRunInStudio: false,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['.sol', '.abi.json', '.bin'],
    requiredToolchains: ['Bundled `solc` (0.8.39) + `@ethereumjs/evm` (Node / Server / CLI)'],
    limitations: [
      'Supports Solidity ^0.8.20 integer (i64), bool, string, struct, array, contract storage globals, loops, capability guards, and console events. Floats (f64) and host fs/net intrinsics fail with E_EVM_UNSUPPORTED_* diagnostics.',
      'Full `solc` bytecode compilation and `@ethereumjs/evm` execution run in Node CLI and Studio server API; browser-only builds emit verified Solidity source.',
    ],
    description:
      'Lowers Typed Manifest IR to Solidity ^0.8.20 contracts, compiles real EVM bytecode via `solc`, and executes contract calls in `@ethereumjs/evm`.',
  },
  {
    id: 'move',
    aliases: ['aptos-move', 'sui-move'],
    name: 'Move (Aptos Dialect)',
    shortLabel: 'Move',
    status: 'requires-toolchain',
    supportLevel: 'source-only',
    defaultCompileStatus: 'PARTIALLY_SUPPORTED',
    defaultValidationStatus: 'VALIDATION_FAILED',
    defaultExecutionStatus: 'EXECUTION_NOT_AVAILABLE',
    canRunInStudio: false,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: false,
    artifactExtensions: ['.move', 'Move.toml'],
    requiredToolchains: ['Host Aptos / Move CLI (`aptos` or `move`)'],
    limitations: [
      'Targets Aptos Move unsigned `u64` resource modules (`0x1` dialect). Negative integer literals, floats (f64), maps, algebraic enums, and host syscalls fail cleanly with E_MOVE_UNSUPPORTED_* diagnostics.',
      'Emits `Move.toml` + `sources/*.move`; bytecode compilation and VM execution require external `aptos` or `move` CLI on host PATH.',
    ],
    description:
      'Lowers compatible Typed Manifest IR to Aptos Move modules (`Move.toml` + `.move`) and invokes host Aptos/Move CLI bytecode verification when installed.',
  },
  {
    id: 'ton-tact',
    aliases: ['tact', 'ton'],
    name: 'Tact / TON',
    shortLabel: 'Tact / TON',
    status: 'available-with-limitations',
    supportLevel: 'subset',
    defaultCompileStatus: 'COMPILE_SUCCEEDED',
    defaultValidationStatus: 'VALIDATION_SUCCEEDED',
    defaultExecutionStatus: 'EXECUTION_SUCCEEDED',
    canRunInStudio: false,
    canBuildInStudio: true,
    canCompileInNode: true,
    canExecuteInNode: true,
    artifactExtensions: ['.tact', 'tact.config.json', '.boc'],
    requiredToolchains: ['Bundled `@tact-lang/compiler` + `@ton/sandbox` TVM (Node / Server / CLI)'],
    limitations: [
      'Supports Tact contract state globals, pure/getter functions, integer (checked i64 bounds), bool, structs, capability guards, control flow, and loops. Floats (f64), dynamic JS arrays, and host fs/net intrinsics fail with E_TACT_UNSUPPORTED_* diagnostics.',
      'Full Tact -> FunC -> BoC compilation and local TVM execution via `@ton/sandbox` run in Node CLI and Studio server API; browser-only builds emit `.tact` + `tact.config.json`.',
    ],
    description:
      'Lowers Typed Manifest IR to TON Tact contracts, compiles real FunC + BoC bytecode via `@tact-lang/compiler`, and deploys/executes on `@ton/sandbox` TVM.',
  },
];

export function resolveCompilerTarget(raw?: string): CompilerTargetSpec {
  const norm = (raw || 'mvm').trim().toLowerCase();
  for (const spec of COMPILER_TARGETS) {
    if (spec.id === norm || spec.aliases.includes(norm)) {
      return spec;
    }
  }
  return COMPILER_TARGETS[0];
}
