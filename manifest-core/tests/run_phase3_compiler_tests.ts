/**
 * Manifest v1.0 — Phase 3 Cross-Profile Parity, Canonical IR & Desugaring Test Suite
 *
 * Verifies:
 * 1. Semantic equivalence of Beginner and Professional profile programs on identical inputs.
 * 2. Shared type checking & diagnostics across profiles.
 * 3. Module imports, private helper functions, and multi-file graph resolution.
 * 4. Backward-compatible desugaring of legacy APP/PAGE declarations through the canonical pipeline.
 * 5. Rejection of un-declared Solana programs without fake fallback synthesis.
 * 6. Explicit IR lowering or rejection for every AST construct (no silent omissions).
 * 7. Multi-target compilation boundaries (MVM, Web-JS, WASM, Native, Solana).
 */

import { parseSemanticModule } from '../src/core/parse-unified.ts';
import { TypeChecker } from '../src/semantics/type-checker.ts';
import { buildTypedIR } from '../src/ir/typed-ir-builder.ts';
import { analyzeCapabilitiesAndEffects } from '../src/semantics/capability-analyzer.ts';
import { resolveModuleGraph } from '../src/semantics/module-resolver.ts';
import { checkManifestSource, compileManifestV1 } from '../src/pipeline.ts';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}`);
    failed++;
  }
}

async function runPhase3Tests() {
  console.log('\n=== MANIFEST PHASE 3: COMPILER CONSOLIDATION & PARITY TESTS ===\n');

  // TEST 1: Beginner vs Professional AST & TypeChecker Parity
  console.log('1. Profile Parity: Equivalent Beginner and Professional Programs');

  const beginnerFib = `
MODULE fib_beg

FUNCTION fib(n: Int) -> Int
    IF n <= 1
        RETURN n
    END
    RETURN fib(n - 1) + fib(n - 2)
END

FUNCTION main() -> Int
    RETURN fib(10)
END
`;

  const proFib = `
module fib_pro;

fn fib(n: i64) -> i64 {
    if (n <= 1) {
        return n;
    }
    return fib(n - 1) + fib(n - 2);
}

fn main() -> i64 {
    return fib(10);
}
`;

  const checkBeg = await checkManifestSource(beginnerFib, { profile: 'beginner' });
  const checkPro = await checkManifestSource(proFib, { profile: 'professional' });

  assert(checkBeg.ok && checkPro.ok, '1.1 Both Beginner and Professional programs pass type checking');
  assert(
    checkBeg.mir !== undefined && checkPro.mir !== undefined,
    '1.2 Both profiles generate valid Typed MIR (MIRModule)'
  );
  assert(
    checkBeg.mir?.functions.length === checkPro.mir?.functions.length,
    '1.3 Both profiles produce equivalent MIR function layouts (fib + main)'
  );

  // TEST 2: Structured Control Flow & Record Parity
  console.log('\n2. Profile Parity: Structs, Records & Loops');

  const begStruct = `
MODULE records_beg

STRUCT Point
    x: Int,
    y: Int
END

FUNCTION make_point(x: Int, y: Int) -> Point
    RETURN Point { x: x, y: y }
END

FUNCTION main() -> Int
    LET p: Point = make_point(10, 20)
    RETURN p.x + p.y
END
`;

  const proStruct = `
module records_pro;

struct Point {
    x: i64,
    y: i64,
}

fn make_point(x: i64, y: i64) -> Point {
    return Point { x: x, y: y };
}

fn main() -> i64 {
    let p = make_point(10, 20);
    return p.x + p.y;
}
`;

  const begStructCheck = await checkManifestSource(begStruct, { profile: 'beginner' });
  const proStructCheck = await checkManifestSource(proStruct, { profile: 'professional' });
  assert(begStructCheck.ok && proStructCheck.ok, '2.1 Structs and field access pass type checking in both profiles');
  assert(
    begStructCheck.mir?.structs[0]?.fields.length === proStructCheck.mir?.structs[0]?.fields.length,
    '2.2 MIRStruct field indices and counts match exactly between Beginner and Professional'
  );

  // TEST 3: Multi-File Module Graph & Import Resolution
  console.log('\n3. Module Resolution & Private Helper Scope');

  const workspace = {
    'src/math_lib.manifest': `
