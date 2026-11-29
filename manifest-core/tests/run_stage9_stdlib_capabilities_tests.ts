/**
 * Manifest — Stage 9: Authoritative Standard Library, `provides` Capabilities & End-to-End Effect Enforcement
 *
 * Verifies:
 * 1. Authoritative HostProviderRegistry & StdLibraryRegistry descriptors, contracts, quotas, and determinism flags
 * 2. Runtime HostProviderRegistry enforcement across MvmInterpreter, executeMbcInRustVm (Rust MVM WASM), and evaluateMIRModule:
 *    - VFS path traversal / absolute / drive / NUL byte rejection (E_MVM_HOST_UNSAFE_PATH)
 *    - Per-run host call & payload byte quota traps (E_MVM_HOST_QUOTA)
 *    - Explicit E_MVM_PROVIDER_UNAVAILABLE on unconfigured db.query / net.get (NO synthetic '[]' or 200 OK stub)
 *    - Crypto digest accuracy & arg type rejection
 * 3. `requires`, `provides`, and `denies` semantics across both Beginner and Professional profiles + formatter round-trip:
 *    - `provides` is module-provided metadata and NEVER self-escalates or substitutes for `requires`
 *    - `provides` overlapping `denies` is rejected (`E_CAPABILITY_CONTRADICTION`)
 *    - Hierarchical `fs` covers `fs.read` & `fs.write`; sibling `fs.read` does NOT cover `fs.write`; partial prefix never matches
 *    - Cross-module `denies` override across multi-file workspace imports
 * 4. Pure stdlib module fixes (`std::collections::stack_len`, `fs.exists` static + TS/MVM-interpreter/Web-JS/Native support)
 * 5. Forged `.mbc` verification in `verifyMbcBytes`, `MvmInterpreter`, and `executeMbcInRustVm`
 * 6. All 8 target identities (`mvm`, `web-js`, `wasm`, `native`, `solana-sbf`, `evm-solidity`, `move`, `ton-tact`)
 *    enforcing `provides` non-escalation and `requires`/`provides` vs `denies` rejection cleanly
 */

