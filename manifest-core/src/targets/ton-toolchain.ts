/**
 * Node-only TON Tact Compiler (@tact-lang/compiler) & @ton/sandbox TVM Execution Harness.
 * Must NEVER be imported by browser Studio bundles.
 */
import { createRequire } from 'node:module';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, contractAddress, toNano, TupleItem } from '@ton/core';
import { MIRModule } from '../ir/typed-ir.ts';
import { SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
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

export interface TonContractCallResult {
  ok: boolean;
  returnValue?: unknown;
  events: Array<{ name: string; args: Record<string, unknown> }>;
  tvmExitCode?: number;
  gasUsed?: string;
  aborted: boolean;
  abortReason?: string;
}

export interface TonContractSession {
  contractName: string;
  contractAddress: string;
  abi: any;
  compiled: TonCompileResult;
  createAccount(name: string): Promise<string>;
  getBalance(addressStr: string): Promise<bigint>;
  getContractBalance(): Promise<bigint>;
  call(
    methodName: string,
    args?: unknown[],
    options?: { caller?: string; value?: bigint }
  ): Promise<TonContractCallResult>;
}

function encodeTactMessageBody(abiType: any, args: unknown[]): Cell {
  const b = beginCell();
  if (typeof abiType.header === 'number') {
    b.storeUint(abiType.header, 32);
  }
  const fields: any[] = abiType.fields || [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const v = args[i];
    const t = f.type;
    if (t?.kind === 'simple') {
      if (t.type === 'address') {
        b.storeAddress(Address.parse(String(v)));
      } else if (t.type === 'bool') {
        b.storeBit(Boolean(v));
      } else if (t.type === 'string') {
        b.storeStringRefTail(String(v ?? ''));
      } else if (t.type === 'int') {
        const bits = typeof t.format === 'number' ? t.format : 257;
        b.storeInt(BigInt((v as any) ?? 0), bits);
      } else if (t.type === 'uint') {
        const bits = typeof t.format === 'number' ? t.format : 256;
        b.storeUint(BigInt((v as any) ?? 0), bits);
      } else {
        throw new Error(`Unsupported Tact message field type '${t.type}'`);
      }
    } else {
      throw new Error(`Unsupported Tact ABI field kind '${t?.kind}'`);
    }
  }
  return b.endCell();
}

function decodeTactMessageEvents(
  externals: Array<{ body: Cell }>,
  abi: any,
  eventMessageMap: Record<string, string>
): Array<{ name: string; args: Record<string, unknown> }> {
  const typeByHeader = new Map<number, any>();
  for (const t of abi?.types || []) {
    if (typeof t.header === 'number' && eventMessageMap[t.name]) {
      typeByHeader.set(t.header, t);
    }
  }
  const events: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const ext of externals || []) {
    try {
      const sl = ext.body.beginParse();
      if (sl.remainingBits < 32) continue;
      const hdr = sl.loadUint(32);
      const t = typeByHeader.get(hdr);
      if (!t) continue;
      const argsObj: Record<string, unknown> = {};
      for (const f of t.fields || []) {
        const ft = f.type;
        if (ft?.kind === 'simple') {
          if (ft.type === 'address') {
            argsObj[f.name] = sl.loadAddress().toString();
          } else if (ft.type === 'bool') {
            argsObj[f.name] = sl.loadBit();
          } else if (ft.type === 'string') {
            argsObj[f.name] = sl.loadStringRefTail();
          } else if (ft.type === 'int') {
            const bits = typeof ft.format === 'number' ? ft.format : 257;
            argsObj[f.name] = sl.loadIntBig(bits);
          } else if (ft.type === 'uint') {
            const bits = typeof ft.format === 'number' ? ft.format : 256;
            argsObj[f.name] = sl.loadUintBig(bits);
          }
        }
      }
      events.push({ name: eventMessageMap[t.name], args: argsObj });
    } catch {
      // Ignore unrelated external messages
    }
  }
  return events;
}

