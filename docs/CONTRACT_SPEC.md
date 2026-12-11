# Manifest Contract Specification — Stage 12 Canonical Contract Model

This specification defines the authoritative static semantics, intermediate representation (`ContractMIR`), runtime execution rules, capability enforcement, and multi-chain target lowering for Manifest contracts.

---

## 1. Unified Architecture Invariant

Smart contracts are **not** a separate DSL or Solana-only parser (`PROGRAM`). A Manifest contract lives inside a standard `SemanticModule` (`ast-v2.ts`) and lowers into `ContractMIR` inside `MIRModule` (`typed-ir.ts`).

The same canonical AST and Typed MIR drive:
- **Manifest Virtual Machine (`mvm`)**: Stateful `ContractExecutionSession` + bytecode execution with atomic transaction rollback.
- **EVM Solidity (`evm-solidity`)**: Multi-method Solidity contract compiled with `solc` and executed across real transactions in `@ethereumjs/evm`.
- **Solana (`solana-sbf`)**: Anchor Rust (`#[program]`, `#[account]`, `#[error_code]`, `#[event]`, PDA mappings) + IDL JSON + `SolanaSimulator`.
- **Move (`move`)**: Aptos Move module (`has key` resource struct, `aptos_std::table::Table`, `&signer`, `#[view]`).
- **TON Tact (`ton-tact`)**: Tact `contract` (`map<K, V>`, `receive(...)`, `get fun`, `require(...)`) compiled with `@tact-lang/compiler` and executed on `@ton/sandbox`.
- **Non-chain targets (`web-js`, `wasm`, `native`)**: Emit explicit diagnostics (`E_WEBJS_UNSUPPORTED_CONTRACT`, `E_WASM_UNSUPPORTED_CONTRACT`, `E_NATIVE_UNSUPPORTED_CONTRACT`) whenever a module contains persistent contract state/tokens/chain semantics—never silently dropping contract AST or MIR nodes.

Legacy standalone `PROGRAM ... END` remains recognized as a deprecated Solana migration source form for backward compatibility, while `migrateLegacyProgramToContract()` / `v0-to-v1-migrator.ts` translates `PROGRAM` constructs into canonical `contract` / `CONTRACT` syntax.

---

## 2. The Seven First-Class Contract Concepts

### 2.1 Persistent `state` Block
- Declared once at the top of a `contract` (`state { ... }`) / `CONTRACT` (`STATE ... END`).
- Distinct from local `let` / `let mut` variables: persists across transactions/calls in contract storage.
- Accessed inside contract methods as `self.<field>` (and reads/writes are tracked as `state` capability effects).
- Default zero-values for uninitialized fields (if not assigned in `init`): `i64 -> 0`, `bool -> false`, `str -> ""`, `Address -> "0x0"`, `StateMap<K, V> -> empty map`.

### 2.2 Typed `error` & `event` Declarations + `emit`
- Errors: `error InsufficientFunds(requested: i64);` (canonical error signature checked at `check ... else fail`).
- Events: `event Deposited(sender: Address, amount: i64);`
- Emission: `emit Deposited(sender, amount);`
  - Compiler validates event existence (`E_UNKNOWN_EVENT`), arity, and field types (`E_EVENT_ARG_MISMATCH`).
  - Emitting an event requires the `event` effect/capability and is **forbidden** inside `view fn`.
  - When a transaction aborts (via `check ... else fail` or runtime trap), all emitted events in that transaction are atomically discarded.

### 2.3 `entry fn` (Public State-Mutating Entrypoints)
- Callable externally as state-changing transactions.
- May read/write `self` persistent state, mutate `StateMap`, `emit` events, and perform `token.transfer` / `check ... else fail`.
- Non-`payable` `entry fn` **cannot** call `token.deposit(...)` (`E_NOT_PAYABLE`).

### 2.4 `view fn` (Pure Read-Only Queries)
- Callable without committing state changes.
- **Static enforcement (`E_VIEW_MUTATION`)**: TypeChecker statically rejects inside any `view fn`:
  - Assignments to `self.<field>`
  - `StateMap.set(...)` or `StateMap.remove(...)`
  - `emit ...`
  - `token.deposit(...)` or `token.transfer(...)`
  - Calling any non-`view` contract method (`init`, `entry`, `payable entry`, or mutating `helper` method)
  - Declaring `payable` on a `view fn`

