# Manifest Security, Capability & Sandboxing Model — Version 1.0

**Implementation Reference:**
- Compile-time & cross-module verifier: `manifest-core/src/semantics/capability-analyzer.ts`, `manifest-core/src/semantics/module-resolver.ts`, `mvm/crates/manifest-compiler/src/{capabilities.rs,resolver.rs}`
- Authoritative host provider registry & path sandbox: `manifest-core/src/runtime/host-providers.ts` (`HostProviderRegistry`, `auditWorkspaceCapabilityPolicy`)
- Bytecode verifier & runtime gate: `manifest-core/src/bytecode/mbc-reader.ts`, `mvm/crates/mvm-core/src/{verifier.rs,capabilities.rs,host.rs}`
- Target backend capability guards: `manifest-core/src/targets/` (all 8 target backends)
- Studio iframe isolation: `src/studio/preview/PreviewPanel.tsx`

---

## 1. Threat Model & Core Guarantees

Manifest is designed on the **Principle of Least Authority (PoLA)** across four defense-in-depth layers:

1. **Layer 1 — Static Transitive Capability, `provides` Non-Escalation & Cross-Module Verification (`manifest-core` & `manifest-compiler`)**: Source modules cannot compile if they invoke—directly or transitively across any call chain—an undeclared or explicitly denied host capability, or if `requires` / `provides` conflicts hierarchically with `denies` within a module or across imported modules.
2. **Layer 2 — Binary `.mbc` Static Verification (`mvm-core/src/verifier.rs` & `mbc-reader.ts`)**: Hand-crafted or untrusted `.mbc` bytecode is statically verified for stack-height consistency, jump instruction boundaries, operand table bounds, `requires`/`provides` vs `denies` non-contradiction, and exact `IMPORT_TABLE` symbol/capability/arity/`hasReturn` agreement against `HostProviderRegistry`.
3. **Layer 3 — Runtime `HostProviderRegistry` & `CapabilityPolicy` (`mvm-core` & `mvm-runner.ts`)**: Every `HOST_CALL` checks the intersection of module `requires` (excluding `denies`—`provides` is ignored for authorization) and explicit **host-granted capabilities** (`--cap` in CLI or Studio runtime configuration), enforces strict argument/return contracts, validates VFS paths against traversal (`..`, NUL, absolute/drive paths), and enforces per-run call and payload byte quotas (`E_MVM_HOST_QUOTA`). Memory safety is guaranteed by `#![forbid(unsafe_code)]` in `mvm-core` plus step, call-depth, and heap limits.
4. **Layer 4 — Browser Preview & Web JS Sandboxing (`PreviewPanel.tsx` & `web-js-target.ts`)**: All web previews execute inside `<iframe sandbox="allow-scripts">` **without** `allow-same-origin`, preventing access to parent DOM, IndexedDB, `localStorage`, cookies, or parent navigation.

---

## 2. Static Capability & Effect Rules

### 2.1 Module-Level Declarations (`requires`, `provides`, `denies`)
```manifest
module payment_auditor;

requires [console, crypto];
provides [audit_service];
denies [net, fs.write];
```
- **`requires`** / **`REQUIRES`**: Host capabilities the module requests from its runtime. Hierarchical dot-segment matching applies (`capabilityCovers`): `fs` authorizes `fs.read` and `fs.write`; `fs.read` does **not** authorize `fs` or `fs.write`, and partial prefixes like `fs_extra` never match `fs`.
- **`provides`** / **`PROVIDES`**: Declarative module-provided adapter/capability metadata preserved in AST, formatter round-trips, and `.mbc` headers. **`provides` NEVER grants or self-escalates host permissions and NEVER substitutes for `requires`.**
- **`denies`** / **`DENIES`**: Hard negative guarantee that **always overrides** `requires`, `provides`, and transitive calls both within a single module and across imported modules (`E_CAP_DENIED` / `E_CAPABILITY_CONTRADICTION`). Even `denies [console]` disables implicit default console access.

### 2.2 Transitive Function Effect Propagation
`analyzeCapabilitiesAndEffects()` builds the module call graph `G = (V, E)` and computes the least fixed point:
```
effects(f) = direct_effects(f) ∪ ⋃_{g ∈ callees(f)} effects(g)
```
- If `fn helper()` calls `fs.write_text(...)`, `effects(helper)` contains `fs.write`.
- If `fn process()` calls `helper()`, `effects(process)` automatically acquires `fs.write`.
- If `process` is annotated `fn process() effects(console)` (or `effects(pure)`), compilation fails with `E_EFFECT_VIOLATION` naming the transitive `fs.write` effect.