function encodeTactGetterTupleArgs(getterAbi: any, args: unknown[]): TupleItem[] {
  const abiArgs: any[] = getterAbi.arguments || [];
  return abiArgs.map((a, idx) => {
    const val = args[idx];
    const t = a.type;
    if (t?.kind === 'simple') {
      if (t.type === 'bool') {
        return { type: 'int', value: val ? -1n : 0n };
      }
      if (t.type === 'int' || t.type === 'uint') {
        return { type: 'int', value: BigInt((val as any) ?? 0) };
      }
      if (t.type === 'address') {
        return {
          type: 'slice',
          cell: beginCell().storeAddress(Address.parse(String(val))).endCell(),
        };
      }
      if (t.type === 'string') {
        return {
          type: 'slice',
          cell: beginCell().storeStringTail(String(val ?? '')).endCell(),
        };
      }
    }
    throw new Error(`Unsupported TON getter argument type '${t?.type || 'unknown'}'`);
  });
}

function decodeTactGetterReturn(returnType: SemanticType | undefined, stackReader: any): unknown {
  if (!returnType || returnType.kind === 'void') return undefined;
  if (returnType.kind === 'bool') {
    return stackReader.readBigNumber() !== 0n;
  }
  if (returnType.kind === 'i64') {
    return stackReader.readBigNumber();
  }
  if (returnType.kind === 'str') {
    return stackReader.readString();
  }
  if (returnType.kind === 'address' || returnType.kind === 'signer') {
    return stackReader.readAddress().toString();
  }
  return stackReader.readBigNumberOpt?.() ?? undefined;
}

/**
 * Deploys a compiled canonical Manifest contract (via `@tact-lang/compiler`) into a
 * persistent `@ton/sandbox` TVM instance and provides multi-transaction calls & getters.
 */