### 2.5 Authenticated `signer` Parameters
- Syntax: `signer caller: Address` (Professional) or `SIGNER caller: Address` (Beginner).
- Semantic type: `Signer<Address>` (authenticated principal whose signature/authority is verified by the runtime/chain before method entry).
- A `signer` parameter can be compared against `Address` values (`caller == self.arbiter`) and passed where an `Address` or `Signer<Address>` is expected, **but a plain `Address` variable cannot satisfy a parameter expecting `Signer<Address>`** (`E_SIGNER_FORGERY`).
- On `evm-solidity`, multiple distinct `signer` parameters on a single entry method produce an explicit diagnostic (`E_EVM_MULTIPLE_SIGNERS`), since EVM transactions expose a single `msg.sender`.

### 2.6 `payable entry fn` (Explicit Value/Token Deposit Gate)
- Only `payable entry fn` (or `PAYABLE ENTRY FUNCTION`) may invoke `token.deposit(...)` (`E_NOT_PAYABLE`).
- `view` and `init` functions cannot call `token.deposit` unless explicitly marked payable (for `view`, always forbidden).
- Target lowering:
  - EVM: `payable` Solidity modifier + `msg.value` check.
  - TON: Tact `receive(...)` handling `context().value`.
  - MVM: Host/transaction `attachedValue` deposit check.

### 2.7 One-Time `init fn` (Initializer Guard)
- At most one `init fn` / `INIT FUNCTION` per contract (`E_MULTIPLE_INIT`).
- Executed once during contract deployment/initialization.
- Protected against re-initialization at runtime across all targets (`_initialized` guard on EVM/TON/Move/Solana/MVM => `E_ALREADY_INITIALIZED`).
- Subsequent calls to `entry` / `view` before initialization (or second call to `init`) fail deterministically.

---

## 3. Chain-Neutral Runtime Primitives

### 3.1 `StateMap<K, V>`
- Key-value persistent mapping type (`K`: `i64 | u64 | str | Address | bool`, `V`: primitive or struct value).
- Methods:
  - `.get(key) -> V` (returns default zero-value for `V` if key absent)
  - `.contains(key) -> bool`
  - `.set(key, value) -> void` (mutates contract state; forbidden in `view`)
  - `.remove(key) -> void` (mutates contract state; forbidden in `view`)
- **Restriction (`E_STATEMAP_OUTSIDE_CONTRACT`)**: `StateMap<K, V>` is legal **only** as a field inside a contract's persistent `state` block. Using `StateMap` in local variables, function parameters, or standalone `struct` declarations is rejected statically.
- **Target constraints**:
  - MVM: Built-in snapshot-backed map in `ContractExecutionSession`.
  - EVM: Lowered to `mapping(K => V)`.
  - TON: Lowered to Tact `map<K, V>`.
  - Move: Lowered to `aptos_std::table::Table<K, V>`.
  - Solana: Single-key `StateMap` generates PDA-indexed account storage (`#[account(seeds = [...])]`); unsupported multi-level or nested `StateMap` produces an explicit diagnostic (`E_SOLANA_UNSUPPORTED_STATEMAP`)—never silently dropped.

### 3.2 `token.deposit` & `token.transfer`
- **`token.deposit(from: Signer<Address>, amount: i64) -> void`**:
  - Requires `token` capability and a `payable` entrypoint.
  - Rejects negative/zero or overflowing amounts; verifies attached value (`attachedValue >= amount`) or debits `from`'s ledger balance cleanly into the contract vault.
- **`token.transfer(to: Address, amount: i64) -> void`**:
  - Requires `token` capability and a non-`view` method.
  - Checked arithmetic (`amount >= 0`, `contractBalance >= amount`, checked addition to recipient); fails atomically with rollback if balance is insufficient (`E_INSUFFICIENT_CONTRACT_BALANCE`).

### 3.3 `check <cond> else fail <ErrExpr>`
- `<cond>` MUST statically typecheck as `bool` (`E_CHECK_CONDITION_TYPE`).
- `<cond>` MUST be evaluated **exactly once** before branching (enforced in MIR lowering via temporary binding if non-trivial).
- `<ErrExpr>` MUST reference a declared `error` constructor matching its parameter arity/types (`E_UNKNOWN_ERROR` / `E_ERROR_ARG_MISMATCH`), or a `str` message.
- On `cond == false`: execution aborts immediately with a structured `ContractRevertError` preserving error name, formatted arguments, and source `(line, column)`, triggering **atomic rollback** of all contract state fields, `StateMap` writes, token balances, and event logs produced during that call.

---

## 4. Capabilities & Effect Enforcement

Contract calls obey Manifest's capability model (`requires`, `provides`, `denies`):
- Recognized contract capabilities: `state`, `token`, `event` (in addition to general host capabilities).
- `provides [...]` remains **strictly metadata-only**—declaring `provides [token]` does **not** grant `token` permission if `requires [token]` is omitted.
- Parent or module `denies [...]` overrides everything (`E_CAPABILITY_DENIED` / `E_CAPABILITY_CONTRADICTION`), e.g. `denies [token]` rejects `token.deposit` / `token.transfer` anywhere in the module or contract.
- `effects(...)` clauses on contract methods are checked transitively just like regular functions.

