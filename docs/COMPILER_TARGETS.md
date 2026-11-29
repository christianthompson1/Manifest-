# Manifest Compiler Targets Specification — Version 1.0

**Implementation Reference:** `manifest-core/src/targets/target-registry.ts`, `manifest-core/src/targets/target-contract.ts`, `manifest-core/src/pipeline.ts`

Manifest separates its authoritative Rust **Language Core & Typed IR (`MIRModule`)** from target-specific backends. Every target registered in `COMPILER_TARGETS` and `TARGET_CAPABILITY_MATRIX` reports exact compile, validation, and execution statuses without silent fallbacks or fabricated outputs.

---

## 1. Compiler Target Matrix

| Target ID | Display Name | Support Level | Status | Studio `Build` | Studio `Run` | CLI `build` / `run` | Emitted Artifacts | Execution Engine / Toolchain |
|---|---|---|---|---|---|---|---|---|
| `mvm` | **Manifest VM (`.mbc`)** | `complete` | `available` | **Yes** | **Yes** (Rust MVM WASM) | **Yes** | `build/<mod>.mbc`, `.disasm.txt`, `.mir.txt` | Built-in Rust MVM (`mvm-wasm` & `mvm-cli`) |
| `web-js` | **JavaScript / Web** | `complete` | `available` | **Yes** | **Yes** (`<iframe sandbox>`) | **Yes** (Node VM) | `dist/app.js`, `dist/app.js.map`, `dist/index.html` | Capability-restricted ES Module + Host Sandbox |
| `wasm` | **WebAssembly (`.wasm`)** | `subset` | `available-with-limitations` | **Yes** | **Yes** | **Yes** | `build/<mod>.wasm`, `build/<mod>.wat` | Built-in W3C Binary Emitter + `WebAssembly` VM |
| `native` | **Native Executable** | `source-only` | `requires-toolchain` | **Yes** (`.rs`) | **No** (Browser diagnostic) | **Yes** if `rustc` on PATH | `build/<mod>.rs` (+ binary via host `rustc`) | Standalone Safe Rust -> Host `rustc >= 1.75` |
| `solana-sbf` | **Solana (SBF)** | `subset` | `available-with-limitations` | **Yes** | **Yes** (Local simulator) | **Yes** (Simulator; SBF `.so` requires Anchor CLI) | `programs/<slug>/src/lib.rs`, `idl/<slug>.json` | Anchor Generator + `SolanaSimulator`; SBF ELF via external `cargo-build-sbf` |
| `evm-solidity` | **Solidity / EVM** | `subset` | `available-with-limitations` | **Yes** | **Yes** (via `/api/compile`) | **Yes** (`solc` + EVM) | `build/<Name>.sol`, `.abi.json`, `.bin`, `.deployed.bin` | Bundled `solc` (0.8.39) + `@ethereumjs/evm` |
| `move` | **Move (Aptos Dialect)** | `source-only` | `requires-toolchain` | **Yes** (`Move.toml` + `.move`) | **No** (CLI required) | **Yes** if `aptos`/`move`/`sui` on PATH | `Move.toml`, `sources/<mod>.move` | Aptos Move `0x1` unsigned `u64` source; VM requires host CLI |
| `ton-tact` | **Tact / TON** | `subset` | `available-with-limitations` | **Yes** | **Yes** (via `/api/compile`) | **Yes** (`@tact-lang/compiler` + TVM) | `build/<Name>.tact`, `tact.config.json`, `.code.boc`, `.abi.json`, `.code.fc` | Bundled `@tact-lang/compiler` + `@ton/sandbox` TVM |

---

## 2. Target Details & Explicit Semantic Boundaries

### 2.1 `mvm` — Manifest Virtual Machine (`.mbc` v1.0)
- **Full Language Coverage**: Supports all Manifest v1.0 constructs (`i64`, `f64`, `bool`, `str`, `void`, `Array<T>`, `Map<K, V>`, `Struct`, `Enum`, `Result<T, E>`), generics, pattern matching, multi-file imports, checked arithmetic, GC heap, SHA-256, and capability-gated host calls.
- **Verification**: Every `.mbc` build runs both TypeScript `verifyMbcBytes` and Rust `mvm_verify`.

### 2.2 `web-js` — Capability-Restricted JavaScript / Web (`web-js-target.ts`)
- **Strict Semantics**: Lowers `MIRModule` to an ES module using `BigInt` checked 64-bit arithmetic, bounds-checked array indexing (`ArrayBounds`), strict `MapGet` (`KeyNotFound` trap instead of `undefined`), SHA-256, sandboxed VFS path checks (`__m_validate_vfs_path`), capability guards (`provides` metadata-only; `denies` overrides `requires` & implicit console), and a v3 JSON SourceMap (`dist/app.js.map`).
- **Zero Fake Networking**: `net.get` throws an explicit `UnsupportedHostBridge` error unless an external async host bridge is supplied; never emits synthetic `200 OK` payloads. Unknown intrinsics fail compilation with `E_WEBJS_UNSUPPORTED_INTRINSIC`.

