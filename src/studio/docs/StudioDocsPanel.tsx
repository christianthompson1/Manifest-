/**
 * Manifest Studio - Comprehensive In-IDE Documentation Panel
 * (src/studio/docs/StudioDocsPanel.tsx)
 *
 * Provides developers with an in-depth, indexed technical guide covering:
 * - Language syntax & dual profile comparison (Beginner vs Professional)
 * - Primitive and algebraic types, functions, modules, error handling
 * - Standard library modules (std::*), capabilities & transitive effects
 * - Portable bytecode (.mbc), Rust MVM, and execution controls
 * - Declarative Web, asynchronous Backend HTTP server, and Solana smart contracts
 * - Asset management (`assets/...`), targets, testing, and troubleshooting
 */

import React, { useState } from 'react';
import {
  BookOpen,
  Search,
  Code2,
  Copy,
  Check,
  ChevronRight,
  ExternalLink,
  Layers,
  Terminal,
  Cpu,
  Globe,
  Server,
  Coins,
  ShieldCheck,
  FileCode,
  ArrowRight,
} from 'lucide-react';

interface DocSection {
  id: string;
  number: number;
  title: string;
  category: string;
  summary: string;
  content: string;
  exampleCode?: string;
  exampleTarget?: string;
}

const DOC_SECTIONS: DocSection[] = [
  {
    id: 'getting-started',
    number: 1,
    title: 'Getting Started with Manifest',
    category: 'Fundamentals',
    summary: 'Overview of the Manifest language architecture, workspace files, and build commands.',
    content: `Manifest is a human-readable general-purpose programming language designed to unify software development across web applications, backend services, systems software, and blockchain programs.

A standard project contains:
- manifest.toml: Package metadata, dependencies, and target configuration.
- src/main.manifest: Application entry point.
- assets/: Project assets (images, audio, video, fonts, data).
- build/: Target compilation outputs (.mbc, .js, .wasm, .rs, .idl.json).`,
    exampleCode: `module hello_world;

requires [console];

fn main() -> i64 effects(console) {
    console.print("Hello from Manifest v1.0!");
    return 0;
}`,
    exampleTarget: 'mvm',
  },
  {
    id: 'syntax-profiles',
    number: 2,
    title: 'Dual Syntax Profiles: Beginner & Professional',
    category: 'Syntax',
    summary: 'How Beginner and Professional profiles compile into the same canonical AST and MIR.',
    content: `Manifest maintains one language architecture with two surface profiles:
1. Beginner Profile: Human-readable keywords (MODULE, FUNCTION, LET, SET, IF, LOOP, END).
2. Professional Profile: Concise C/Rust-style syntax (module, fn, let mut, if, for, match).

Both profiles compile into byte-for-byte identical Typed Intermediate Representation (MIR) and execute with identical semantics. Studio includes an automatic formatter to convert between profiles.`,
    exampleCode: `// Professional Profile
module math_demo;
fn double_val(x: i64) -> i64 {
    return x * 2;
}

// Beginner Profile Equivalent
MODULE math_demo
FUNCTION double_val(x: i64) -> i64
    RETURN x * 2
END`,
    exampleTarget: 'mvm',
  },
  {
    id: 'types',
    number: 3,
    title: 'Type System & Data Structures',
    category: 'Language Core',
    summary: 'Primitives (i64, f64, bool, str, bytes), structs, and sum-type enums.',
    content: `Manifest features a sound static type system:
- Primitives: i64 (checked 64-bit integer), f64 (floating point), bool, str (UTF-8), bytes (byte buffers).
- Compound: Array<T>, Map<K, V>, Structs with named fields.
- Sum-Types (Enums): Algebraic data types matching pattern branches.`,
    exampleCode: `enum Status {
    Pending,
    Active(u64),
    Failed(str),
}

struct User {
    id: i64,
    name: str,
    active: bool,
}`,
    exampleTarget: 'mvm',
  },
  {
    id: 'capabilities',
    number: 4,
    title: 'Capabilities & Transitive Effects',
    category: 'Security',
    summary: 'Static and runtime security model with requires, provides, denies, and effects clauses.',
    content: `Security is foundational in Manifest. A program or module cannot access privileged host providers (console, time, fs, net, db, or crypto) unless explicitly permitted:
- requires [net, fs.read]: Declares host capabilities requested by the module (hierarchical: fs covers fs.read and fs.write, while fs.read never escalates to fs.write).
- provides [service_name]: Declares module-provided metadata only. It NEVER authorizes or substitutes for requires.
- denies [net]: Explicitly forbids capability access within the module and across any imported dependency graph (overrides requires and provides).
- fn calculate() -> str effects(crypto): Verified statically across call chains and enforced at runtime by HostProviderRegistry with VFS path checks and per-run quotas.`,
    exampleCode: `module secure_vault;

requires [console, crypto];
provides [digest_service];
denies [net, fs];

fn hash_data(input: str) -> str effects(crypto) {
    return crypto.hash(input);
}`,
    exampleTarget: 'mvm',
  },
  {
    id: 'mvm-bytecode',
    number: 5,
    title: 'Manifest Virtual Machine (MVM) & Bytecode',
    category: 'Runtime',
    summary: 'The portable .mbc v1.0 binary format, static verification, and Rust MVM execution.',
    content: `The Manifest Virtual Machine is a stack-based runtime implemented in native Rust (mvm-core).
Bytecode containers (.mbc) begin with the magic header MBC\\0 followed by version tables, constant pools, and function bytecode.

Security verifiers statically check:
- Valid instruction boundaries and opcodes
- Stack underflow prevention before execution
- Valid jump targets inside function bounds
- Bounded execution fuel to halt infinite loops`,
    exampleCode: `// Run via CLI:
// manifest build --target mvm
// manifest run build/main.mbc`,
    exampleTarget: 'mvm',
  },
  {
    id: 'web-framework',
    number: 6,
    title: 'Web Framework, Polyglot Workspaces & Foreign Interop',
    category: 'Web',
    summary: 'Canonical manifest/web & manifest/json modules, polyglot HTML/Tailwind/TS/WASM workspaces, and 6-tier foreign interop.',
    content: `Canonical Manifest Web apps compile through the authoritative Rust compiler using "manifest/web" and "manifest/json":
- Safe DOM mounting: Programs emitting <!--MANIFEST_DOM:...--> mount into #manifest-root with sanitizeRenderedHtmlFragment() stripping active <script>, on*, and javascript: vectors.
- Polyglot Web Projects: index.html workspaces seamlessly combine offline Tailwind utility CSS, TypeScript (transpiled via /api/web/transpile-ts), workspace .wasm modules, and <script type="application/manifest" src="..."> files.
- 6-Tier Foreign Interop & Escape Hatches: browser-js, nodejs-pkg, native-ffi, wasm-module, http-rpc, and external-runtime require explicit EscapeHatchContract limits with inheritsManifestGuarantees: false.`,
    exampleCode: `module polyglot_widget;
requires console;

import { WebRoute, resolve_web_route, render_manifest_mount_marker } from "manifest/web";
import { json_field, json_object } from "manifest/json";

fn main() -> i64 effects(console) {
    let routes: Array<WebRoute> = [
        WebRoute { path: "/", title: "Dashboard", view: "home" }
    ];
    let home: WebRoute = resolve_web_route(routes, "/");
    let meta: str = json_object([json_field("route", home.path)]);
    console.print(render_manifest_mount_marker(home.path, home.title, "<div>" + meta + "</div>"));
    return 0;
}`,
    exampleTarget: 'web-js',
  },
  {
    id: 'backend-http',
    number: 7,
    title: 'Backend HTTP Services & Capability-Gated Routes',
    category: 'Backend',
    summary: 'Canonical manifest/server handlers executed on Rust MVM via ManifestHttpServer, manifest serve, and /api/backend/run.',
    content: `Backend services are written in canonical Manifest using "manifest/server" and "manifest/json", compiled to .mbc bytecode, and executed safely via Rust MVM:
- CLI Serving: Run \`manifest serve src/main.manifest --port 4000 --allow console,net,crypto\` to bind a real OS HTTP server via ManifestHttpServer.
- Host Policy Enforcement: Modules requiring 'net' or other host capabilities not granted by host policy fail deterministically with HTTP 403 CapabilityDenied.
- Studio Bounded Execution: POST /api/backend/run tests backend handlers inside capability-bounded MVM runs without exposing server secrets or host filesystem access.`,
    exampleCode: `module api_service;
requires console, crypto;
denies net;

import { res_ok, format_http_wire } from "manifest/server";
import { json_field, json_object } from "manifest/json";

fn main() -> i64 effects(console, crypto) {
    let digest: str = std::crypto::sha256("manifest-api");
    let body: str = json_object([json_field("digest", digest)]);
    console.print(format_http_wire(res_ok(body)));
    return 0;
}`,
    exampleTarget: 'mvm',
  },
  {
    id: 'solana-smart-contracts',
    number: 8,
    title: 'Solana & Multi-Chain Contract Targets',
    category: 'Blockchain',
    summary: 'Deploying canonical Manifest contracts across MVM, EVM Solidity, TON Tact, Solana Anchor, and Aptos Move.',
    content: `Manifest supports multi-chain smart contract development from one unified contract model (plus legacy PROGRAM migration support):
1. Write chain-neutral contract logic with state, error, event, init fn, entry fn, view fn, payable entry fn, signer, StateMap<K, V>, token.*, and check ... else fail.
2. MVM executes stateful ContractExecutionSession transactions with atomic state/balance/event rollback.
3. EVM Solidity (solc + @ethereumjs/evm) and TON Tact (@tact-lang/compiler + @ton/sandbox) compile and execute multi-tx contract sessions.
4. Solana (solana-sbf) lowers contracts (including single-key StateMap PDAs) to Anchor 0.30+ Rust + IDL JSON; SBF .so builds require cargo-build-sbf.
5. Aptos Move (move) generates Move.toml and resource modules with has key and Table; VM execution requires host aptos/move CLI.`,
    exampleCode: `module solana_counter;
requires [state];

export contract Counter {
    state {
        count: i64;
        authority: Address;
    }
    error Unauthorized(caller: Address);

    init fn initialize(signer authority: Address) {
        self.count = 0;
        self.authority = authority;
    }

    entry fn increment(signer caller: Address) {
        check caller == self.authority else fail Unauthorized(caller);
        self.count = self.count + 1;
    }

    view fn current() -> i64 {
        return self.count;
    }
}`,
    exampleTarget: 'solana-sbf',
  },
  {
    id: 'asset-management',
    number: 9,
    title: 'Project Asset Management & Path Resolution',
    category: 'Tooling',
    summary: 'Organizing images, fonts, audio, and binaries via project-relative assets/... paths.',
    content: `Project assets are stored under assets/ or public/assets/:
- Vector artwork (SVG), raster images (PNG, WebP), audio (MP3, WAV), and fonts (WOFF2, TTF).
- Binary preservation: Assets are stored losslessly in workspace storage.
- Resolution: Manifest source references assets via project-relative paths (e.g. assets/brand/manifest-symbol.svg).
- Directory traversal (../) is blocked at compile time for security.`,
    exampleCode: `module brand_assets;
requires console;

fn main() -> i64 effects(console) {
    let logo_path: str = "assets/brand/manifest-logo-dark.svg";
    console.print("Loaded logo asset: " + logo_path);
    return 0;
}`,
    exampleTarget: 'web-js',
  },
  {
    id: 'standard-library',
    number: 10,
    title: 'Standard Library & Host Providers',
    category: 'Standard Library',
    summary: 'Pure modules (std::core, std::math, std::string, std::collections) and host providers (console, time, fs, net, db, crypto).',
    content: `Pure standard modules resolve virtually through the module resolver and require zero host capabilities:
- std::core: Assertions and identity helpers.
- std::math / math.*: abs, abs_f64, min, max, sqrt, clamp_i64, pow_i64.
- std::string / std::str: upper, lower, trim, contains, len, concat, is_empty.
- std::collections / std::result: Option, Result, stack_len.

Capability-gated host providers (HostProviderRegistry) enforce schema, quota, and sandbox rules:
- console (console.print), time (time.now), fs (fs.read_text, fs.write_text, fs.exists — sandboxed VFS),
- crypto (crypto.hash / std::crypto::sha256), net (net.get), db (db.query — fails cleanly without mock data when unconfigured).`,
    exampleCode: `module stdlib_demo;
requires [crypto];

fn main() -> str effects(crypto) {
    return crypto.hash(str.trim("  manifest  "));
}`,
    exampleTarget: 'mvm',
  },
  {
    id: 'package-manager',
    number: 11,
    title: 'Package Manager, Lockfile v2 & Offline Cache',
    category: 'Tooling',
    summary: 'Expanded manifest.toml schema, GitHub commit-SHA pinning, capability conflict checks, archive validation, and offline cache.',
    content: `Manifest manages dependencies declaratively through manifest.toml and manifest.lock (v2):
- Reproducible Lockfile v2: Records SemVer versions, GitHub immutable 40-char commit SHAs, archive URLs, requiredCapabilities, and FIPS 180-4 SHA-256 checksums.
- Capability Conflict Guard: Blocks packages requiring denied or undeclared host capabilities (E_PACKAGE_CAPABILITY_CONFLICT).
- Untrusted Archive Security: Rejects path traversal (../), symlinks, and zip bombs before extracting; never executes post-install scripts.
- Persistent Offline Cache: Stores verified archives in browser IndexedDB (Studio) or ~/.manifest/cache (CLI) with SHA-256 re-verification on every read.`,
    exampleCode: `// CLI commands:
// manifest package init my-service
// manifest package add github:acme/widget@v1.2.0
// manifest package install --offline
// manifest package tree
// manifest package verify --strict`,
    exampleTarget: 'mvm',
  },
  {
    id: 'unified-contracts',
    number: 12,
    title: 'Unified Smart Contracts & Chain-Neutral Primitives',
    category: 'Blockchain',
    summary: 'Canonical Beginner & Professional contract syntax lowering through ContractMIR across MVM, EVM, TON, Solana, and Move.',
    content: `Stage 12 unifies smart contracts inside the canonical Manifest language and Typed MIR:
- Seven Core Concepts: persistent state { ... }, typed error / event / emit, one-time init fn, state-mutating entry fn, read-only view fn, payable entry fn, and authenticated signer parameters (Signer<Address>).
- Chain-Neutral Primitives: StateMap<K, V> persistent mappings (state-only), token.deposit(signer, amount) / token.transfer(recipient, amount), and single-evaluation check <cond> else fail <Err>.
- Security Invariants: Plain Address cannot forge Signer<Address> (E_SIGNER_FORGERY); view fn cannot mutate state or emit events (E_VIEW_MUTATION); non-payable entry cannot deposit tokens (E_NOT_PAYABLE); failed checks atomically roll back state, balances, and events.
- Non-Chain Targets: web-js, wasm, and native reject contract modules explicitly rather than silently stripping state or chain semantics.`,
    exampleCode: `module vault;
requires [state, token, event];

export contract Vault {
    state {
        owner: Address;
        balances: StateMap<Address, i64>;
    }

    error Unauthorized(caller: Address);
    error InsufficientBalance(available: i64, needed: i64);

    event Deposited(sender: Address, amount: i64);
    event Withdrawn(recipient: Address, amount: i64);

    init fn initialize(signer owner: Address) {
        self.owner = owner;
    }

    payable entry fn deposit(signer sender: Address, amount: i64) {
        check amount > 0 else fail InsufficientBalance(0, amount);
        token.deposit(sender, amount);
        self.balances.set(sender, self.balances.get(sender) + amount);
        emit Deposited(sender, amount);
    }

    entry fn withdraw(signer caller: Address, amount: i64) {
        let bal: i64 = self.balances.get(caller);
        check amount > 0 && bal >= amount else fail InsufficientBalance(bal, amount);
        self.balances.set(caller, bal - amount);
        token.transfer(caller, amount);
        emit Withdrawn(caller, amount);
    }

    view fn balance_of(account: Address) -> i64 {
        return self.balances.get(account);
    }
}`,
    exampleTarget: 'evm-solidity',
  },
];

