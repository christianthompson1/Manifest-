# Manifest Package & Dependency Management Specification

**Status:** Normative Specification — Manifest v1.0 / Stage 11  
**Core Implementation:** `manifest-core/src/package/` (`package-types.ts`, `package-manager.ts`, `dependency-resolver.ts`, `registry-provider.ts`, `archive-validator.ts`, `package-cache.ts`, `semver.ts`)  
**Studio Integration:** `src/studio/sidebar/Sidebar.tsx` (Packages & Offline Cache View)  
**CLI Tooling:** `manifest-core/src/cli.ts` (`manifest package <subcommand>`, `manifest add`, `manifest remove`)

---

## 1. Package Architecture Overview

Manifest projects declare metadata, exports, dependencies, targets, and explicit host capability policies in `manifest.toml`. A deterministic v2 lockfile (`manifest.lock`) records exact resolved SemVer versions, immutable 40-character GitHub commit SHAs, archive provenance URLs, required package capabilities, and real FIPS 180-4 SHA-256 digests (`sha256:...`).

```
project-root/
├── manifest.toml          # Authoritative package manifest & capability policy
├── manifest.lock          # Deterministic v2 dependency graph, commit pins & SHA-256 checksums
├── src/
│   └── main.manifest      # Module entry point
└── build/                 # Compiler artifacts (.mbc, .wasm, .js)
```

---

## 2. Manifest Format (`manifest.toml`)

```toml
[package]
name = "my-service"
namespace = "acme"
version = "0.1.0"
manifest-version = "1.0.0"
runtime-version = ">=1.0.0"
description = "High-performance service in Manifest"
authors = ["Manifest Developer <dev@manifest.lang>"]
license = "MIT"
entry = "src/main.manifest"
targets = ["mvm", "web-js"]

[exports]
"." = "src/main.manifest"

[dependencies]
std-core = "^1.0.0"
json = "^1.0.0"
"github:acme/widget" = "v1.2.0"

[dev-dependencies]
std-collections = "^1.0.0"

[optional-dependencies]
std-math = "^1.0.0"

[capabilities]
console = true
crypto = true
net = false

[provided-services]
digest_service = true

[build]
target = "mvm"
out-dir = "build"
strict-capabilities = true
```

---

## 3. Lockfile v2 & Cryptographic Provenance (`manifest.lock`)

Lockfile v2 uses real FIPS 180-4 SHA-256 (`sha256BytesHex` / `sha256Utf8Hex`) computed over package archives and canonical manifests:

```json
{
  "lockfileVersion": 2,
  "packages": {
    "github:acme/widget": {
      "version": "1.2.0",
      "integrity": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "source": "github",
      "provider": "github",
      "repository": "acme/widget",
      "ref": "v1.2.0",
      "resolvedCommit": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      "archiveUrl": "https://api.github.com/repos/acme/widget/zipball/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      "requiredCapabilities": ["crypto"],
      "resolvedAt": "2026-11-30T00:00:00.000Z",
      "dependencies": {}
    }
  }
}
```

### GitHub Immutable Resolution Rules
- **Ref Resolution**: Release tags (e.g. `v1.2.0`) resolve via GitHub REST API to exact 40-character lowercase commit SHAs; direct 40-char commit SHAs are accepted directly.
- **Floating Branch Rejection (`E_UNPINNED_REFERENCE`)**: Unpinned branch references such as `main`, `master`, `dev`, or `HEAD` are rejected fail-closed.
- **Token Handling**: Optional `GITHUB_TOKEN` is accessed exclusively in Node.js CLI/server contexts (`process.env`) and is never bundled or leaked to client/browser environments.

---

## 4. Security Guards & Archive Validation

1. **Untrusted Archive Validator (`archive-validator.ts`)**:
   - Verifies zip archive SHA-256 checksum (`E_INTEGRITY_MISMATCH` on tamper).
   - Rejects path traversal entries (`..`, leading `/`, backslash `\`, drive letters `C:`, NUL/control characters -> `E_UNSAFE_ARCHIVE`).
   - Rejects POSIX symlinks (`(unixPermissions & 0o170000) === 0o120000` -> `E_UNSAFE_ARCHIVE`).
   - Enforces zip-bomb resource limits (10 MB compressed, 32 MB total uncompressed, 5 MB single file, 500 max entries).
   - Never executes `install.sh` / `postinstall.*` hooks; strips/records ignored hook paths.
2. **Capability Conflict & Escalation Guard (`E_PACKAGE_CAPABILITY_CONFLICT`)**:
   - Inspects `[required-capabilities]` from registry metadata and extracted package `manifest.toml`.
   - Rejects any direct or transitive dependency requesting a capability denied (`cap = false` / `[denied-capabilities]`) or absent from `[capabilities]` when a capability section or `strict-capabilities` policy is present.
3. **SemVer Cycle & Conflict Detection**:
   - Enforces `E_CIRCULAR_DEPENDENCY` and `E_DEPENDENCY_CONFLICT` with deterministic alphabetical dependency ordering.

---

## 5. Persistent Offline Package Cache

- **Browser Studio**: Persists verified `.zip` archives and metadata in IndexedDB via `idb-keyval` (`IndexedDbPackageCache`).
- **Node CLI**: Persists archives under `$MANIFEST_CACHE_DIR` or `~/.manifest/cache/packages/` (`FilesystemPackageCache`).
- **Read Verification**: Recomputes SHA-256 over cached bytes on every lookup, automatically evicting corrupted artifacts with `E_INTEGRITY_MISMATCH`. Offline installs fail explicitly with `E_PACKAGE_OFFLINE_UNCACHED` when required artifacts are absent from cache.

---

## 6. CLI Commands

```bash
manifest package init [name]
manifest package add <pkg|github:owner/repo@ref> [version]
manifest package remove <pkg>
manifest package install [--offline]
manifest package update [pkg]
manifest package list
manifest package tree
manifest package verify [--strict]
manifest package cache [list|path|verify]
manifest package clean

# Shorthand aliases:
manifest add <pkg> [version]
manifest remove <pkg>
```