---

## 5. Compiler Engine Synchronization & Host Toolchain Boundaries

- **Frontend Engine Dispatch**: General-purpose v1.0 modules compile through the prebuilt Rust WASM compiler (`public/wasm/mvm_wasm.wasm`). When source code or workspace imports contain Stage 12 unified contract syntax (`contract` / `CONTRACT`, `StateMap`, `Signer<Address>`, `token.deposit` / `token.transfer`, `check ... else fail`), `rust-engine.ts` dispatches to `stage12-engine.ts` (`manifest-stage12-compiler`) so unified contract AST/TypeChecker/Capability/ContractMIR pipelines operate even when the host environment lacks `cargo`/`wasm-pack` to rebuild `mvm_wasm.wasm`. Native Rust `mvm/crates/manifest-compiler` parity and `.wasm` rebuild should be run via `npm run mvm:build:wasm` on a Rust toolchain host.
- **Verified Embedded Chain Toolchains**: `evm-solidity` (`solc` + `@ethereumjs/evm`) and `ton-tact` (`@tact-lang/compiler` + `@ton/sandbox`) execute real multi-transaction contract compilation and VM calls in Node/CLI/server environments.
- **External Host CLIs Required**: Emitting Solana `.so` SBF artifacts requires external `cargo-build-sbf` / `anchor`, and compiling/executing Aptos Move bytecode requires external `aptos` / `move` / `sui` on host `PATH`.

---

## 6. Canonical Syntax & Usage Examples Across Profiles

### 6.1 Ordinary Manifest Application Function (MVM / Web-JS / Native / WASM)
```manifest
module greeting_app;
requires console;

fn greet(name: str) -> str {
    return "Hello, " + name;
}

fn main() -> i64 effects(console) {
    console.print(greet("Manifest"));
    return 0;
}
```

### 6.2 Ordinary Manifest Backend Handler
```manifest
module api_handler;
requires console, crypto;
denies net;

import { res_ok, format_http_wire } from "manifest/server";

fn handle_health() -> str effects(crypto) {
    return format_http_wire(res_ok(std::crypto::sha256("healthy")));
}
```

### 6.3 Unified Contract (`state`, `event`, `init`, `payable entry`, `view`, `Signer`, `StateMap`, `token`, `check ... else fail`)

**Professional Profile (`examples/contracts/canonical_vault_pro.manifest`):**
```manifest
module vault;
requires state, token, event;

export contract Vault {
    state {
        owner: Address;
        balances: StateMap<Address, i64>;
    }
    error ZeroAmount();
    error InsufficientBalance(available: i64, needed: i64);
    event Deposited(sender: Address, amount: i64);

    init fn initialize(signer owner: Address) effects(state) {
        self.owner = owner;
    }

    payable entry fn deposit(signer sender: Address, amount: i64) effects(state, token, event) {
        check amount > 0 else fail ZeroAmount();
        token.deposit(sender, amount);
        self.balances.set(sender, self.balances.get(sender) + amount);
        emit Deposited(sender, amount);
    }

    entry fn withdraw(signer caller: Address, recipient: Address, amount: i64) effects(state, token) {
        let bal: i64 = self.balances.get(caller);
        check bal >= amount else fail InsufficientBalance(bal, amount);
        self.balances.set(caller, bal - amount);
        token.transfer(recipient, amount);
    }

    view fn balance_of(account: Address) -> i64 effects(state) {
        return self.balances.get(account);
    }
}
```

**Beginner Profile (`examples/contracts/canonical_vault_beg.manifest`):**
```manifest
MODULE vault
REQUIRES state, token, event

EXPORT CONTRACT Vault
    STATE
        owner: Address
        balances: StateMap<Address, Int>
    END
    ERROR ZeroAmount()
    ERROR InsufficientBalance(available: Int, needed: Int)
    EVENT Deposited(sender: Address, amount: Int)

    INIT FUNCTION initialize(SIGNER owner: Address) EFFECTS state
        SET self.owner TO owner
    END

    PAYABLE ENTRY FUNCTION deposit(SIGNER sender: Address, amount: Int) EFFECTS state, token, event
        CHECK amount > 0 ELSE FAIL ZeroAmount()
        token.deposit(sender, amount)
        self.balances.set(sender, self.balances.get(sender) + amount)
        EMIT Deposited(sender, amount)
    END

    VIEW FUNCTION balance_of(account: Address) RETURNS Int EFFECTS state
        RETURN self.balances.get(account)
    END
END
```


