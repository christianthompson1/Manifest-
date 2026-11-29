/**
 * Node-only TON Tact Compiler (@tact-lang/compiler) & @ton/sandbox TVM Execution Harness.
 * Must NEVER be imported by browser Studio bundles.
 */
import { createRequire } from 'node:module';
import { Blockchain } from '@ton/sandbox';
import { Cell, beginCell, contractAddress, toNano, TupleItem } from '@ton/core';
import { MIRModule } from '../ir/typed-ir.ts';
import { SemanticDiagnostic } from '../semantics/types.ts';
import { buildTonTactTarget, TonTactBuildResult } from './ton-tact-target.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

const req = createRequire(import.meta.url);

export interface TonCompileResult {
  success: boolean;
  tactBuild: TonTactBuildResult;
  codeBoc?: Uint8Array;
  codeCellBase64?: string;
  funcCode?: string;
  abiJson?: string;
  abi?: any;
  diagnostics: SemanticDiagnostic[];
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
}

export interface TonExecutionResult extends TonCompileResult {
  executed: boolean;
  executionStatus: ExecutionStatus;
  contractAddress?: string;
  returnValue?: string;
  tvmExitCode?: number;
  gasUsed?: string;
  debugLogs: string[];
  aborted: boolean;
  abortReason?: string;
}

/**
 * Compiles generated TON Tact source via @tact-lang/compiler in-memory virtual FS
 * to real FunC source, Fift asm, ABI JSON, and BoC bytecode cell.
 */
export async function compileTactInMemory(build: TonTactBuildResult): Promise<TonCompileResult> {
  if (!build.success || !build.tactCode) {
    return {
      success: false,
      tactBuild: build,
      diagnostics: build.diagnostics,
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
    };
  }

  try {
    const tactCompiler = req('@tact-lang/compiler');
    const stdlibFiles = req('@tact-lang/compiler/dist/stdlib/stdlib.js').files;

    const tactFile = `${build.contractName}.tact`;
    const projectName = 'manifest_ton';

    const project = tactCompiler.createVirtualFileSystem(
      '/',
      { [tactFile]: Buffer.from(build.tactCode, 'utf8').toString('base64') },
      false
    );
    const stdlib = tactCompiler.createVirtualFileSystem('@stdlib', stdlibFiles);

    // Silence @tact-lang/compiler verbose stdout progress lines during CLI/test runs
    const origLog = console.log;
    let res: any;
    try {
      console.log = () => {};
      res = await tactCompiler.build({
        config: { name: projectName, path: `/${tactFile}`, output: '/out' },
        project,
        stdlib,
      });
    } finally {
      console.log = origLog;
    }

    if (!res?.ok) {
      const errMsgs = (res?.error || []).map((e: any) => e?.message || String(e));
      return {
        success: false,
        tactBuild: build,
        diagnostics: [
          ...build.diagnostics,
          {
            code: 'E_TACT_COMPILER',
            severity: 'error',
            message: errMsgs.join('\n') || 'Tact compiler failed.',
            line: 1,
            column: 1,
          },
        ],
        compileStatus: 'COMPILE_FAILED',
        validationStatus: 'VALIDATION_FAILED',
      };
    }

    const pkgPath = project.resolve('out', `${projectName}_${build.contractName}.pkg`);
    const fcPath = project.resolve('out', `${projectName}_${build.contractName}.fc`);
    const fcCodePath = project.resolve('out', `${projectName}_${build.contractName}.code.fc`);
    const pkg = JSON.parse(project.readFile(pkgPath).toString('utf8'));
    const funcCode = project.exists(fcPath)
      ? project.readFile(fcPath).toString('utf8')
      : project.exists(fcCodePath)
        ? project.readFile(fcCodePath).toString('utf8')
        : undefined;
    const codeCell = Cell.fromBase64(pkg.code);
    const codeBoc = new Uint8Array(codeCell.toBoc());
    const abi = JSON.parse(pkg.abi);

    return {
      success: true,
      tactBuild: build,
      codeBoc,
      codeCellBase64: pkg.code,
      funcCode,
      abiJson: pkg.abi,
      abi,
      diagnostics: build.diagnostics,
      compileStatus: 'COMPILE_SUCCEEDED',
      validationStatus: 'VALIDATION_SUCCEEDED',
    };
  } catch (err: any) {
    return {
      success: false,
      tactBuild: build,
      diagnostics: [
        ...build.diagnostics,
        {
          code: 'E_TACT_COMPILER_EXCEPTION',
          severity: 'error',
          message: `Tact compiler exception: ${err?.message || String(err)}`,
          line: 1,
          column: 1,
        },
      ],
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
    };
  }
}

/**
 * Compiles Manifest Typed MIR -> Tact -> real FunC / BoC and executes contract deployment,
 * `receive("run")` state transition, and `get fun main(...)` getter in real `@ton/sandbox` TVM.
 */
