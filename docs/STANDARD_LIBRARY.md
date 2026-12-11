# Manifest Standard Library Specification (`std`) — Version 1.0

**Implementation Reference:**
- Authoritative host provider registry & schemas: `manifest-core/src/runtime/host-providers.ts` (`HostProviderRegistry`, `AUTHORITATIVE_HOST_PROVIDERS`)
- Static signatures & virtual stdlib modules: `manifest-core/src/semantics/types.ts` (`STD_INTRINSICS`), `manifest-core/src/stdlib/std-modules.ts`
- Rust compiler & MVM host implementation: `mvm/crates/manifest-compiler/src/{stdlib.rs,types.rs}`, `mvm/crates/mvm-core/src/host.rs`
- Reference evaluator & target backends: `manifest-core/src/runtime/semantic-evaluator.ts`, `manifest-core/src/vm/mvm-interpreter.ts`, `manifest-core/src/targets/`

Every standard library function in Manifest has an explicit **static type signature** and an explicit **capability requirement** (`pure` or a named hierarchical host capability). Side-effecting host intrinsics are governed by formal `HostProviderDescriptor` contracts (`maxCallsPerRun`, `maxPayloadBytes`, determinism/offline flags, and argument/return schema checks).

---

## 1. Pure Deterministic Namespaces (`capability: pure`)

Pure intrinsics require **zero** module capabilities and may be called inside `pure` functions across both Beginner and Professional profiles.

### 1.1 Type Conversions (`std::conv`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `std::conv::to_str` | `to_str`, `std::conv::to_str` | `(any) -> str` | Formats `i64`, `f64`, `bool`, `str`, arrays, structs, or enums deterministically as UTF-8 text. |
| `std::conv::to_f64` | `to_f64`, `std::conv::to_f64` | `(i64) -> f64` | Converts signed 64-bit integer to IEEE-754 `f64`. |
| `std::conv::to_i64` | `to_i64`, `std::conv::to_i64` | `(f64) -> i64` | Truncates finite `f64` toward zero to `i64` (traps on `NaN`, `±Infinity`, or out-of-range). |

### 1.2 Mathematics (`std::math`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `std::math::abs` | `abs`, `math.abs`, `std::math::abs` | `(i64) -> i64` | Checked absolute value (traps on `i64::MIN`). |
| `std::math::abs_f64` | `abs_f64`, `std::math::abs_f64` | `(f64) -> f64` | Floating-point absolute value. |
| `std::math::min` | `min`, `math.min`, `std::math::min` | `(i64, i64) -> i64` | Smaller of two `i64` integers. |
| `std::math::max` | `max`, `math.max`, `std::math::max` | `(i64, i64) -> i64` | Larger of two `i64` integers. |
| `std::math::sqrt` | `sqrt`, `math.sqrt`, `std::math::sqrt` | `(f64) -> f64` | IEEE-754 square root. |

### 1.3 Strings & Collections (`std::str`, `std::collections`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `std::str::len` | `len`, `str.len`, `std::str::len` | `(str \| Array<T>) -> i64` | UTF-8 character count of string or element count of `Array<T>`. |
| `std::str::upper` | `str.upper`, `std::str::upper` | `(str) -> str` | Converts ASCII/Unicode string to uppercase. |
| `std::str::lower` | `str.lower`, `std::str::lower` | `(str) -> str` | Converts ASCII/Unicode string to lowercase. |
| `std::str::trim` | `str.trim`, `std::str::trim` | `(str) -> str` | Strips leading and trailing whitespace. |
| `std::str::contains` | `str.contains`, `std::str::contains` | `(str, str) -> bool` | Returns `true` if haystack contains needle substring. |
| `std::collections::stack_len` | `import { stack_len } from "std::collections"` | `(Array<i64>) -> i64` | Returns array stack element count (`len(items)`). |

> **Prebuilt WASM Sync Note:** `std::collections::stack_len` and `fs.exists` are fixed/added across TypeScript semantics, MIR, `MvmInterpreter`, `web-js`, `native`, and the Rust source crates (`mvm/crates/manifest-compiler`, `mvm/crates/mvm-core`). In environments without `cargo`/`wasm-pack`, the prebuilt `public/wasm/mvm_wasm.wasm` binary retains the prior bundled compiler table until rebuilt via `npm run mvm:build:wasm`.

---

## 2. Capability-Gated Host Providers (`HostProviderRegistry`)

Calling any host intrinsic below requires:
1. The module must permit the capability via `requires [<cap>]` and must NOT declare an overlapping `denies [<cap>]`. **`provides` metadata never authorizes a capability or substitutes for `requires`.**
2. If the enclosing function declares an explicit `effects(...)` list, `<cap>` (or a parent capability such as `fs` covering `fs.read`) must be included.
3. At runtime, `HostProviderRegistry` validates `.mbc` import contracts, enforces host `grantedCapabilities`, checks argument/return schemas, validates VFS paths, and meters per-run call and payload byte quotas (`E_MVM_HOST_QUOTA`).

