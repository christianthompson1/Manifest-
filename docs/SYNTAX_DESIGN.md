# Manifest Syntax Design — Canonical Dual-Profile Specification (Stage 12)

Manifest is **one general-purpose programming language** with **two surface syntax profiles** (`professional` and `beginner`) that compile through a single canonical AST (`SemanticModule`) and Typed MIR (`MIRModule`).

Ordinary programs, web applications, backend services, systems utilities, and chain-neutral smart contracts share the exact same keywords, type system, expressions, statements, capability model, and standard library.

---

## 1. Design Principles

1. **One Canonical Core**: Neither profile is a separate language. Beginner and Professional profiles parse into identical `SemanticModule` nodes, undergo identical type checking and capability verification, and lower into byte-for-byte identical Typed MIR.
2. **Chain-Neutral Domain Declarations**: Smart contracts use `contract` (Professional) and `CONTRACT` (Beginner) inside ordinary modules. Target selection (`mvm`, `evm-solidity`, `solana-sbf`, `move`, `ton-tact`) happens at compile time—never via chain-locked syntax dialects.
3. **Zero Legacy `v0.x` Wrappers**: Legacy `APP`, `PAGE`, top-level `STATE x TO y`, `ACTION`, `WHEN CLICK`, `USE WEB`, and `USE SOLANA` remain permanently removed (`E_LEGACY_V0_REMOVED`). Persistent `state` / `STATE` blocks are valid **only** inside a `contract` / `CONTRACT` declaration.

---

## 2. Side-by-Side Syntax Comparison

### 2.1 Module Header, Capabilities & Ordinary Code

| Construct | Professional Profile | Beginner Profile |
|---|---|---|
| Module declaration | `module escrow;` | `MODULE escrow` |
| Capabilities | `requires [token, state, event];` | `REQUIRES token, state, event` |
| Capability denials | `denies [net, fs];` | `DENIES net, fs` |
| Capability metadata | `provides [escrow_v1];` | `PROVIDES escrow_v1` |
| Function | `fn fee(amt: i64) -> i64 { return amt / 100; }` | `FUNCTION fee(amt: Int) RETURNS Int ... END` |
| Bindings | `let x: i64 = 1; let mut y: i64 = 2;` | `LET x: Int = 1` / `LET MUTABLE y: Int = 2` |
| Assignment | `y = y + 1;` | `SET y TO y + 1` |

---

### 2.2 Smart Contracts (`contract` / `CONTRACT`)

Both profiles support the **7 first-class contract concepts**:
1. Persistent `state` block (`state { ... }` / `STATE ... END`)
2. Typed `event` declarations + `emit` statements
3. Public `entry fn` / `ENTRY FUNCTION`
4. Read-only `view fn` / `VIEW FUNCTION`
5. Authenticated `signer` parameters (`signer caller: Address` / `SIGNER caller: Address`)
6. `payable entry fn` / `PAYABLE ENTRY FUNCTION`
7. One-time `init fn` / `INIT FUNCTION`

And all **4 chain-neutral contract primitives**:
- `Address` & `Signer<Address>` (`signer param: Address`)
- `StateMap<K, V>` (`get`, `set`, `remove`, `contains`)
- `token.deposit(...)` / `token.transfer(...)`
- `check <cond> else fail <ErrExpr>` / `CHECK <cond> ELSE FAIL <ErrExpr>`