import {
  AUTHORITATIVE_CAPABILITIES,
  AUTHORITATIVE_HOST_PROVIDERS,
  COMPILER_TARGETS,
  HostProviderRegistry,
  MvmInterpreter,
  StdLibraryRegistry,
  TypeChecker,
  analyzeCapabilitiesAndEffects,
  auditWorkspaceCapabilityPolicy,
  buildEvmSolidityTarget,
  buildMoveTarget,
  buildNativeTargetSourceOnly,
  buildTonTactTarget,
  buildTypedIR,
  capabilityCovers,
  capabilityOverlaps,
  checkManifestSource,
  compileMIRToMbc,
  compileMIRToWasm,
  compileMIRToWebJS,
  compileManifestV1,
  compileSolanaProgramSource,
  decodeMbcContainer,
  evaluateMIRModule,
  executeMbcInRustVm,
  formatManifestSource,
  isKnownCapability,
  parseSemanticModule,
  resolveModuleGraph,
  runManifestOnRustMvm,
  verifyMbcBytes,
} from '../src/index.ts';
import {
  MbcConstKind,
  MbcOpcode,
  MbcSectionTag,
} from '../src/bytecode/mbc-format.ts';

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    console.log(`  [PASS] ${label}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

/**
 * Helper to build a hand-crafted minimal .mbc v1.0 container for negative verifier tests.
 */
function buildCraftedMbc(opts: {
  moduleName?: string;
  requires?: string[];
  provides?: string[];
  denies?: string[];
  imports?: Array<{ symbol: string; capability: string; arity: number; hasReturn: boolean }>;
  instructions?: number[];
  constants?: Array<{ kind: 'i64'; v: bigint } | { kind: 'str'; v: string }>;
}): Uint8Array {
  const buf: number[] = [];
  const pushU8 = (v: number) => buf.push(v & 0xff);
  const pushU16 = (v: number) => buf.push(v & 0xff, (v >>> 8) & 0xff);
  const pushU32 = (v: number) =>
    buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const pushStr = (arr: number[], s: string) => {
    const enc = new TextEncoder().encode(s);
    arr.push(
      enc.length & 0xff,
      (enc.length >>> 8) & 0xff,
      (enc.length >>> 16) & 0xff,
      (enc.length >>> 24) & 0xff
    );
    for (const b of enc) arr.push(b);
  };
  const writeU16To = (arr: number[], v: number) =>
    arr.push(v & 0xff, (v >>> 8) & 0xff);
  const writeU32To = (arr: number[], v: number) =>
    arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);

  const constEntries: Array<{ kind: number; str?: string; i64?: bigint }> = [];
  const strPool = new Map<string, number>();
  const internStr = (s: string): number => {
    const hit = strPool.get(s);
    if (hit !== undefined) return hit;
    const idx = constEntries.length;
    constEntries.push({ kind: MbcConstKind.STR, str: s });
    strPool.set(s, idx);
    return idx;
  };

  for (const c of opts.constants ?? []) {
    if (c.kind === 'str') {
      internStr(c.v);
    } else {
      constEntries.push({ kind: MbcConstKind.I64, i64: c.v });
    }
  }

  const reqs = opts.requires ?? [];
  const provs = opts.provides ?? [];
  const dens = opts.denies ?? [];
  const imps = opts.imports ?? [];

  const secMeta: number[] = [];
  pushStr(secMeta, opts.moduleName ?? 'crafted');
  writeU16To(secMeta, reqs.length);
  for (const r of reqs) pushStr(secMeta, r);
  writeU16To(secMeta, provs.length);
  for (const p of provs) pushStr(secMeta, p);
  writeU16To(secMeta, dens.length);
  for (const d of dens) pushStr(secMeta, d);

  const secTypes: number[] = [];
  writeU32To(secTypes, 0);
  writeU32To(secTypes, 0);

  const secImports: number[] = [];
  writeU32To(secImports, imps.length);
  for (const imp of imps) {
    writeU32To(secImports, internStr(imp.symbol));
    writeU32To(secImports, internStr(imp.capability));
    writeU16To(secImports, imp.arity);
    secImports.push(imp.hasReturn ? 1 : 0);
  }

  const secExports: number[] = [];
  writeU32To(secExports, 1);
  writeU32To(secExports, internStr('main'));
  secExports.push(0);
  writeU32To(secExports, 0);

  const code = opts.instructions ?? [MbcOpcode.PUSH_VOID, MbcOpcode.RET_VOID];
  const secFuncs: number[] = [];
  writeU32To(secFuncs, 0); // globals
  writeU32To(secFuncs, 0); // entryIdx = 0
  writeU32To(secFuncs, 1); // fn count = 1
  writeU32To(secFuncs, internStr('main'));
  writeU16To(secFuncs, 0); // params
  writeU16To(secFuncs, 0); // locals
  writeU16To(secFuncs, 8); // maxStack
  secFuncs.push(0); // void
  writeU16To(secFuncs, 0); // effects
  writeU32To(secFuncs, 0); // offset
  writeU32To(secFuncs, code.length);

  const secDebug: number[] = [];
  writeU32To(secDebug, 0);

  const secConsts: number[] = [];
  writeU32To(secConsts, constEntries.length);
  for (const c of constEntries) {
    secConsts.push(c.kind);
    if (c.kind === MbcConstKind.STR) {
      pushStr(secConsts, c.str ?? '');
    } else if (c.kind === MbcConstKind.I64) {
      const tmp = new ArrayBuffer(8);
      new DataView(tmp).setBigInt64(0, c.i64 ?? 0n, true);
      for (const b of new Uint8Array(tmp)) secConsts.push(b);
    }
  }

  const sections = [
    { tag: MbcSectionTag.MODULE_META, payload: secMeta },
    { tag: MbcSectionTag.CONST_POOL, payload: secConsts },
    { tag: MbcSectionTag.TYPE_TABLE, payload: secTypes },
    { tag: MbcSectionTag.IMPORT_TABLE, payload: secImports },
    { tag: MbcSectionTag.EXPORT_TABLE, payload: secExports },
    { tag: MbcSectionTag.FUNC_TABLE, payload: secFuncs },
    { tag: MbcSectionTag.CODE, payload: code },
    { tag: MbcSectionTag.DEBUG_MAP, payload: secDebug },
  ];

  buf.push(0x4d, 0x42, 0x43, 0x00); // MBC\0
  pushU16(1);
  pushU16(0);
  pushU32(0);
  pushU32(sections.length);

  let offset = 16 + sections.length * 12;
  for (const s of sections) {
    pushU32(s.tag);
    pushU32(offset);
    pushU32(s.payload.length);
    offset += s.payload.length;
  }
  for (const s of sections) {
    for (const b of s.payload) buf.push(b);
  }
  return new Uint8Array(buf);
}

async function runStage9Tests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('  MANIFEST — STAGE 9: AUTHORITATIVE STDLIB, PROVIDES & CAPABILITIES');
  console.log('=====================================================================\n');

  // -------------------------------------------------------------------------
  // 1. Authoritative Registry & Hierarchical Capability Matching
  // -------------------------------------------------------------------------
  console.log('1. Authoritative HostProviderRegistry & Capability Hierarchy');
  const registry = HostProviderRegistry.getDefault();
  const providers = registry.listProviders();
  const stdProviders = StdLibraryRegistry.getInstance().listHostProviders();
  const expectedProviderIds = ['console', 'time', 'fs', 'net', 'db', 'crypto'];
  assert(
    expectedProviderIds.every((id) => providers.some((p) => p.id === id)) &&
      stdProviders.length === providers.length,
    '1.1 Registry exposes all 6 formal host providers in both HostProviderRegistry & StdLibraryRegistry'
  );
  assert(
    AUTHORITATIVE_HOST_PROVIDERS.every(
      (p) =>
        p.maxCallsPerRun > 0 &&
        p.maxPayloadBytes > 0 &&
        p.securityRestrictions.length > 0 &&
        p.functions.length > 0
    ),
    '1.2 Every host provider descriptor declares finite call/byte quotas and security restrictions'
  );
  assert(
    capabilityCovers('fs', 'fs.read') &&
      capabilityCovers('fs', 'fs.write') &&
      !capabilityCovers('fs.read', 'fs') &&
      !capabilityCovers('fs.read', 'fs.write') &&
      !capabilityCovers('fs_extra', 'fs') &&
      !isKnownCapability('unknown_cap') &&
      AUTHORITATIVE_CAPABILITIES.has('crypto'),
    '1.3 Hierarchical capabilityCovers allows parent->child, blocks child->parent, sibling->sibling, and unknown caps'
  );

  // -------------------------------------------------------------------------
  // 2. Runtime Provider Security: Quotas, VFS Traversal, Unconfigured Providers
  // -------------------------------------------------------------------------
  console.log('\n2. Runtime Provider Enforcement (MvmInterpreter, Rust MVM WASM, SemanticEvaluator)');

  const dbProg = `module stage9_db_unconfigured;
requires [db];
export fn main() -> str effects(db) {
    return db.query("SELECT * FROM accounts");
}
`;
  const dbCheck = await checkManifestSource(dbProg);
  assert(dbCheck.ok && Boolean(dbCheck.mir), '2.1 db.query program checks statically with requires [db]');

  // TS Semantic Evaluator: must fail with E_MVM_PROVIDER_UNAVAILABLE (NO '[]' stub!)
  if (dbCheck.mir) {
    const semDb = evaluateMIRModule(dbCheck.mir, { grantedCapabilities: ['db'] });
    assert(
      !semDb.ok &&
        semDb.returnValue !== '[]' &&
        /E_MVM_PROVIDER_UNAVAILABLE/.test(semDb.error || ''),
      `2.2 SemanticEvaluator fails explicitly on unconfigured db.query (${semDb.error})`
    );
    const mbcDb = compileMIRToMbc(dbCheck.mir);
    const interpDb = MvmInterpreter.execute(mbcDb.bytes, { grantedCapabilities: ['db'] });
    assert(
      !interpDb.ok &&
        interpDb.returnValue !== '[]' &&
        /E_MVM_PROVIDER_UNAVAILABLE/.test(interpDb.error || ''),
      `2.3 MvmInterpreter fails explicitly on unconfigured db.query (${interpDb.error})`
    );
    const rustDb = await executeMbcInRustVm(mbcDb.bytes, { grantedCapabilities: ['db'] });
    assert(
      !rustDb.ok &&
        rustDb.returnValue !== '[]' &&
        /E_MVM_PROVIDER_UNAVAILABLE/.test(rustDb.error || ''),
      `2.4 Rust MVM WASM fails explicitly on unconfigured db.query (${rustDb.error})`
    );

    // Now supply explicit dbHandler and confirm real host adapter works
    const rustDbWithHandler = await executeMbcInRustVm(mbcDb.bytes, {
      grantedCapabilities: ['db'],
      dbHandler: (q) => `rows:${q.length}`,
    });
    assert(
      rustDbWithHandler.ok && rustDbWithHandler.returnValue === 'rows:22',
      '2.5 Rust MVM executes db.query cleanly when explicit host dbHandler is configured'
    );
  }

  // VFS Path Traversal & Unsafe Paths
  const fsTraversalProg = `module stage9_fs_traversal;
requires [fs.read];
export fn main() -> str effects(fs.read) {
    return fs.read_text("../secrets.txt");
}
`;
  const fsAbsProg = `module stage9_fs_abs;
requires [fs.write];
export fn main() -> bool effects(fs.write) {
    return fs.write_text("/etc/passwd", "x");
}
`;
  const travCheck = await checkManifestSource(fsTraversalProg);
  const absCheck = await checkManifestSource(fsAbsProg);
  if (travCheck.mir && absCheck.mir) {
    const travMbc = compileMIRToMbc(travCheck.mir);
    const absMbc = compileMIRToMbc(absCheck.mir);

    const semTrav = evaluateMIRModule(travCheck.mir, {
      grantedCapabilities: ['fs'],
      virtualFiles: { 'secrets.txt': 'TOP_SECRET' },
    });
    const interpTrav = MvmInterpreter.execute(travMbc.bytes, {
      grantedCapabilities: ['fs'],
      virtualFiles: { 'secrets.txt': 'TOP_SECRET' },
    });
    const rustTrav = await executeMbcInRustVm(travMbc.bytes, {
      grantedCapabilities: ['fs'],
      virtualFiles: { 'secrets.txt': 'TOP_SECRET' },
    });
    assert(
      !semTrav.ok &&
        /E_MVM_HOST_UNSAFE_PATH/.test(semTrav.error || '') &&
        !interpTrav.ok &&
        /E_MVM_HOST_UNSAFE_PATH/.test(interpTrav.error || '') &&
        !rustTrav.ok &&
        /E_MVM_HOST_UNSAFE_PATH/.test(rustTrav.error || ''),
      '2.6 Parent traversal ("../secrets.txt") blocked across SemanticEvaluator, MvmInterpreter, and Rust MVM WASM'
    );

    const rustAbs = await executeMbcInRustVm(absMbc.bytes, { grantedCapabilities: ['fs'] });
    assert(
      !rustAbs.ok && /E_MVM_HOST_UNSAFE_PATH/.test(rustAbs.error || ''),
      '2.7 Absolute path ("/etc/passwd") blocked by VFS sandbox with E_MVM_HOST_UNSAFE_PATH'
    );
  }

  // Host Call Quota Enforcement
  const quotaProg = `module stage9_quota;
requires [console];
export fn main() -> i64 effects(console) {
    console.print("one");
    console.print("two");
    console.print("three");
    return 3;
}
`;
  const quotaCheck = await checkManifestSource(quotaProg);
  if (quotaCheck.mir) {
    const quotaMbc = compileMIRToMbc(quotaCheck.mir);
    const interpQuota = MvmInterpreter.execute(quotaMbc.bytes, {
      grantedCapabilities: ['console'],
      maxHostCallsPerRun: { console: 2 },
    });
    const rustQuota = await executeMbcInRustVm(quotaMbc.bytes, {
      grantedCapabilities: ['console'],
      maxHostCallsPerRun: { console: 2 },
    });
    assert(
      !interpQuota.ok &&
        /E_MVM_HOST_QUOTA/.test(interpQuota.error || '') &&
        !rustQuota.ok &&
        /E_MVM_HOST_QUOTA/.test(rustQuota.error || ''),
      '2.8 Host call quota exhaustion traps with E_MVM_HOST_QUOTA in MvmInterpreter & Rust MVM WASM'
    );
  }

  // Sibling fs capability isolation (`fs.write` does NOT grant `fs.read`)
  const fsWriteOnlyProg = `module stage9_sibling;
requires [fs.read];
export fn main() -> str effects(fs.read) {
    return fs.read_text("note.txt");
}
`;
  const sibRes = await executeMbcInRustVm(
    compileMIRToMbc((await checkManifestSource(fsWriteOnlyProg)).mir!).bytes,
    { grantedCapabilities: ['fs.write'], virtualFiles: { 'note.txt': 'ok' } }
  );
  assert(
    !sibRes.ok &&
      (sibRes.errorCode === 'E_MVM_CAPABILITY_DENIED' ||
        /E_MVM_CAPABILITY_DENIED|denied|Capability/i.test(sibRes.error || '')),
    '2.9 Granting fs.write does NOT authorize fs.read in Rust MVM runtime',
    `errorCode=${sibRes.errorCode}, error=${sibRes.error}`
  );

  // -------------------------------------------------------------------------
  // 3. `requires`, `provides`, `denies` & Dual Syntax Profiles
  // -------------------------------------------------------------------------
  console.log('\n3. `requires`, `provides`, `denies` Semantics & Profile Equivalence');

  // `provides [crypto]` MUST NOT substitute for `requires [crypto]`
  const providesNoReqPro = `module stage9_prov_no_req;
provides [crypto];
export fn main() -> str effects(crypto) {
    return crypto.hash("abc");
}
`;
  const providesNoReqBeg = `MODULE stage9_prov_no_req
PROVIDES crypto
EXPORT FUNCTION main() -> Text EFFECTS crypto
    RETURN crypto.hash("abc")
END
`;
  const chkPro = await checkManifestSource(providesNoReqPro);
  const chkBeg = await checkManifestSource(providesNoReqBeg);
  assert(
    !chkPro.ok &&
      chkPro.diagnostics.some((d) => d.code === 'E_CAP_UNDECLARED' || d.severity === 'error') &&
      !chkBeg.ok &&
      chkBeg.diagnostics.some((d) => d.code === 'E_CAP_UNDECLARED' || d.severity === 'error'),
    '3.1 `provides [crypto]` without `requires [crypto]` fails compilation in BOTH Professional and Beginner profiles'
  );

  // `provides [fs.read]` + `denies [fs]` contradiction (hierarchical overlap)
  const providesDeniedPro = `module stage9_prov_denied;
requires [console];
provides [fs.read];
denies [fs];
export fn main() -> i64 { return 0; }
`;
  const providesDeniedBeg = `MODULE stage9_prov_denied
REQUIRES console
PROVIDES fs.read
DENIES fs
EXPORT FUNCTION main() -> Int
    RETURN 0
END
`;
  const pdPro = await checkManifestSource(providesDeniedPro);
  const pdBeg = await checkManifestSource(providesDeniedBeg);
  assert(
    !pdPro.ok &&
      pdPro.diagnostics.some((d) => d.code === 'E_CAPABILITY_CONTRADICTION') &&
      !pdBeg.ok &&
      pdBeg.diagnostics.some((d) => d.code === 'E_CAPABILITY_CONTRADICTION'),
    '3.2 `provides [fs.read]` overlapping `denies [fs]` raises E_CAPABILITY_CONTRADICTION in both profiles'
  );

  // Formatter round-trip preserves REQUIRES / PROVIDES / DENIES
  const roundTripSource = `module cap_roundtrip;
requires [console, crypto];
provides [audit_service];
denies [net, fs.write];

export fn main() -> str effects(crypto) {
    return crypto.hash("abc");
}
`;
  const fmtBegRes = formatManifestSource(roundTripSource, 'beginner');
  const fmtBeg = fmtBegRes.formatted ?? '';
  const fmtProRes = formatManifestSource(fmtBeg, 'professional');
  const fmtPro = fmtProRes.formatted ?? '';
  const parsedBeg = parseSemanticModule(fmtBeg, { profile: 'beginner' });
  const parsedPro = parseSemanticModule(fmtPro, { profile: 'professional' });
  assert(
    fmtBegRes.ok &&
      fmtProRes.ok &&
      fmtBeg.includes('PROVIDES') &&
      fmtPro.includes('provides') &&
      parsedBeg.capabilities.provides.some((p) => p.name === 'audit_service') &&
      parsedPro.capabilities.provides.some((p) => p.name === 'audit_service') &&
      parsedBeg.capabilities.denies.some((d) => d.name === 'net') &&
      parsedPro.capabilities.denies.some((d) => d.name === 'fs.write'),
    '3.3 Formatter preserves requires/provides/denies losslessly across Beginner <-> Professional round-trip'
  );

  // Cross-module `denies` contradiction across imported files
  const workspaceFiles: Record<string, string> = {
    'src/main.manifest': `module app_main;
requires [console, fs.write];
import { audit } from "./helper.manifest";
export fn main() -> i64 effects(console) {
    console.print(audit());
    return 0;
}
`,
    'src/helper.manifest': `module app_helper;
denies [fs];
export fn audit() -> i64 {
    return 42;
}
`,
  };
  const crossAudit = auditWorkspaceCapabilityPolicy(
    workspaceFiles['src/main.manifest'],
    'src/main.manifest',
    workspaceFiles
  );
  const crossCheck = await checkManifestSource(workspaceFiles['src/main.manifest'], {
    entryFile: 'src/main.manifest',
    files: workspaceFiles,
  });
  const graphRes = resolveModuleGraph(workspaceFiles['src/main.manifest'], {
    entryFile: 'src/main.manifest',
    files: workspaceFiles,
  });
  assert(
    crossAudit.diagnostics.some((d) => d.code === 'E_CAPABILITY_CONTRADICTION') &&
      !crossCheck.ok &&
      graphRes.diagnostics.some((d) => d.code === 'E_CAPABILITY_CONTRADICTION'),
    '3.4 Cross-module dependency graph enforces `denies [fs]` against importer `requires [fs.write]`'
  );

  // Cross-module `provides` non-escalation
  const crossProvFiles: Record<string, string> = {
    'src/main.manifest': `module prov_main;
import { badge } from "./dep.manifest";
export fn main() -> str effects(crypto) {
    return crypto.hash(badge());
}
`,
    'src/dep.manifest': `module prov_dep;
provides [crypto];
export fn badge() -> str {
    return "x";
}
`,
  };
  const crossProvCheck = await checkManifestSource(crossProvFiles['src/main.manifest'], {
    entryFile: 'src/main.manifest',
    files: crossProvFiles,
  });
  assert(
    !crossProvCheck.ok && crossProvCheck.diagnostics.some((d) => d.severity === 'error'),
    '3.5 Dependency `provides [crypto]` does NOT escalate importer lacking `requires [crypto]`'
  );

  // -------------------------------------------------------------------------
  // 4. Stdlib Bug Fixes (`std::collections::stack_len` & `fs.exists`)
  // -------------------------------------------------------------------------
  console.log('\n4. Stdlib (`std::collections::stack_len`, `fs.exists`)');
  const compileViaTsReference = (src: string) => {
    const g = resolveModuleGraph(src);
    if (g.diagnostics.some((d) => d.severity === 'error')) return { ok: false, mir: undefined };
    const t = new TypeChecker().check(g.mergedModule);
    const c = analyzeCapabilitiesAndEffects(g.mergedModule);
    const ok =
      !t.diagnostics.some((d) => d.severity === 'error') &&
      !c.diagnostics.some((d) => d.severity === 'error');
    if (!ok) return { ok: false, mir: undefined };
    return { ok: true, mir: buildTypedIR(g.mergedModule, t, c) };
  };

  const stackLenProg = `module stage9_stack_len;
import { stack_len } from "std::collections";
export fn main() -> i64 {
    return stack_len([10, 20, 30, 40]);
}
`;
  const stackLenCheck = compileViaTsReference(stackLenProg);
  assert(
    stackLenCheck.ok && Boolean(stackLenCheck.mir),
    '4.1 std::collections::stack_len compiles cleanly in updated semantic/MIR pipeline'
  );
  if (stackLenCheck.mir) {
    const semStack = evaluateMIRModule(stackLenCheck.mir);
    const interpStack = MvmInterpreter.execute(compileMIRToMbc(stackLenCheck.mir).bytes);
    assert(
      semStack.ok &&
        semStack.returnValue === '4' &&
        interpStack.ok &&
        interpStack.returnValue === '4',
      `4.2 std::collections::stack_len returns 4 instead of stale identifier (sem=${semStack.returnValue}, interp=${interpStack.returnValue})`
    );
  }

  const fsExistsProg = `module stage9_fs_exists;
requires [fs.read];
export fn main() -> bool effects(fs.read) {
    return fs.exists("config.json");
}
`;
  const fsExistsCheck = compileViaTsReference(fsExistsProg);
  assert(
    fsExistsCheck.ok && Boolean(fsExistsCheck.mir),
    '4.3 fs.exists type-checks cleanly under requires [fs.read]'
  );
  if (fsExistsCheck.mir) {
    const semHit = evaluateMIRModule(fsExistsCheck.mir, {
      grantedCapabilities: ['fs.read'],
      virtualFiles: { 'config.json': '{}' },
    });
    const semMiss = evaluateMIRModule(fsExistsCheck.mir, {
      grantedCapabilities: ['fs.read'],
      virtualFiles: {},
    });
    const interpHit = MvmInterpreter.execute(compileMIRToMbc(fsExistsCheck.mir).bytes, {
      grantedCapabilities: ['fs.read'],
      virtualFiles: { 'config.json': '{}' },
    });
    const interpMiss = MvmInterpreter.execute(compileMIRToMbc(fsExistsCheck.mir).bytes, {
      grantedCapabilities: ['fs.read'],
      virtualFiles: {},
    });
    assert(
      semHit.ok &&
        semHit.returnValue === 'true' &&
        semMiss.ok &&
        semMiss.returnValue === 'false' &&
        interpHit.ok &&
        interpHit.returnValue === 'true' &&
        interpMiss.ok &&
        interpMiss.returnValue === 'false',
      '4.4 fs.exists returns accurate true/false across SemanticEvaluator and MvmInterpreter'
    );
  }

  // -------------------------------------------------------------------------
  // 5. Forged `.mbc` Import & Metadata Verification
  // -------------------------------------------------------------------------
  console.log('\n5. Forged `.mbc` Container Verification');

  const forgedUnknownImp = buildCraftedMbc({
    requires: ['net'],
    imports: [{ symbol: 'evil.syscall', capability: 'net', arity: 1, hasReturn: true }],
  });
  const forgedSpoofedCap = buildCraftedMbc({
    requires: ['console'],
    imports: [{ symbol: 'fs.write_text', capability: 'console', arity: 2, hasReturn: true }],
  });
  const forgedBadArity = buildCraftedMbc({
    requires: ['crypto'],
    imports: [{ symbol: 'crypto.hash', capability: 'crypto', arity: 3, hasReturn: true }],
  });
  const forgedProvDenied = buildCraftedMbc({
    requires: ['console'],
    provides: ['fs.read'],
    denies: ['fs'],
  });

  const vUnknown = verifyMbcBytes(forgedUnknownImp);
  const vSpoof = verifyMbcBytes(forgedSpoofedCap);
  const vArity = verifyMbcBytes(forgedBadArity);
  const vProvDen = verifyMbcBytes(forgedProvDenied);
  const rustForged = await executeMbcInRustVm(forgedUnknownImp, { grantedCapabilities: ['net'] });

  assert(!vUnknown.valid, `5.1 verifyMbcBytes rejects unregistered host import (${vUnknown.errors[0]})`);
  assert(!vSpoof.valid, `5.2 verifyMbcBytes rejects capability-spoofed host import (${vSpoof.errors[0]})`);
  assert(!vArity.valid, `5.3 verifyMbcBytes rejects wrong-arity host import (${vArity.errors[0]})`);
  assert(!vProvDen.valid, `5.4 verifyMbcBytes rejects provides overlapping denies (${vProvDen.errors[0]})`);
  assert(
    !rustForged.ok && rustForged.errorCode === 'E_MVM_VERIFY_FAILED',
    '5.5 executeMbcInRustVm rejects forged .mbc before touching WASM instance'
  );

  // -------------------------------------------------------------------------
  // 6. All 8 Target Backends Enforce `provides` Non-Escalation & `denies`
  // -------------------------------------------------------------------------
  console.log('\n6. End-to-End Capability Alignment Across All 8 Target Identities');
  assert(COMPILER_TARGETS.length === 8, '6.0 Exact 8 target identities verified');

  // Craft an adversarial MIR module bypassing frontend checks where `provides` claims `crypto`
  // or `denies` overlaps `provides`/`requires`, and confirm every target backend rejects it!
  const cleanHashSrc = `module stage9_target_hash;
requires [crypto];
export fn main() -> str effects(crypto) {
    return crypto.hash("hello");
}
`;
  const cleanHashCheck = await checkManifestSource(cleanHashSrc);
  const baseMir = cleanHashCheck.mir!;

  const escalatedProvidesMir = {
    ...baseMir,
    requires: [] as string[],
    provides: ['crypto'],
    denies: [] as string[],
  };
  const conflictDeniesMir = {
    ...baseMir,
    requires: ['crypto'],
    provides: ['crypto.hash'],
    denies: ['crypto'],
  };

  // 1. mvm
  const mvmDenyRes = await compileManifestV1(providesDeniedPro, { target: 'mvm' });
  const mvmEscRes = await compileManifestV1(providesNoReqPro, { target: 'mvm' });
  assert(!mvmDenyRes.success && !mvmEscRes.success, '6.1 Target `mvm` rejects provides escalation & provides+denies conflict');

  // 2. web-js
  const webJsConflictRes = compileMIRToWebJS(conflictDeniesMir);
  const webJsEscRes = compileMIRToWebJS(escalatedProvidesMir);
  assert(
    !webJsConflictRes.success &&
      webJsConflictRes.diagnostics.some((d) => d.code === 'E_WEBJS_CAPABILITY_CONFLICT') &&
      !webJsEscRes.success &&
      webJsEscRes.diagnostics.some((d) => d.code === 'E_WEBJS_CAPABILITY_REQUIRED'),
    '6.2 Target `web-js` rejects provides escalation & provides+denies conflict directly on MIR',
    `conflict=${webJsConflictRes.diagnostics.map((d) => d.code).join(',')}; esc=${webJsEscRes.diagnostics.map((d) => d.code).join(',')}`
  );

  // Verify web-js also enforces VFS path traversal lockdown at runtime
  const cleanFsReadMir = (await checkManifestSource(fsTraversalProg)).mir!;
  const webJsFs = compileMIRToWebJS(cleanFsReadMir);
  assert(
    webJsFs.jsCode.includes('__m_validate_vfs_path') && !webJsFs.jsCode.includes('__M_PROVIDES_ALLOW'),
    '6.2b Target `web-js` includes __m_validate_vfs_path sandbox guard'
  );

  // 3. wasm
  const wasmNumProg = `module stage9_wasm_cap;
requires [console];
export fn main() -> i64 effects(console) {
    console.print(42);
    return 42;
}
`;
  const wasmNumMir = (await checkManifestSource(wasmNumProg)).mir!;
  const wasmEsc = compileMIRToWasm({
    ...wasmNumMir,
    requires: ['net'],
    provides: ['console'],
    denies: [],
  });
  const wasmConflict = compileMIRToWasm({
    ...wasmNumMir,
    requires: ['console'],
    provides: [],
    denies: ['console'],
  });
  assert(!wasmEsc.success && !wasmConflict.success, '6.3 Target `wasm` rejects missing requires & provides/requires vs denies conflict');

  // 4. native
  const natEsc = buildNativeTargetSourceOnly(escalatedProvidesMir);
  const natConflict = buildNativeTargetSourceOnly(conflictDeniesMir);
  assert(
    !natEsc.success && !natConflict.success,
    '6.4 Target `native` rejects provides escalation & provides+denies conflict'
  );

  // 5. solana-sbf (rejects general-purpose module cleanly via compileManifestV1 AND preserves PROGRAM validator invariants)
  const solGpReject = await compileManifestV1(providesDeniedPro, { target: 'solana-sbf' });
  const solBadSigner = compileSolanaProgramSource(`PROGRAM Stage9Vault
  ACCOUNT Vault
    authority : ADDRESS
    balance : NUMBER
  END
  INSTRUCTION withdraw
    ACCOUNT vault : Vault
    ACCOUNT payer SIGNER
    SET vault.balance = 0
  END
END`);
  assert(
    !solGpReject.success && !solBadSigner.success,
    '6.5 Target `solana-sbf` rejects general-purpose capability conflicts and enforces immutable/signer invariants'
  );

  // 6. evm-solidity
  const evmEsc = buildEvmSolidityTarget(escalatedProvidesMir);
  const evmConflict = buildEvmSolidityTarget(conflictDeniesMir);
  assert(
    !evmEsc.success &&
      evmEsc.diagnostics.some((d) => d.code === 'E_EVM_CAPABILITY_REQUIRED') &&
      !evmConflict.success &&
      evmConflict.diagnostics.some((d) => d.code === 'E_EVM_CAPABILITY_CONFLICT'),
    '6.6 Target `evm-solidity` rejects provides escalation & provides+denies conflict',
    `esc=${evmEsc.diagnostics.map((d) => d.code).join(',')}; conf=${evmConflict.diagnostics.map((d) => d.code).join(',')}`
  );

  // 7. move
  const moveEsc = buildMoveTarget(escalatedProvidesMir);
  const moveConflict = buildMoveTarget(conflictDeniesMir);
  assert(
    !moveEsc.success &&
      moveEsc.diagnostics.some((d) => d.code === 'E_MOVE_CAPABILITY_REQUIRED') &&
      !moveConflict.success &&
      moveConflict.diagnostics.some((d) => d.code === 'E_MOVE_CAPABILITY_CONFLICT'),
    '6.7 Target `move` rejects provides escalation & provides+denies conflict',
    `esc=${moveEsc.diagnostics.map((d) => d.code).join(',')}; conf=${moveConflict.diagnostics.map((d) => d.code).join(',')}`
  );

  // 8. ton-tact
  const tonEsc = buildTonTactTarget(escalatedProvidesMir);
  const tonConflict = buildTonTactTarget(conflictDeniesMir);
  assert(
    !tonEsc.success &&
      tonEsc.diagnostics.some((d) => d.code === 'E_TACT_CAPABILITY_REQUIRED') &&
      !tonConflict.success &&
      tonConflict.diagnostics.some((d) => d.code === 'E_TACT_CAPABILITY_CONFLICT'),
    '6.8 Target `ton-tact` rejects provides escalation & provides+denies conflict',
    `esc=${tonEsc.diagnostics.map((d) => d.code).join(',')}; conf=${tonConflict.diagnostics.map((d) => d.code).join(',')}`
  );

  // Verify runManifestOnRustMvm still executes clean Collatz program cleanly
  const smokeRun = await runManifestOnRustMvm(`module stage9_smoke;
requires [console];
provides [demo_service];
export fn main() -> i64 effects(console) {
    console.print("ok");
    return 77;
}
`);
  assert(
    smokeRun.ok && smokeRun.returnValue === '77' && smokeRun.stdout.includes('ok'),
    '6.9 Valid module with benign `provides [demo_service]` metadata compiles and runs cleanly on Rust MVM'
  );

  // Verify decodeMbcContainer preserves provides array cleanly
  const cleanMbc = compileMIRToMbc(baseMir);
  const decoded = decodeMbcContainer(cleanMbc.bytes);
  assert(
    decoded.requires.includes('crypto') && decoded.moduleName === 'stage9_target_hash',
    '6.10 Decoded .mbc preserves authoritative capability metadata'
  );

  console.log(`\nStage 9 Suite Complete: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runStage9Tests().catch((err) => {
  console.error('Fatal Stage 9 error:', err);
  process.exit(1);
});