| Provider ID | Capability | Deterministic | Offline Available | Default Quotas (Calls / Payload Bytes per Run) |
|---|---|---|---|---|
| `console` | `console` | Yes | Yes | `10,000` calls / `1 MiB` |
| `time` | `time` | No (`fixedTimestampMs` for replay) | Yes | `10,000` calls / `64 KiB` |
| `fs` | `fs.read`, `fs.write` | Yes | Yes | `5,000` calls / `4 MiB` |
| `crypto` | `crypto` | Yes | Yes | `10,000` calls / `4 MiB` |
| `net` | `net` | No | No (requires `networkHandler`) | `256` calls / `1 MiB` |
| `db` | `db` | No | No (requires `dbHandler`) | `1,000` calls / `1 MiB` |

### 2.1 Console I/O (`std::io` — Provider: `console`, Capability: `console`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `console.print` | `print`, `println`, `console.print`, `std::io::print`, `std::io::println`, Beginner `SHOW expr` | `(any...) -> void` | Appends formatted line to bounded VM/preview standard output stream. |

### 2.2 Time (`std::time` — Provider: `time`, Capability: `time`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `time.now` | `time.now`, `std::time::now`, `std::time::now_ms` | `() -> i64` | Returns current Unix epoch timestamp in milliseconds (`i64`) or deterministic host `fixedTimestampMs`. |

### 2.3 Sandboxed Virtual Filesystem (`std::fs` — Provider: `fs`, Capabilities: `fs.read`, `fs.write`)
Paths must be non-empty workspace-relative paths; NUL bytes (`\0`), absolute/drive prefixes (`/`, `\`, `C:`), and parent traversal segments (`..`) fail deterministically with `E_MVM_HOST_UNSAFE_PATH`. Granting `fs.read` does **not** permit `fs.write` (and vice versa); parent capability `fs` covers both.

| Canonical Symbol | Accepted Call Aliases | Capability | Signature | Semantics |
|---|---|---|---|---|
| `fs.read_text` | `fs.read_text`, `std::fs::read_text` | `fs.read` | `(str) -> str` | Reads UTF-8 file from sandboxed workspace VFS. |
| `fs.exists` | `fs.exists`, `std::fs::exists` | `fs.read` | `(str) -> bool` | Returns `true` when workspace VFS path exists. |
| `fs.write_text` | `fs.write_text`, `std::fs::write_text` | `fs.write` | `(str, str) -> bool` | Writes UTF-8 content to sandboxed workspace VFS when `fs.write` (or `fs`) is granted. |

### 2.4 Cryptographic Primitives (`std::crypto` — Provider: `crypto`, Capability: `crypto`)
| Canonical Symbol | Accepted Call Aliases | Signature | Semantics |
|---|---|---|---|
| `crypto.hash` | `crypto.hash`, `std::crypto::sha256`, `std::crypto::hash` | `(str) -> str` | Computes deterministic FIPS 180-4 **SHA-256** lowercase hex digest (`E_MVM_TYPE_ERROR` on non-string input). |

### 2.5 Network & Database (`std::net`, `std::db` — Providers: `net`, `db`, Capabilities: `net`, `db`)
| Canonical Symbol | Accepted Call Aliases | Capability | Signature | Semantics |
|---|---|---|---|---|
| `net.get` | `net.get`, `std::net::get`, `fetch` | `net` | `(str) -> str` | Performs synchronous HTTP GET only when `net` is declared, granted, and `networkHandler` is configured; otherwise fails with `E_MVM_PROVIDER_UNAVAILABLE` (never emits synthetic `200 OK` data). |
| `db.query` | `db.query`, `std::db::query` | `db` | `(str) -> str` | Executes query only when `db` is declared, granted, and `dbHandler` is configured; otherwise fails with `E_MVM_PROVIDER_UNAVAILABLE` (never returns mock `'[]'`). |

---

## 3. Chain-Neutral Contract Primitives & Capabilities (`state`, `token`, `event`)

Canonical smart contracts (`contract` / `CONTRACT`) integrate with `HostProviderRegistry` and static capability analysis via three contract-domain capabilities:

| Symbol / Operation | Capability | Signature / Context | Semantics |
|---|---|---|---|
| `self.<field>`, `StateMap.get` / `contains` | `state` | Contract `state` block only (`E_STATEMAP_OUTSIDE_CONTRACT` otherwise) | Reads persistent contract storage or `StateMap<K, V>`. `get(k)` returns the zero-value of `V` when absent. |
| `self.<field> = v`, `StateMap.set` / `remove` | `state` | Non-`view` contract methods (`E_VIEW_MUTATION` in `view`) | Mutates persistent contract storage with atomic snapshot rollback on revert. |
| `token.deposit(from, amount)` | `token` | `payable entry` contract methods only (`E_NOT_PAYABLE` otherwise) | Accepts attached funds from `from: Signer<Address>` (`amount: i64 >= 0`); traps with rollback on insufficient attached value. |
| `token.transfer(to, amount)` | `token` | Non-`view` contract methods (`E_VIEW_MUTATION` in `view`) | Transfers `amount: i64 >= 0` from contract vault to `to: Address`; traps with rollback if contract balance is insufficient. |
| `emit EventName(args...)` | `event` | Non-`view` contract methods (`E_VIEW_MUTATION` in `view`) | Appends structured typed event to transaction log; discarded atomically on transaction revert. |