#### Professional Profile Example
```manifest
module escrow_vault;
requires [state, token, event];

contract EscrowVault {
    state {
        arbiter: Address;
        balances: StateMap<Address, i64>;
        locked_total: i64;
    }

    error Unauthorized();
    error InsufficientFunds(requested: i64);
    error InvalidAmount();

    event Deposited(sender: Address, amount: i64);
    event Released(recipient: Address, amount: i64);

    init fn initialize(signer owner: Address) {
        self.arbiter = owner;
        self.locked_total = 0;
    }

    payable entry fn deposit(signer sender: Address, amount: i64) {
        check amount > 0 else fail InvalidAmount();
        token.deposit(sender, amount);
        let cur: i64 = self.balances.get(sender);
        self.balances.set(sender, cur + amount);
        self.locked_total = self.locked_total + amount;
        emit Deposited(sender, amount);
    }

    entry fn release(signer authority: Address, recipient: Address, amount: i64) {
        check authority == self.arbiter else fail Unauthorized();
        check amount > 0 else fail InvalidAmount();
        let cur: i64 = self.balances.get(recipient);
        check cur >= amount else fail InsufficientFunds(amount);
        self.balances.set(recipient, cur - amount);
        self.locked_total = self.locked_total - amount;
        token.transfer(recipient, amount);
        emit Released(recipient, amount);
    }

    view fn balance_of(owner: Address) -> i64 {
        return self.balances.get(owner);
    }

    view fn total_locked() -> i64 {
        return self.locked_total;
    }
}
```

#### Beginner Profile Equivalent
```manifest
MODULE escrow_vault
REQUIRES state, token, event

CONTRACT EscrowVault
    STATE
        arbiter: Address
        balances: StateMap<Address, Int>
        locked_total: Int
    END

    ERROR Unauthorized()
    ERROR InsufficientFunds(requested: Int)
    ERROR InvalidAmount()

    EVENT Deposited(sender: Address, amount: Int)
    EVENT Released(recipient: Address, amount: Int)

    INIT FUNCTION initialize(SIGNER owner: Address)
        SET self.arbiter TO owner
        SET self.locked_total TO 0
    END

    PAYABLE ENTRY FUNCTION deposit(SIGNER sender: Address, amount: Int)
        CHECK amount > 0 ELSE FAIL InvalidAmount()
        token.deposit(sender, amount)
        LET cur: Int = self.balances.get(sender)
        self.balances.set(sender, cur + amount)
        SET self.locked_total TO self.locked_total + amount
        EMIT Deposited(sender, amount)
    END

    ENTRY FUNCTION release(SIGNER authority: Address, recipient: Address, amount: Int)
        CHECK authority == self.arbiter ELSE FAIL Unauthorized()
        CHECK amount > 0 ELSE FAIL InvalidAmount()
        LET cur: Int = self.balances.get(recipient)
        CHECK cur >= amount ELSE FAIL InsufficientFunds(amount)
        self.balances.set(recipient, cur - amount)
        SET self.locked_total TO self.locked_total - amount
        token.transfer(recipient, amount)
        EMIT Released(recipient, amount)
    END

    VIEW FUNCTION balance_of(owner: Address) RETURNS Int
        RETURN self.balances.get(owner)
    END

    VIEW FUNCTION total_locked() RETURNS Int
        RETURN self.locked_total
    END
END
```

---

## 3. Canonical Type Aliases Across Profiles

| Beginner Type | Professional Canonical Type | Semantics |
|---|---|---|
| `Int` | `i64` | Checked 64-bit signed integer |
| `Float` | `f64` | 64-bit IEEE-754 float |
| `Bool` | `bool` | Strict boolean (`true` / `false`) |
| `Text` | `str` | Immutable UTF-8 string |
| `Bytes` | `bytes` | Byte buffer |
| `Address` | `Address` | Chain-neutral account/principal identifier |
| `SIGNER p: Address` | `signer p: Address` | Authenticated caller authority (`Signer<Address>`) |
| `StateMap<K, V>` | `StateMap<K, V>` | Contract persistent key-value storage map |
| `Void` | `void` | Unit return type |
| `Result<T, E>` | `Result<T, E>` | Explicit recoverable result |

---

## 4. Bidirectional Lossless Formatting

`formatManifestSource(source, 'professional' | 'beginner')` converts any valid v1.0 module—including `contract` / `CONTRACT` declarations, persistent `state`, `error`, `event`, `init` / `entry` / `payable entry` / `view` methods, `signer`, `emit`, and `check ... else fail`—losslessly between profiles with identical Typed MIR output.
