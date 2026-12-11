/**
 * Manifest — Stage 12 Unified Contract Model, Language Identity & Chain-Neutral Primitives
 * Verification Suite
 *
 * Verifies:
 * 1. Dual-profile parity (Professional `contract` vs Beginner `CONTRACT` + formatter round-trips).
 * 2. Ordinary functions/structs compile independently of blockchain targets & coexist with contracts.
 * 3. All 7 contract concepts (`state`, `error`/`event`/`emit`, `init`, `entry`, `payable entry`, `view`, `Signer<Address>`).
 * 4. All 4 chain-neutral primitives (`StateMap`, `token.deposit`, `token.transfer`, `check ... else fail`).
 * 5. Static negative checks (`E_SIGNER_FORGERY`, `E_VIEW_MUTATION`, `E_NOT_PAYABLE`, `E_MULTIPLE_INIT`,
 *    `E_UNKNOWN_ERROR`, `E_EVENT_ARG_MISMATCH`, `E_STATEMAP_OUTSIDE_CONTRACT`, `E_LEGACY_V0_REMOVED`).
 * 6. Capability & effect verification (`requires`, metadata-only `provides`, overriding `denies`).
 * 7. Multi-tx `ContractExecutionSession` + single evaluation of `check` + atomic rollback on revert.
 * 8. Real multi-tx EVM (`solc` + `@ethereumjs/evm`) & TON (`@tact-lang/compiler` + `@ton/sandbox`) sessions.
 * 9. Solana Anchor + IDL + PDA & Move Aptos lowering + explicit unsupported diagnostics + non-chain target rejections.
 * 10. Foreign escape-hatch matrix, Studio integration, and Stage 6 compiler-authoritative invariants.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import {
  checkManifestSource,
  compileManifestV1,
  formatManifestSource,
  ContractExecutionSession,
  migrateSolanaProgramToContract,
  FOREIGN_LANGUAGE_INTEROP_MATRIX,
  validateEscapeHatchContract,
  executeEscapeHatch,
} from '../src/index.ts';
import { deployEvmContractSession } from '../src/targets/evm-toolchain.ts';
import { deployTonContractSession } from '../src/targets/ton-toolchain.ts';
import { compileCanonicalContractToSolana } from '../src/solana/solana-compiler.ts';
import { buildMoveTarget } from '../src/targets/move-target.ts';
import { collectManifestEditorDiagnostics } from '../../src/studio/editor/manifest-linter.ts';
import { manifestAutocomplete } from '../../src/studio/editor/manifest-autocomplete.ts';
import { TEMPLATES } from '../../src/studio/project-store.ts';
import { ExecutionOrchestrator } from '../../src/studio/execution/execution-orchestrator.ts';
import { createManifestServerApp } from '../../server.ts';

interface TestResult {
  name: string;
  passed: boolean;
  reason?: string;
}

const results: TestResult[] = [];

function record(name: string, passed: boolean, reason?: string): void {
  results.push({ name, passed, reason });
  if (passed) {
    console.log(`  [PASS] ${name}`);
  } else {
    console.error(`  [FAIL] ${name}${reason ? ` -> ${reason}` : ''}`);
  }
}

async function runStage12Tests(): Promise<void> {
  console.log('\n============================================================');
  console.log('MANIFEST STAGE 12 — UNIFIED CONTRACT VERIFICATION SUITE');
  console.log('============================================================\n');

  const proPath = path.resolve('examples/contracts/canonical_vault_pro.manifest');
  const begPath = path.resolve('examples/contracts/canonical_vault_beg.manifest');
  const proSrc = fs.readFileSync(proPath, 'utf-8');
  const begSrc = fs.readFileSync(begPath, 'utf-8');

  // --------------------------------------------------------------------------
  // 1. Dual-Profile Parity, Ordinary Code Independence & Formatter Round-Trip
  // --------------------------------------------------------------------------
  console.log('--- Section 1: Dual-Profile Parity & General-Purpose Coexistence ---');

  const proCheck = await checkManifestSource(proSrc, { profile: 'professional' });
  const begCheck = await checkManifestSource(begSrc, { profile: 'beginner' });
  const proContract = proCheck.mir?.contracts?.[0];
  const begContract = begCheck.mir?.contracts?.[0];

  const signatureParity =
    Boolean(proCheck.ok && begCheck.ok && proContract && begContract) &&
    proContract!.name === begContract!.name &&
    proContract!.stateFields.map((s) => s.name).join(',') ===
      begContract!.stateFields.map((s) => s.name).join(',') &&
    proContract!.errors.map((e) => e.name).join(',') ===
      begContract!.errors.map((e) => e.name).join(',') &&
    proContract!.events.map((e) => e.name).join(',') ===
      begContract!.events.map((e) => e.name).join(',') &&
    proContract!.methods
      .map((m) => `${m.role}:${m.isPayable}:${m.name}:${m.signerParams.join('+')}`)
      .join('|') ===
      begContract!.methods
        .map((m) => `${m.role}:${m.isPayable}:${m.name}:${m.signerParams.join('+')}`)
        .join('|');

  record(
    '1.1 Professional & Beginner canonical_vault examples parse & normalize to identical ContractMIR structure',
    signatureParity,
    proCheck.diagnostics.concat(begCheck.diagnostics).map((d) => `${d.code}:${d.message}`).join('; ')
  );

  const proToBeg = formatManifestSource(proSrc, 'beginner');
  const begToPro = formatManifestSource(begSrc, 'professional');
  const rtBegCheck = proToBeg.ok ? await checkManifestSource(proToBeg.formatted, { profile: 'beginner' }) : null;
  const rtProCheck = begToPro.ok ? await checkManifestSource(begToPro.formatted, { profile: 'professional' }) : null;
  record(
    '1.2 Formatter converts canonical contracts bidirectionally (pro <-> beg) and re-checks cleanly',
    Boolean(proToBeg.ok && begToPro.ok && rtBegCheck?.ok && rtProCheck?.ok),
    [proToBeg.error, begToPro.error, ...(rtBegCheck?.diagnostics || []).map((d) => d.message)].filter(Boolean).join('; ')
  );

  const ordinarySrc = `
module pure_math;
struct Vec2 { x: i64, y: i64 }
fn dot(a: Vec2, b: Vec2) -> i64 {
    return a.x * b.x + a.y * b.y;
}
fn main() -> i64 {
    return dot(Vec2 { x: 3, y: 4 }, Vec2 { x: 2, y: 5 });
}
`;
  const ordMvm = await compileManifestV1(ordinarySrc, { target: 'mvm' });
  const ordWeb = await compileManifestV1(ordinarySrc, { target: 'web-js' });
  const ordNat = await compileManifestV1(ordinarySrc, { target: 'native' });
  record(
    '1.3 Ordinary Manifest modules compile cleanly across non-chain targets without blockchain annotations',
    Boolean(ordMvm.success && ordWeb.success && ordNat.success)
  );

  const mixedSrc = `
module hybrid_vault;
requires state, token, event;

struct Limit { cap: i64 }

fn compute_fee(amount: i64, pct: i64) -> i64 {
    return (amount * pct) / 100;
}

contract MiniVault {
    state {
        owner: Address;
        balances: StateMap<Address, i64>;
    }
    error BadFee();
    event FeeApplied(amount: i64, fee: i64);

    init fn setup(signer owner: Address) effects(state) {
        self.owner = owner;
    }

    payable entry fn deposit_with_fee(signer sender: Address, amount: i64) effects(state, token, event) {
        let lim: Limit = Limit { cap: 10000 };
        let fee: i64 = compute_fee(amount, 5);
        check amount <= lim.cap && fee >= 0 else fail BadFee();
        token.deposit(sender, amount);
        let net: i64 = amount - fee;
        self.balances.set(sender, self.balances.get(sender) + net);
        emit FeeApplied(amount, fee);
    }

    view fn bal(who: Address) -> i64 effects(state) {
        return self.balances.get(who);
    }
}
`;
  const mixedCheck = await checkManifestSource(mixedSrc);
  record(
    '1.4 Single module mixes ordinary struct + helper fn alongside unified contract cleanly',
    Boolean(mixedCheck.ok && mixedCheck.mir?.structs.length && mixedCheck.mir?.contracts?.length === 1),
    mixedCheck.diagnostics.map((d) => `${d.code}:${d.message}`).join('; ')
  );

  // --------------------------------------------------------------------------
  // 2. ContractExecutionSession: 7 Concepts, 4 Primitives, Rollback & Eval-Once
  // --------------------------------------------------------------------------
  console.log('\n--- Section 2: ContractExecutionSession & Atomic Rollback ---');

  const alice = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bob = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  for (const [label, mir] of [
    ['Professional', proCheck.mir!],
    ['Beginner', begCheck.mir!],
  ] as const) {
    const sess = new ContractExecutionSession(mir, 'Vault');
    const preInitCall = sess.callMethod('deposit', { args: [alice, 100], sender: alice, value: 100 });
    const initOk = sess.callMethod('initialize', { args: [alice], sender: alice });
    const dupInit = sess.callMethod('initialize', { args: [bob], sender: bob });
    const forgedSigner = sess.callMethod('deposit', { args: [alice, 100], sender: bob, value: 100 });
    const insuffVal = sess.callMethod('deposit', { args: [alice, 100], sender: alice, value: 50 });
    const depOk = sess.callMethod('deposit', { args: [alice, 250], sender: alice, value: 250 });
    const balAlice = sess.callMethod('balance_of', { args: [alice] });
    const overdraft = sess.callMethod('withdraw', { args: [alice, bob, 500], sender: alice });
    const balAfterAbort = sess.callMethod('balance_of', { args: [alice] });
    const balAfterAbortContract = sess.getContractBalance();
    const withdrawOk = sess.callMethod('withdraw', { args: [alice, bob, 100], sender: alice });
    const balAfterWithdraw = sess.callMethod('balance_of', { args: [alice] });

    const allOk =
      !preInitCall.ok &&
      preInitCall.errorCode === 'E_CONTRACT_NOT_INITIALIZED' &&
      initOk.ok &&
      !dupInit.ok &&
      dupInit.errorCode === 'E_ALREADY_INITIALIZED' &&
      !forgedSigner.ok &&
      forgedSigner.errorCode === 'E_MISSING_SIGNER' &&
      !insuffVal.ok &&
      insuffVal.errorCode === 'E_INSUFFICIENT_ATTACHED_VALUE' &&
      depOk.ok &&
      depOk.events.some((e) => e.name === 'Deposited') &&
      balAlice.returnValue === '250' &&
      !overdraft.ok &&
      overdraft.errorCode === 'InsufficientBalance' &&
      overdraft.events.length === 0 &&
      balAfterAbort.returnValue === '250' &&
      balAfterAbortContract === 250n &&
      withdrawOk.ok &&
      withdrawOk.events.some((e) => e.name === 'Withdrawn') &&
      balAfterWithdraw.returnValue === '150' &&
      sess.getContractBalance() === 150n &&
      sess.getRecipientBalance(bob) === 100n;

    record(
      `2.1 ${label} Vault executes full init/deposit/view/overdraft-rollback/withdraw lifecycle`,
      allOk,
      JSON.stringify({
        preInit: preInitCall.errorCode,
        initOk: initOk.ok ? 'ok' : initOk.errorCode + ':' + initOk.error,
        dupInit: dupInit.errorCode,
        forgedSigner: forgedSigner.errorCode,
        insuffVal: insuffVal.errorCode,
        depOk: depOk.ok ? depOk.events.map((e) => e.name) : depOk.errorCode + ':' + depOk.error,
        balAlice: balAlice.returnValue,
        overdraft: overdraft.errorCode,
        balAfterAbort: balAfterAbort.returnValue,
        contractBalBeforeWdr: String(balAfterAbortContract),
        withdrawOk: withdrawOk.ok ? withdrawOk.events.map((e) => e.name) : withdrawOk.errorCode + ':' + withdrawOk.error,
        balAfterWithdraw: balAfterWithdraw.returnValue,
        contractBalAfterWdr: String(sess.getContractBalance()),
        bobBal: String(sess.getRecipientBalance(bob)),
      })
    );
  }

  // Test `check ... else fail` single-evaluation guarantee + atomic state/event rollback
  const atomicRollbackSrc = `
module atomic_test;
requires state, event;

contract Probe {
    state {
        checks_run: i64 = 0;
        value_written: i64 = 0;
    }
    error CheckTriggered(count: i64);
    event TentativelyLogged(v: i64);

    fn bump_and_verify(threshold: i64) -> bool effects(state) {
        self.checks_run = self.checks_run + 1;
        return self.checks_run >= threshold;
    }

    entry fn mutate_then_fail() effects(state, event) {
        self.value_written = 999;
        emit TentativelyLogged(999);
        check self.bump_and_verify(10) else fail CheckTriggered(self.checks_run);
    }

    entry fn succeed_check() effects(state) {
        check self.bump_and_verify(1) else fail CheckTriggered(0);
    }

    view fn get_checks_run() -> i64 effects(state) {
        return self.checks_run;
    }

    view fn get_value() -> i64 effects(state) {
        return self.value_written;
    }
}
`;
  const atomicCheck = await checkManifestSource(atomicRollbackSrc);
  let evalOnceOk = false;
  if (atomicCheck.ok && atomicCheck.mir) {
    const s = new ContractExecutionSession(atomicCheck.mir, 'Probe');
    const rFail = s.callMethod('mutate_then_fail', {});
    const valAfterFail = s.callMethod('get_value', {});
    const chkAfterFail = s.callMethod('get_checks_run', {});
    const rOk = s.callMethod('succeed_check', {});
    const chkAfterOk = s.callMethod('get_checks_run', {});
    evalOnceOk =
      !rFail.ok &&
      rFail.errorCode === 'CheckTriggered' &&
      valAfterFail.returnValue === '0' &&
      chkAfterFail.returnValue === '0' &&
      s.getEvents().length === 0 &&
      rOk.ok &&
      chkAfterOk.returnValue === '1';
  }
  record(
    '2.2 check...else fail evaluates condition once and rolls back state mutations & emitted events atomically',
    evalOnceOk,
    atomicCheck.diagnostics.map((d) => d.message).join('; ')
  );

  // --------------------------------------------------------------------------
  // 3. Static Negative Checks & Capability Model (requires / provides / denies)
  // --------------------------------------------------------------------------
  console.log('\n--- Section 3: Static Verification & Capability Enforcement ---');

  const negCases: Array<{ id: string; code: string; src: string }> = [
    {
      id: 'E_SIGNER_FORGERY',
      code: 'E_SIGNER_FORGERY',
      src: `module m; requires state;
contract C {
    state { x: i64 = 0; }
    entry fn inner(signer auth: Address) effects(state) { self.x = 1; }
    entry fn forged(plain: Address) effects(state) { self.inner(plain); }
}`,
    },
    {
      id: 'E_VIEW_MUTATION (field write)',
      code: 'E_VIEW_MUTATION',
      src: `module m; requires state;
contract C {
    state { count: i64 = 0; }
    view fn bad() -> i64 effects(state) { self.count = 5; return self.count; }
}`,
    },
    {
      id: 'E_VIEW_MUTATION (emit)',
      code: 'E_VIEW_MUTATION',
      src: `module m; requires state, event;
contract C {
    state { x: i64 = 0; }
    event Ping(v: i64);
    view fn bad() -> i64 effects(state, event) { emit Ping(1); return self.x; }
}`,
    },
    {
      id: 'E_NOT_PAYABLE',
      code: 'E_NOT_PAYABLE',
      src: `module m; requires token;
contract C {
    entry fn bad(signer s: Address, amt: i64) effects(token) { token.deposit(s, amt); }
}`,
    },
    {
      id: 'E_MULTIPLE_INIT',
      code: 'E_MULTIPLE_INIT',
      src: `module m; requires state;
contract C {
    state { x: i64 = 0; }
    init fn a() effects(state) { self.x = 1; }
    init fn b() effects(state) { self.x = 2; }
}`,
    },
    {
      id: 'E_UNKNOWN_ERROR',
      code: 'E_UNKNOWN_ERROR',
      src: `module m;
contract C {
    entry fn run() { check false else fail UndeclaredErr(); }
}`,
    },
    {
      id: 'E_EVENT_ARG_MISMATCH',
      code: 'E_EVENT_ARG_MISMATCH',
      src: `module m; requires event;
contract C {
    event E(a: i64, b: i64);
    entry fn run() effects(event) { emit E(1); }
}`,
    },
    {
      id: 'E_STATEMAP_OUTSIDE_CONTRACT',
      code: 'E_STATEMAP_OUTSIDE_CONTRACT',
      src: `module m; requires state;
struct Bad { items: StateMap<Address, i64> }`,
    },
    {
      id: 'provides metadata-only cannot grant token',
      code: 'E_MISSING_CAPABILITY',
      src: `module m; provides token;
contract C {
    payable entry fn dep(signer s: Address, amt: i64) effects(token) { token.deposit(s, amt); }
}`,
    },
    {
      id: 'denies overrides requires and blocks token',
      code: 'E_CAPABILITY_CONTRADICTION',
      src: `module m; requires token; denies token;
contract C {
    payable entry fn dep(signer s: Address, amt: i64) effects(token) { token.deposit(s, amt); }
}`,
    },
    {
      id: 'E_LEGACY_V0_REMOVED on v0.x syntax',
      code: 'E_LEGACY_V0_REMOVED',
      src: `APP "OldApp"\nPAGE Home\nEND`,
    },
  ];

  for (const nc of negCases) {
    const res = await checkManifestSource(nc.src);
    const hasExpected =
      !res.ok &&
      res.diagnostics.some(
        (d) =>
          d.code === nc.code ||
          (nc.code === 'E_CAPABILITY_CONTRADICTION' &&
            (d.code === 'E_CAPABILITY_DENIED' || d.code === 'E_CAPABILITY_CONTRADICTION'))
      );
    record(
      `3.x Static check rejects ${nc.id}`,
      hasExpected,
      `got diagnostics: ${res.diagnostics.map((d) => `${d.code}`).join(', ')}`
    );
  }

  // Child/imported module denial propagation check
  const parentDeniesChild = await checkManifestSource(
    `module app;
requires state;
denies token;
import { send_pay } from "./child";
fn main() -> i64 { return 0; }`,
    {
      files: {
        'child.manifest': `module child;
requires token;
export fn send_pay() -> void { }`,
      },
    }
  );
  record(
    '3.12 Parent module `denies token` rejects importing module requiring `token`',
    !parentDeniesChild.ok &&
      parentDeniesChild.diagnostics.some(
        (d) => d.code === 'E_CAPABILITY_DENIED' || d.code === 'E_CAPABILITY_CONTRADICTION'
      ),
    parentDeniesChild.diagnostics.map((d) => `${d.code}:${d.message}`).join('; ')
  );

  // --------------------------------------------------------------------------
  // 4. Multi-Chain Target Compilation & Real EVM / TON Execution
  // --------------------------------------------------------------------------
  console.log('\n--- Section 4: Multi-Chain Target Backends (EVM, TON, Solana, Move & Non-Chain Rejections) ---');

  // 4.1 Real EVM multi-transaction session
  let evmSessionOk = false;
  let evmDetail = '';
  try {
    const evmSession = await deployEvmContractSession(proCheck.mir!);
    const aliceEvm = '0x1111111111111111111111111111111111111111';
    const bobEvm = '0x2222222222222222222222222222222222222222';
    await evmSession.fundAccount(aliceEvm, 10_000_000_000n);
    const preInit = await evmSession.call('deposit', [aliceEvm, 500n], { caller: aliceEvm, value: 500n });
    const initTx = await evmSession.call('initialize', [aliceEvm], { caller: aliceEvm });
    const dupInitTx = await evmSession.call('initialize', [bobEvm], { caller: bobEvm });
    const depTx = await evmSession.call('deposit', [aliceEvm, 500n], { caller: aliceEvm, value: 500n });
    const bal1 = await evmSession.call('balance_of', [aliceEvm], { caller: aliceEvm });
    const overTx = await evmSession.call('withdraw', [aliceEvm, bobEvm, 900n], { caller: aliceEvm });
    const balAfterOver = await evmSession.call('balance_of', [aliceEvm], { caller: aliceEvm });
    const wdrTx = await evmSession.call('withdraw', [aliceEvm, bobEvm, 200n], { caller: aliceEvm });
    const bal2 = await evmSession.call('balance_of', [aliceEvm], { caller: aliceEvm });
    const bobWei = await evmSession.getBalance(bobEvm);

    evmSessionOk =
      preInit.reverted &&
      initTx.ok &&
      initTx.events.some((e) => e.name === 'Initialized') &&
      dupInitTx.reverted &&
      depTx.ok &&
      depTx.events.some((e) => e.name === 'Deposited') &&
      bal1.ok &&
      bal1.returnValue === 500n &&
      overTx.reverted &&
      (overTx.revertReason || '').includes('InsufficientBalance') &&
      balAfterOver.returnValue === 500n &&
      wdrTx.ok &&
      wdrTx.events.some((e) => e.name === 'Withdrawn') &&
      bal2.returnValue === 300n &&
      bobWei === 200n;
    if (!evmSessionOk) {
      evmDetail = JSON.stringify({ preInit: preInit.reverted, initTx: initTx.ok, depTx: depTx.ok, bal1: String(bal1.returnValue), overTx: overTx.revertReason, wdrTx: wdrTx.ok, bal2: String(bal2.returnValue), bobWei: String(bobWei) });
    }
  } catch (err: any) {
    evmDetail = err?.message || String(err);
  }
  record('4.1 EVM (`solc` + `@ethereumjs/evm`) runs full multi-tx Vault session with real reverts & events', evmSessionOk, evmDetail);

  // EVM multiple signers diagnostic
  const multiSignerSrc = `module ms; requires state;
contract Multi {
    state { ok: bool = false; }
    entry fn dual(signer a: Address, signer b: Address) effects(state) {
        if a != b { self.ok = true; }
    }
}`;
  const evmMultiSigner = await compileManifestV1(multiSignerSrc, { target: 'evm-solidity' });
  record(
    '4.2 EVM rejects multi-signer entry method explicitly with E_EVM_MULTIPLE_SIGNERS',
    !evmMultiSigner.success && evmMultiSigner.diagnostics.some((d) => d.code === 'E_EVM_MULTIPLE_SIGNERS')
  );

  // 4.3 Real TON multi-transaction session
  let tonSessionOk = false;
  let tonDetail = '';
  try {
    const tonSession = await deployTonContractSession(proCheck.mir!);
    const aliceTon = await tonSession.createAccount('alice');
    const bobTon = await tonSession.createAccount('bob');
    const preInit = await tonSession.call('deposit', [aliceTon, 1_000_000n], { caller: aliceTon, value: 100_000_000n });
    const initTx = await tonSession.call('initialize', [aliceTon], { caller: aliceTon });
    const dupInit = await tonSession.call('initialize', [bobTon], { caller: bobTon });
    const depTx = await tonSession.call('deposit', [aliceTon, 2_000_000n], { caller: aliceTon, value: 100_000_000n });
    const bal1 = await tonSession.call('balance_of', [aliceTon]);
    const overTx = await tonSession.call('withdraw', [aliceTon, bobTon, 5_000_000n], { caller: aliceTon });
    const balAfterOver = await tonSession.call('balance_of', [aliceTon]);
    const wdrTx = await tonSession.call('withdraw', [aliceTon, bobTon, 500_000n], { caller: aliceTon });
    const bal2 = await tonSession.call('balance_of', [aliceTon]);

    tonSessionOk =
      preInit.aborted &&
      initTx.ok &&
      initTx.events.some((e) => e.name === 'Initialized') &&
      dupInit.aborted &&
      depTx.ok &&
      depTx.events.some((e) => e.name === 'Deposited') &&
      bal1.ok &&
      bal1.returnValue === 2_000_000n &&
      overTx.aborted &&
      balAfterOver.returnValue === 2_000_000n &&
      wdrTx.ok &&
      wdrTx.events.some((e) => e.name === 'Withdrawn') &&
      bal2.returnValue === 1_500_000n;
    if (!tonSessionOk) {
      tonDetail = JSON.stringify({ preInit: preInit.aborted, initTx: initTx.ok, dupInit: dupInit.aborted, depTx: depTx.ok, bal1: String(bal1.returnValue), overTx: overTx.aborted, wdrTx: wdrTx.ok, bal2: String(bal2.returnValue) });
    }
  } catch (err: any) {
    tonDetail = err?.message || String(err);
  }
  record('4.3 TON (`@tact-lang/compiler` + `@ton/sandbox`) runs full multi-tx Vault session on real TVM', tonSessionOk, tonDetail);

  // TON string-keyed StateMap explicit diagnostic
  const strMapSrc = `module strmap; requires state;
contract SMap {
    state { scores: StateMap<str, i64>; }
    entry fn put(k: str, v: i64) effects(state) { self.scores.set(k, v); }
}`;
  const tonStrMap = await compileManifestV1(strMapSrc, { target: 'ton-tact' });
  record(
    '4.4 TON Tact rejects string-keyed StateMap explicitly with E_TACT_UNSUPPORTED_STATEMAP_KEY',
    !tonStrMap.success && tonStrMap.diagnostics.some((d) => d.code === 'E_TACT_UNSUPPORTED_STATEMAP_KEY')
  );

  // 4.5 Solana Anchor + Move lowering + nested StateMap diagnostics
  const solVault = await compileManifestV1(proSrc, { target: 'solana-sbf' });
  const moveVault = await compileManifestV1(proSrc, { target: 'move' });
  const nestedMapSrc = `module n; requires state;
contract N {
    state { nested: StateMap<Address, StateMap<Address, i64>>; }
    view fn ok() -> i64 effects(state) { return 0; }
}`;
  const solNested = await compileManifestV1(nestedMapSrc, { target: 'solana-sbf' });
  const moveNested = await compileManifestV1(nestedMapSrc, { target: 'move' });

  record(
    '4.5 Solana (`solana-sbf`) compiles canonical Vault to Anchor Rust + IDL JSON with PDAs & errors',
    Boolean(
      solVault.success &&
        solVault.rustCode?.includes('#[program]') &&
        solVault.rustCode?.includes('#[error_code]') &&
        solVault.artifacts.some((a) => a.filename.endsWith('.json'))
    )
  );
  record(
    '4.6 Move (`move`) compiles canonical Vault to Aptos Move (`has key`, Table, #[event], #[view])',
    Boolean(
      moveVault.success &&
        moveVault.moveCode?.includes('has key') &&
        moveVault.moveCode?.includes('Table') &&
        moveVault.moveCode?.includes('#[view]')
    )
  );
  // Source-level nested StateMap rejected statically; MIR-level nested StateMap & unsupported key rejected explicitly by Solana/Move backends
  const solBoolMap = await compileManifestV1(
    `module bmap; requires state;
contract BMap {
    state { flags: StateMap<bool, i64>; }
    view fn ok() -> i64 effects(state) { return 0; }
}`,
    { target: 'solana-sbf' }
  );
  const syntheticNestedMir: any = {
    ...proCheck.mir!,
    contracts: [
      {
        ...proCheck.mir!.contracts![0],
        stateFields: [
          {
            name: 'nested',
            type: {
              kind: 'state_map',
              key: { kind: 'address' },
              value: { kind: 'state_map', key: { kind: 'address' }, value: { kind: 'i64' } },
            },
            span: { line: 1, column: 1 },
          },
        ],
      },
    ],
  };
  const solMirNested = compileCanonicalContractToSolana(syntheticNestedMir);
  const moveMirNested = buildMoveTarget(syntheticNestedMir);
  record(
    '4.7 Nested & unsupported StateMaps fail explicitly (semantic E_STATEMAP_OUTSIDE_CONTRACT, Solana E_SOLANA_UNSUPPORTED_STATEMAP, Move E_MOVE_UNSUPPORTED_STATEMAP)',
    !solNested.success &&
      solNested.diagnostics.some((d) => d.code === 'E_STATEMAP_OUTSIDE_CONTRACT') &&
      !moveNested.success &&
      moveNested.diagnostics.some((d) => d.code === 'E_STATEMAP_OUTSIDE_CONTRACT') &&
      !solBoolMap.success &&
      solBoolMap.diagnostics.some((d) => d.code === 'E_SOLANA_UNSUPPORTED_STATEMAP') &&
      !solMirNested.success &&
      solMirNested.diagnostics.some((d) => d.code === 'E_SOLANA_UNSUPPORTED_STATEMAP') &&
      !moveMirNested.success &&
      moveMirNested.diagnostics.some((d) => d.code === 'E_MOVE_UNSUPPORTED_STATEMAP')
  );

  // 4.8 Non-chain targets explicitly reject contract storage semantics
  const webVault = await compileManifestV1(proSrc, { target: 'web-js' });
  const wasmVault = await compileManifestV1(proSrc, { target: 'wasm' });
  const nativeVault = await compileManifestV1(proSrc, { target: 'native' });
  record(
    '4.8 Non-chain targets (`web-js`, `wasm`, `native`) emit explicit E_*_UNSUPPORTED_CONTRACT diagnostics',
    !webVault.success &&
      webVault.diagnostics.some((d) => d.code === 'E_WEBJS_UNSUPPORTED_CONTRACT') &&
      !wasmVault.success &&
      wasmVault.diagnostics.some((d) => d.code === 'E_WASM_UNSUPPORTED_CONTRACT') &&
      !nativeVault.success &&
      nativeVault.diagnostics.some((d) => d.code === 'E_NATIVE_UNSUPPORTED_CONTRACT')
  );

  // --------------------------------------------------------------------------
  // 5. Legacy Solana Migrator, Foreign Escape Hatch & Architecture Invariants
  // --------------------------------------------------------------------------
  console.log('\n--- Section 5: Migrator, Escape Hatch, Studio & Express Server ---');

  const legacySolanaPath = path.resolve('examples/contracts/solana_escrow_vault.manifest');
  const legacySolanaSrc = fs.readFileSync(legacySolanaPath, 'utf-8');
  const migratedContract = migrateSolanaProgramToContract(legacySolanaSrc, { targetProfile: 'professional' });
  const migratedCheck = await checkManifestSource(migratedContract.migratedSource, { profile: 'professional' });
  record(
    '5.1 migrateSolanaProgramToContract upgrades legacy Solana PROGRAM example to compiling canonical contract',
    migratedContract.changes.length > 0 && migratedCheck.ok && Boolean(migratedCheck.mir?.contracts?.length),
    migratedCheck.diagnostics.map((d) => `${d.code}:${d.message}`).join('; ')
  );

  const escapeContractSpec = {
    id: 'test-js-escape',
    category: 'browser-js' as const,
    languageRuntime: 'JavaScript',
    entryPoint: 'run',
    requiredToolchain: 'V8',
    capabilities: ['console'],
    inputSchema: { x: { type: 'number' as const, required: true } },
    outputSchema: { doubled: { type: 'number' as const, required: true } },
    resourceLimits: { timeoutMs: 1000, maxMemoryMb: 32, maxPayloadBytes: 65536 },
    trustLevel: 'sandboxed' as const,
    isolation: 'worker' as const,
    reproducible: true,
    offlineAvailable: true,
  };
  const escapeNoGrant = validateEscapeHatchContract(escapeContractSpec, [], [], 'cli');
  const escapeSpecValid = validateEscapeHatchContract(escapeContractSpec, ['console'], [], 'cli');
  const escapeRun = await executeEscapeHatch(escapeContractSpec, {
    environment: 'cli',
    hostGrantedCapabilities: ['console'],
    inputs: { x: 21 },
    jsSource: 'function run(inputs) { return { doubled: inputs.x * 2 }; }',
  });
  record(
    '5.2 Foreign escape-hatch matrix enforces least-privilege grants & executes sandboxed JS with inheritsManifestGuarantees=false',
    FOREIGN_LANGUAGE_INTEROP_MATRIX.length >= 9 &&
      !escapeNoGrant.valid &&
      escapeNoGrant.errors.some((e) => e.code === 'E_ESCAPE_CAPABILITY_REQUIRED') &&
      escapeSpecValid.valid &&
      escapeSpecValid.inheritsManifestGuarantees === false &&
      escapeRun.ok &&
      escapeRun.inheritsManifestGuarantees === false &&
      escapeRun.outputs?.doubled === 42,
    [...escapeSpecValid.errors.map((e) => `${e.code}:${e.message}`), escapeRun.error].filter(Boolean).join('; ')
  );

  // Studio Autocomplete, Linter, Templates & ExecutionOrchestrator on canonical Vault
  const docState = EditorState.create({ doc: 'contract Vault {\n    pay' });
  const compRes = await manifestAutocomplete(new CompletionContext(docState, docState.doc.length, true));
  const lintVault = await collectManifestEditorDiagnostics({ state: EditorState.create({ doc: proSrc }) } as any);
  const vaultTpl = TEMPLATES.find((t) => t.id === 'stage12-canonical-vault');
  const orch = ExecutionOrchestrator.getInstance();
  let tplExecMvm: any = null;
  let tplExecSol: any = null;
  if (vaultTpl) {
    tplExecMvm = await orch.executeProject(vaultTpl);
    tplExecSol = await orch.executeProject(vaultTpl, { targetOverride: 'solana-sbf' } as any);
  }
  record(
    '5.3 Studio autocomplete, linter, TEMPLATES, and ExecutionOrchestrator handle Stage 12 contracts cleanly',
    Boolean(
      compRes?.options.some((o) => o.label === 'contract') &&
        compRes?.options.some((o) => o.label === 'StateMap') &&
        lintVault.length === 0 &&
        vaultTpl &&
        tplExecMvm?.success &&
        tplExecSol?.success
    ),
    [tplExecMvm?.error, tplExecSol?.error].filter(Boolean).join('; ')
  );

  // Express /api/compile check on canonical Vault
  const server = createManifestServerApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', (err) => reject(err));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const evmApi = await (
      await fetch(`${base}/api/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: proSrc, target: 'evm-solidity' }),
      })
    ).json();
    const tonApi = await (
      await fetch(`${base}/api/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: proSrc, target: 'ton-tact' }),
      })
    ).json();
    record(
      '5.4 Express /api/compile compiles canonical Stage 12 Vault to real EVM bytecode and TON Tact BoC',
      Boolean(evmApi.success && evmApi.bytecodeHex && tonApi.success && tonApi.codeBocLength > 0)
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Stage 6 4-file runtime import ban & prebuilt WASM preservation check
  const bannedTargets = [
    'semantics/type-checker',
    'semantics/module-resolver',
    'ir/typed-ir-builder',
    'ir/ir-optimizer',
    'bytecode/mbc-compiler',
    'bytecode/mbc-reader',
    'core/parse-unified',
  ];
  const fourFiles = [
    'manifest-core/src/pipeline.ts',
    'manifest-core/src/cli.ts',
    'src/studio/editor/manifest-linter.ts',
    'src/studio/editor/manifest-autocomplete.ts',
  ];
  const importViolations: string[] = [];
  for (const rel of fourFiles) {
    const src = fs.readFileSync(path.resolve(rel), 'utf-8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (/^\s*import\s+(?!type\b)/.test(ln)) {
        for (const ban of bannedTargets) {
          if (ln.includes(ban)) {
            importViolations.push(`${rel}:${i + 1} -> ${ban}`);
          }
        }
      }
    }
  }
  const wasmExists = fs.existsSync(path.resolve('public/wasm/mvm_wasm.wasm'));
  record(
    '5.5 Stage 6 4-file import ban intact and prebuilt mvm_wasm.wasm preserved',
    importViolations.length === 0 && wasmExists,
    importViolations.join(', ')
  );

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nStage 12 Summary: ${passed}/${results.length} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runStage12Tests().catch((err) => {
  console.error(err);
  process.exit(1);
});