export async function deployTonContractSession(mir: MIRModule): Promise<TonContractSession> {
  const tactBuild = buildTonTactTarget(mir);
  const compiled = await compileTactInMemory(tactBuild);
  if (!compiled.success || !compiled.codeCellBase64 || !compiled.abi) {
    const errText = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
    throw new Error(`TON contract compilation failed: ${errText || 'unknown error'}`);
  }

  const code = Cell.fromBase64(compiled.codeCellBase64);
  const data = beginCell().storeUint(0, 1).endCell();
  const blockchain = await Blockchain.create();
  const deployer = await blockchain.treasury('deployer');
  const contractAddr = contractAddress(0, { code, data });

  const wallets = new Map<string, SandboxContract<TreasuryContract>>();
  wallets.set(deployer.address.toString(), deployer);

  // Deploy contract immediately so `init()` initializes `_initialized` flag and storage
  const deployTx = await deployer.send({
    to: contractAddr,
    value: toNano('1'),
    init: { code, data },
    body: beginCell().storeUint(0, 32).storeStringTail('__deploy__').endCell(),
  });
  const deployCompute: any = (deployTx.transactions[1]?.description as any)?.computePhase;
  if (deployCompute && deployCompute.type === 'vm' && deployCompute.success === false) {
    throw new Error(`TON contract deploy aborted with exit code ${deployCompute.exitCode}`);
  }

  return {
    contractName: tactBuild.contractName,
    contractAddress: contractAddr.toString(),
    abi: compiled.abi,
    compiled,
    async createAccount(name: string): Promise<string> {
      const w = await blockchain.treasury(name);
      wallets.set(w.address.toString(), w);
      return w.address.toString();
    },
    async getBalance(addressStr: string): Promise<bigint> {
      const w = wallets.get(addressStr);
      if (w) return await w.getBalance();
      const smc = await blockchain.getContract(Address.parse(addressStr));
      return smc.balance;
    },
    async getContractBalance(): Promise<bigint> {
      const smc = await blockchain.getContract(contractAddr);
      return smc.balance;
    },
    async call(
      methodName: string,
      args: unknown[] = [],
      options?: { caller?: string; value?: bigint }
    ): Promise<TonContractCallResult> {
      const meta = tactBuild.contractMethods?.[methodName];
      if (!meta) {
        return {
          ok: false,
          events: [],
          aborted: true,
          abortReason: `Method '${methodName}' not found on contract '${tactBuild.contractName}'`,
        };
      }

      if (meta.role === 'view') {
        const getterAbi = (compiled.abi.getters || []).find((g: any) => g.name === meta.getterName);
        if (!getterAbi) {
          return {
            ok: false,
            events: [],
            aborted: true,
            abortReason: `Compiled TON ABI has no getter '${meta.getterName}'.`,
          };
        }
        try {
          const tupleArgs = encodeTactGetterTupleArgs(getterAbi, args);
          const smc = await blockchain.getContract(contractAddr);
          const getRes = await smc.get(getterAbi.methodId, tupleArgs);
          if (getRes.exitCode !== 0 && getRes.exitCode !== 1) {
            const errDesc = compiled.abi.errors?.[String(getRes.exitCode)]?.message;
            return {
              ok: false,
              events: [],
              tvmExitCode: getRes.exitCode,
              gasUsed: getRes.gasUsed?.toString(),
              aborted: true,
              abortReason: `TVM getter '${methodName}' aborted with exit code ${getRes.exitCode}${errDesc ? ` (${errDesc})` : ''}`,
            };
          }
          const returnValue = decodeTactGetterReturn(meta.returnType, getRes.stackReader);
          return {
            ok: true,
            returnValue,
            events: [],
            tvmExitCode: getRes.exitCode,
            gasUsed: getRes.gasUsed?.toString(),
            aborted: false,
          };
        } catch (err: any) {
          const msg = err?.message || String(err);
          const m = msg.match(/exit_code:\s*(-?\d+)/i);
          const codeNum = m ? Number(m[1]) : undefined;
          const errDesc = codeNum !== undefined ? compiled.abi.errors?.[String(codeNum)]?.message : undefined;
          return {
            ok: false,
            events: [],
            tvmExitCode: codeNum,
            aborted: true,
            abortReason: errDesc ? `${errDesc} (exit ${codeNum})` : msg,
          };
        }
      }

      if (!meta.messageName) {
        return {
          ok: false,
          events: [],
          aborted: true,
          abortReason: `Method '${methodName}' is not callable as a TON message receiver.`,
        };
      }
      const msgAbi = (compiled.abi.types || []).find((t: any) => t.name === meta.messageName);
      if (!msgAbi) {
        return {
          ok: false,
          events: [],
          aborted: true,
          abortReason: `Compiled TON ABI has no message type '${meta.messageName}'.`,
        };
      }

      const senderWallet = options?.caller ? wallets.get(options.caller) || deployer : deployer;
      const body = encodeTactMessageBody(msgAbi, args);
      const sendValue = options?.value !== undefined ? options.value : toNano('0.2');

      const txRes = await senderWallet.send({
        to: contractAddr,
        value: sendValue,
        body,
      });

      const contractTx = txRes.transactions[1];
      const computePhase: any = contractTx?.description && (contractTx.description as any).computePhase;
      const gasUsed = computePhase?.gasUsed?.toString();

      if (computePhase && computePhase.type === 'vm' && computePhase.success === false) {
        const errCode = Number(computePhase.exitCode ?? -1);
        const errDesc = compiled.abi.errors?.[String(errCode)]?.message;
        return {
          ok: false,
          events: [],
          tvmExitCode: errCode,
          gasUsed,
          aborted: true,
          abortReason: errDesc
            ? `${errDesc} (TVM exit code ${errCode})`
            : `TVM compute phase aborted with exit code ${errCode}`,
        };
      }

      const actionPhase: any = contractTx?.description && (contractTx.description as any).actionPhase;
      if (actionPhase && actionPhase.success === false) {
        return {
          ok: false,
          events: [],
          tvmExitCode: Number(actionPhase.resultCode ?? -1),
          gasUsed,
          aborted: true,
          abortReason: `TVM action phase failed with code ${actionPhase.resultCode}`,
        };
      }

      const events = decodeTactMessageEvents(
        txRes.externals as any,
        compiled.abi,
        tactBuild.eventMessageMap || {}
      );
      return {
        ok: true,
        events,
        tvmExitCode: computePhase?.exitCode ?? 0,
        gasUsed,
        aborted: false,
      };
    },
  };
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