export async function compileAndRunTonNode(
  mir: MIRModule,
  options?: { execute?: boolean; args?: Array<bigint | boolean> }
): Promise<TonExecutionResult> {
  const tactBuild = buildTonTactTarget(mir);
  const compiled = await compileTactInMemory(tactBuild);

  if (!compiled.success || !compiled.codeCellBase64 || !compiled.abi) {
    return {
      ...compiled,
      executed: false,
      executionStatus: 'EXECUTION_FAILED',
      debugLogs: [],
      aborted: false,
    };
  }

  if (options?.execute === false) {
    return {
      ...compiled,
      executed: false,
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      debugLogs: [],
      aborted: false,
    };
  }

  try {
    const code = Cell.fromBase64(compiled.codeCellBase64);
    // Initial data cell carries 1-bit lazy-init prefix (0 = uninitialized, triggers init() on first msg)
    const data = beginCell().storeUint(0, 1).endCell();

    const blockchain = await Blockchain.create();
    const deployer = await blockchain.treasury('deployer');
    const addr = contractAddress(0, { code, data });

    // Send `"run"` message with StateInit so init() + receive("run") execute in TVM
    const body = beginCell().storeUint(0, 32).storeStringTail('run').endCell();
    const txRes = await deployer.send({
      to: addr,
      value: toNano('0.5'),
      init: { code, data },
      body,
    });

    const contractTx = txRes.transactions[1];
    const computePhase: any = contractTx?.description && (contractTx.description as any).computePhase;
    const debugLogs: string[] = [];
    if (contractTx?.debugLogs) {
      debugLogs.push(String(contractTx.debugLogs));
    }

    if (computePhase && computePhase.type === 'vm' && computePhase.success === false) {
      const errCode = Number(computePhase.exitCode ?? -1);
      const errDesc = compiled.abi.errors?.[String(errCode)]?.message;
      return {
        ...compiled,
        executed: true,
        executionStatus: 'EXECUTION_FAILED',
        contractAddress: addr.toString(),
        tvmExitCode: errCode,
        gasUsed: computePhase.gasUsed?.toString(),
        debugLogs,
        aborted: true,
        abortReason: `TVM compute phase aborted with exit code ${errCode}${errDesc ? ` (${errDesc})` : ''}`,
      };
    }

    // Call `get fun main(...)` getter using exact methodId from compiled ABI
    const mainGetter = (compiled.abi.getters || []).find((g: any) => g.name === 'main');
    if (!mainGetter) {
      return {
        ...compiled,
        executed: false,
        executionStatus: 'EXECUTION_FAILED',
        contractAddress: addr.toString(),
        debugLogs,
        aborted: false,
        abortReason: 'Compiled TON ABI has no `main` getter.',
      };
    }

    const tupleArgs: TupleItem[] = (options?.args || []).map((val) => ({
      type: 'int',
      value: typeof val === 'boolean' ? (val ? -1n : 0n) : val,
    }));

    const smc = await blockchain.getContract(addr);
    const getRes = await smc.get(mainGetter.methodId, tupleArgs);
    if (getRes.vmLogs) {
      // keep debugLogs clean
    }

    if (getRes.exitCode !== 0 && getRes.exitCode !== 1) {
      const errDesc = compiled.abi.errors?.[String(getRes.exitCode)]?.message;
      return {
        ...compiled,
        executed: true,
        executionStatus: 'EXECUTION_FAILED',
        contractAddress: addr.toString(),
        tvmExitCode: getRes.exitCode,
        gasUsed: getRes.gasUsed?.toString(),
        debugLogs,
        aborted: true,
        abortReason: `TVM getter 'main' aborted with exit code ${getRes.exitCode}${errDesc ? ` (${errDesc})` : ''}`,
      };
    }

    let returnValue = '';
    if (tactBuild.entryReturnKind === 'void') {
      returnValue = 'void';
    } else if (tactBuild.entryReturnKind === 'bool') {
      const b = getRes.stackReader.readBigNumber();
      returnValue = b !== 0n ? 'true' : 'false';
    } else if (tactBuild.entryReturnKind === 'i64') {
      returnValue = getRes.stackReader.readBigNumber().toString();
    } else if (tactBuild.entryReturnKind === 'str') {
      returnValue = getRes.stackReader.readString();
    } else {
      returnValue = JSON.stringify(getRes.stack);
    }

    return {
      ...compiled,
      executed: true,
      executionStatus: 'EXECUTION_SUCCEEDED',
      contractAddress: addr.toString(),
      returnValue,
      tvmExitCode: getRes.exitCode,
      gasUsed: getRes.gasUsed?.toString(),
      debugLogs,
      aborted: false,
    };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const exitMatch = errMsg.match(/exit_code:\s*(-?\d+)/i);
    const parsedExit = exitMatch ? Number(exitMatch[1]) : undefined;
    return {
      ...compiled,
      executed: true,
      executionStatus: 'EXECUTION_FAILED',
      tvmExitCode: parsedExit,
      debugLogs: [],
      aborted: true,
      abortReason: errMsg,
    };
  }
}