interface StudioDocsPanelProps {
  onLoadExample?: (code: string, target?: string) => void;
  onShowToast?: (msg: string) => void;
}

export const StudioDocsPanel: React.FC<StudioDocsPanelProps> = ({
  onLoadExample,
  onShowToast,
}) => {
  const [selectedSectionId, setSelectedSectionId] = useState<string>('getting-started');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  const selectedSection = DOC_SECTIONS.find((s) => s.id === selectedSectionId) || DOC_SECTIONS[0];

  const filteredSections = DOC_SECTIONS.filter((s) => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    return s.title.toLowerCase().includes(q) || s.category.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q);
  });

  const handleCopy = (code: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCode(true);
    if (onShowToast) onShowToast('Copied code example');
    setTimeout(() => setCopiedCode(false), 2000);
  };

  return (
    <div className="flex flex-col md:flex-row h-full bg-[#181818] text-[#cccccc] select-none text-xs">
      {/* Table of Contents / Sidebar */}
      <div className="w-full md:w-64 border-b md:border-b-0 md:border-r border-[#2d2d2d] bg-[#1a1a1a] flex flex-col shrink-0">
        <div className="p-3 border-b border-[#2d2d2d] bg-[#1f1f1f]">
          <div className="flex items-center gap-1.5 font-semibold text-white text-xs mb-2">
            <BookOpen className="w-4 h-4 text-[#58a6ff]" />
            <span>Manifest Documentation</span>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-[#6e7681]" />
            <input
              type="text"
              placeholder="Search guide..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-[#141414] border border-[#2d2d2d] rounded pl-7 pr-2 py-1 text-xs text-white focus:outline-none focus:border-[#58a6ff]"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {filteredSections.map((sec) => (
            <button
              key={sec.id}
              onClick={() => setSelectedSectionId(sec.id)}
              className={`w-full text-left px-2.5 py-1.5 rounded cursor-pointer transition flex items-center justify-between text-xs ${
                selectedSection.id === sec.id
                  ? 'bg-[#094771] text-white font-medium'
                  : 'text-[#8b949e] hover:text-white hover:bg-[#222222]'
              }`}
            >
              <div className="truncate">
                <span className="text-[#6e7681] mr-1.5">{sec.number}.</span>
                <span>{sec.title}</span>
              </div>
              <ChevronRight className="w-3 h-3 opacity-50 shrink-0 ml-1" />
            </button>
          ))}
        </div>
      </div>

      {/* Main Documentation Viewer */}
      <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-[#181818]">
        <div>
          <span className="text-[10px] uppercase font-semibold text-[#58a6ff] tracking-wider">
            {selectedSection.category} &bull; Section {selectedSection.number}
          </span>
          <h1 className="text-xl font-bold text-white mt-1">{selectedSection.title}</h1>
          <p className="text-xs text-[#8b949e] mt-1">{selectedSection.summary}</p>
        </div>

        {/* Content Paragraphs */}
        <div className="space-y-3 text-xs leading-relaxed text-[#c9d1d9] border-t border-[#2d2d2d] pt-4 whitespace-pre-line">
          {selectedSection.content}
        </div>

        {/* Code Example Box */}
        {selectedSection.exampleCode && (
          <div className="space-y-2 pt-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white text-xs flex items-center gap-1.5">
                <Code2 className="w-3.5 h-3.5 text-[#7ee787]" />
                <span>Runnable Manifest Example</span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleCopy(selectedSection.exampleCode!)}
                  className="px-2 py-1 bg-[#21262d] hover:bg-[#30363d] text-[#c9d1d9] rounded flex items-center gap-1 text-[11px] cursor-pointer"
                >
                  {copiedCode ? <Check className="w-3 h-3 text-[#3fb950]" /> : <Copy className="w-3 h-3" />}
                  <span>Copy</span>
                </button>
                {onLoadExample && (
                  <button
                    onClick={() => onLoadExample(selectedSection.exampleCode!, selectedSection.exampleTarget)}
                    className="px-2 py-1 bg-[#094771] hover:bg-[#0e639c] text-white rounded flex items-center gap-1 text-[11px] font-medium cursor-pointer"
                  >
                    <span>Load in Editor</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            <pre className="p-3 bg-[#0d1117] border border-[#30363d] rounded-lg font-mono text-xs text-[#7ee787] overflow-x-auto leading-relaxed">
              {selectedSection.exampleCode}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};