---

## 3. Runtime & Target Enforcement

Compile-time checks alone are insufficient when executing precompiled `.mbc` binaries or lowering IR to external targets:

| Scenario | Compile-Time Result | Runtime / Target Result |
|---|---|---|
| Source calls `net.get` without `requires [net]` | **Rejected** (`E_CAP_UNDECLARED`) | Every backend rejects missing `requires` (`E_*_CAPABILITY_REQUIRED`) |
| Source declares `provides [crypto]` without `requires [crypto]` | **Rejected** (`E_CAP_UNDECLARED`) | `provides` never authorizes; MVM & targets reject |
| Source or imported module declares `provides`/`requires` overlapping `denies` | **Rejected** (`E_CAPABILITY_CONTRADICTION`) | `.mbc` verifier & all 8 targets reject before codegen/run |
| Forged `.mbc` alters `IMPORT_TABLE` symbol, capability, arity, or `hasReturn` | N/A | **Rejected** by `verifyMbcBytes` (`E_MVM_VERIFY_FAILED`) |
| Valid `.mbc` calls `fs.read_text("../secret")` or `"/etc/passwd"` | Compiled OK | **Traps** (`E_MVM_HOST_UNSAFE_PATH`) |
| Valid `.mbc` calls `db.query` / `net.get` without host adapter | Compiled OK | **Fails explicitly** (`E_MVM_PROVIDER_UNAVAILABLE`, no mock data) |
| Host call exceeds per-run call count or byte quota | Compiled OK | **Traps** (`E_MVM_HOST_QUOTA`) |
| Valid `.mbc` has `requires [fs.write]`, run with `fs.read` grant only | Compiled OK | **Traps at `HOST_CALL`** (`E_MVM_CAPABILITY_DENIED`) |
| Infinite loop `while true {}` in `.mbc` | Compiled OK | **Traps deterministically** at `max_steps` (`StepLimitExceeded`) |

---

## 4. Browser Studio & Network Proxy Security

1. **Strict Null-Origin Preview (`<iframe sandbox="allow-scripts">`)**: Preview code runs in an opaque origin isolated from the Manifest Studio host origin. Communication uses structured `window.postMessage` payloads filtered by message type.
2. **Web-JS Network Lockdown**: When compiling a v1.0 module to `web-js` without the `net` capability, `compileMIRToWebJS` injects an immediate runtime guard disabling `fetch`, `XMLHttpRequest`, `WebSocket`, and `EventSource` before module code runs.
3. **Server-Side Secret Isolation (`server.ts`)**: `HELIUS_API_KEY` is read exclusively in the Express backend (`/api/solana/rpc`) and is never exposed in `VITE_*` client environment variables.

---

## 5. Unified Contract Security & Atomic Transaction Semantics (Stage 12)

1. **Contract Capabilities (`state`, `token`, `event`)**:
   - Persistent `self` / `StateMap` access requires `state`; `token.deposit` / `token.transfer` requires `token`; `emit` requires `event`.
   - `denies [token]` or `denies [state]` / `denies [event]` overrides `requires` and `provides` (`E_CAP_DENIED`), blocking unauthorized asset transfers or storage mutation across the entire call graph.
2. **Signer Anti-Forgery (`Signer<Address>` -> `E_SIGNER_FORGERY`)**: Plain `Address` variables cannot satisfy a parameter expecting `Signer<Address>`, and `ContractExecutionSession` / EVM / TON / Solana / Move runtimes verify transaction caller authorization before entering `signer`-guarded methods.
3. **Read-Only `view` & `payable` Separation**: `TypeChecker` rejects any persistent write, `StateMap.set`/`remove`, `emit`, `token.*` call, or mutating helper invocation inside `view fn` (`E_VIEW_MUTATION`), and rejects `token.deposit` outside `payable entry fn` (`E_NOT_PAYABLE`).
4. **Atomic Revert & Snapshot Rollback (`check ... else fail`)**: Any failed `check ... else fail`, `E_INSUFFICIENT_CONTRACT_BALANCE`, `E_INSUFFICIENT_ATTACHED_VALUE`, `E_ALREADY_INITIALIZED`, or integer overflow aborts the transaction immediately and rolls back all contract state fields, `StateMap` entries, token balances, and emitted event logs to their pre-call snapshot.