### 2.3 `wasm` — Direct Standalone WebAssembly (`wasm-target.ts`)
- **Direct W3C Binary Codegen**: Emits raw WebAssembly v1 sections (Type, Import, Function, Memory, Global, Export, Code, plus standard Custom `"name"` section) and validates every module via `WebAssembly.validate()`.
- **Subset & Traps**: Supports `i64`, `f64`, `bool`, globals, functions, recursion, loops (`break`/`continue`), checked `i64` arithmetic overflow traps (`unreachable`), checked division-by-zero traps, literal `match`, capability guards (`E_WASM_CAPABILITY_CONFLICT` / `E_WASM_CAPABILITY_REQUIRED`), and numeric `console.print`. Unsupported heap types (`str`, `Array`, `Map`, structs, enums) fail cleanly with `E_WASM_UNSUPPORTED_TYPE`.

### 2.4 `native` — Standalone Safe Rust & Host Native Binary (`native-target.ts`, `native-toolchain.ts`)
- **Full Lowering**: Translates general-purpose `MIRModule` constructs (`i64`, `f64`, `str`, arrays with bounds checks, `BTreeMap` with `KeyNotFound` panics, structs, enums, `match`, `Result`/`?`, capability checks enforcing `requires`/`denies` without `provides` escalation, `fs.exists`, and SHA-256) into standalone zero-dependency Rust source.
- **Host Requirement**: Browser builds emit `build/<mod>.rs`. Compiling and executing native executables requires `rustc` on host `PATH` and otherwise honestly reports `VALIDATION_FAILED` / `EXECUTION_NOT_AVAILABLE`.

### 2.5 `solana-sbf` — Solana Anchor Rust + IDL (`solana-validator.ts`, `AnchorGenerator`, `SolanaSimulator`)
- Requires a `PROGRAM <Name> ... END` smart-contract declaration (general-purpose modules fail cleanly with `E_SOLANA_CONTRACT_REQUIRED`).
- Static validator rejects unknown account types, missing/immutable `init` payers, immutable account mutations, unbound event fields, unbound `REQUIRE`/`SET` symbols, and unsupported custom CPIs prior to Anchor/IDL generation.
- Local `SolanaSimulator` enforces `signer` / comparison `REQUIRE` expressions and checked `u64` arithmetic (`+`, `-`, `*`, `/`). Compiling `.so` ELF artifacts requires external `cargo-build-sbf` or `anchor` on host `PATH`.

### 2.6 `evm-solidity` — Solidity ^0.8.20 & `@ethereumjs/evm` (`evm-solidity-target.ts`, `evm-toolchain.ts`)
- **Supported Subset**: Lowers integer (`i64`), `bool`, `str`, `struct`, fieldless enums, storage globals, arrays, capability checks (`requires`/`denies` without `provides` escalation), `ManifestLog(string)` console events, `sha256` precompile, `std::conv::to_str`, loops, recursion, and native checked overflow / division-by-zero reverts (`Panic(0x11)` / `Panic(0x12)`) into Solidity `^0.8.20`.
- **Compilation & Execution**: Node CLI and `/api/compile` invoke bundled `solc` (Standard JSON) to produce ABI + creation/runtime bytecode and deploy/execute calls inside `@ethereumjs/evm`. Floats (`f64`), maps, algebraic enums, and host `fs`/`net` intrinsics fail cleanly with `E_EVM_UNSUPPORTED_*`.

### 2.7 `move` — Aptos Move Dialect (`move-target.ts`, `move-toolchain.ts`)
- **Dialect & Constraints**: Emits `Move.toml` and `sources/<mod>.move` targeting Aptos Move unsigned `u64` semantics (`module 0x1::<name>`), enforcing `requires`/`denies` capability contracts (without `provides` self-escalation) and supporting `std::conv::to_str` and `crypto.hash`. Negative integer literals and unary negation fail compilation cleanly with `E_MOVE_UNSIGNED_VIOLATION`; floats, maps, enums, globals, and host syscalls fail cleanly with `E_MOVE_UNSUPPORTED_*`.
- **Toolchain Probe**: Invokes `aptos`, `move`, or `sui` CLI when installed on host `PATH`; honestly reports `VALIDATION_FAILED` and `EXECUTION_NOT_AVAILABLE` when absent.

### 2.8 `ton-tact` — TON Tact, FunC/BoC & `@ton/sandbox` TVM (`ton-tact-target.ts`, `ton-toolchain.ts`)
- **Supported Subset**: Lowers integers (checked 64-bit bounds and division-by-zero traps), `bool`, strings, structs, persistent contract state (`init()` + `receive("run")`), `get fun main()`, `sha256`, `std::conv::to_str`, capability checks (`requires`/`denies` without `provides` escalation), and `if`/`while`/`repeat` loops to Tact. Unsupported constructs (`break`/`continue`, `f64`, arrays, maps, enums, host syscalls) fail cleanly with `E_TACT_UNSUPPORTED_*`.
- **Compilation & Execution**: Node CLI and `/api/compile` compile via `@tact-lang/compiler` (generating verified FunC source, ABI JSON, and BoC bytes) and execute contract deployment + `receive("run")` + getter calls on real `@ton/sandbox` TVM.