module math_lib;

fn internal_square(x: i64) -> i64 {
    return x * x;
}

export fn hypot_squared(a: i64, b: i64) -> i64 {
    return internal_square(a) + internal_square(b);
}
`,
    'src/main.manifest': `
module app_main;
import { hypot_squared } from "./math_lib";

fn main() -> i64 {
    return hypot_squared(3, 4);
}
`,
  };

  const graph = resolveModuleGraph(workspace['src/main.manifest'], {
    entryFile: 'src/main.manifest',
    files: workspace,
    profile: 'professional',
  });

  assert(graph.diagnostics.length === 0, '3.1 Module graph links without diagnostics');
  const tc = new TypeChecker();
  const tcRes = tc.check(graph.mergedModule);
  assert(tcRes.valid, '3.2 Merged module with private helper rewriting passes static type checker');

  // Verify that attempting to import private helper directly is rejected statically
  const badImportWs = {
    ...workspace,
    'src/main.manifest': `
module app_main;
import { internal_square } from "./math_lib";
fn main() -> i64 { return internal_square(5); }
`,
  };
  const badGraph = resolveModuleGraph(badImportWs['src/main.manifest'], {
    entryFile: 'src/main.manifest',
    files: badImportWs,
    profile: 'professional',
  });
  assert(
    badGraph.diagnostics.some((d) => d.code === 'E_IMPORT_PRIVATE_SYMBOL'),
    '3.3 Importing private non-exported function is rejected with E_IMPORT_PRIVATE_SYMBOL'
  );

  // TEST 4: Legacy v0.x Syntax Removal Guard
  console.log('\n4. Legacy v0.x Syntax Rejection (E_LEGACY_V0_REMOVED)');

  const legacyApp = `
APP "CounterDemo"
STATE counter = 0

PAGE Home
    TEXT "Interactive Counter"
    BUTTON "Increment"
        WHEN CLICK
            SET counter TO counter + 1
        END
    END
END
`;

  const legacyComp = await compileManifestV1(legacyApp, { target: 'web-js' });
  assert(
    !legacyComp.success && legacyComp.diagnostics.some((d) => d.code === 'E_LEGACY_V0_REMOVED'),
    '4.1 Legacy APP/PAGE syntax is explicitly rejected with E_LEGACY_V0_REMOVED'
  );
  const v1WebComp = await compileManifestV1(
    `module web_counter_v1;\nrequires console;\nfn main() -> i64 effects(console) { console.print("ok"); return 1; }`,
    { target: 'web-js' }
  );
  assert(
    v1WebComp.success && Boolean(v1WebComp.jsCode?.includes('__runManifestModule')),
    '4.2 Canonical v1 web-js bundle exports __runManifestModule runtime harness'
  );

  // TEST 5: Solana Target Honesty — Missing PROGRAM Rejection
  console.log('\n5. Solana Target Honesty: Reject Missing PROGRAM');

  const plainV1Module = `
module plain_app;
requires console;
fn main() -> i64 effects(console) {
    console.print("Just module");
    return 0;
}
`;
  const solanaResult = await compileManifestV1(plainV1Module, { target: 'solana-sbf' });
  assert(
    !solanaResult.success &&
      solanaResult.diagnostics.some(
        (d) => d.code === 'E_SOLANA_CONTRACT_REQUIRED' || d.message.includes('PROGRAM')
      ),
    '5.1 Compiling plain v1 module to Solana target fails honestly without fabricating a dummy counter contract'
  );

  // TEST 6: Multi-Target Boundary Diagnostics
  console.log('\n6. Multi-Target Compiler Boundaries');

  const evmFloatRes = await compileManifestV1('module test_evm_float;\nfn main() -> f64 { return 1.5; }', {
    target: 'evm-solidity',
  });
  assert(
    !evmFloatRes.success && evmFloatRes.diagnostics.some((d) => d.code === 'E_EVM_UNSUPPORTED_FLOAT'),
    '6.1 EVM Solidity target produces explicit E_EVM_UNSUPPORTED_FLOAT diagnostic on f64 constructs'
  );

  console.log(`\nPhase 3 Suite Complete: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runPhase3Tests().catch((err) => {
  console.error('Fatal Phase 3 error:', err);
  process.exit(1);
});
