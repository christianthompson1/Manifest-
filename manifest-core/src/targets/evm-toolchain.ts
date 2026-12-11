import { createRequire } from 'node:module';
import solc from 'solc';
import { createEVM } from '@ethereumjs/evm';
import { bytesToBigInt, createAddressFromString, hexToBytes } from '@ethereumjs/util';
import { MIRModule } from '../ir/typed-ir.ts';
import { SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { buildEvmSolidityTarget, EvmSolidityBuildResult } from './evm-solidity-target.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

const req = createRequire(import.meta.url);
const { keccak_256 } = req('@noble/hashes/sha3.js') as { keccak_256: (data: Uint8Array) => Uint8Array };

export interface EvmCompileBytecodeResult {
  success: boolean;
  solidityBuild: EvmSolidityBuildResult;
  bytecodeHex?: string;
  deployedBytecodeHex?: string;
  abi?: any[];
  methodIdentifiers?: Record<string, string>;
  diagnostics: SemanticDiagnostic[];
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
}

export interface EvmExecutionResult extends EvmCompileBytecodeResult {
  executed: boolean;
  executionStatus: ExecutionStatus;
  contractAddress?: string;
  returnValue?: string;
  rawReturnHex?: string;
  logs: string[];
  gasUsed?: string;
  reverted: boolean;
  revertReason?: string;
}

export interface EvmContractCallResult {
  ok: boolean;
  returnValues: unknown[];
  returnValue?: unknown;
  events: Array<{ name: string; args: Record<string, unknown> }>;
  gasUsed: string;
  reverted: boolean;
  revertReason?: string;
}

export interface EvmContractSession {
  contractName: string;
  contractAddress: string;
  abi: any[];
  compiled: EvmCompileBytecodeResult;
  fundAccount(addressHex: string, weiAmount: bigint): Promise<void>;
  getBalance(addressHex: string): Promise<bigint>;
  getContractBalance(): Promise<bigint>;
  call(
    methodName: string,
    args?: unknown[],
    options?: { caller?: string; value?: bigint }
  ): Promise<EvmContractCallResult>;
}

function keccakTopicHex(sig: string): string {
  const bytes = keccak_256(new TextEncoder().encode(sig));
  return Buffer.from(bytes).toString('hex');
}

function encodeAbiWordBigInt(val: bigint): string {
  const masked = val < 0n ? (1n << 256n) + val : val;
  return masked.toString(16).padStart(64, '0');
}

function encodeAbiParams(inputs: Array<{ type: string }>, args: unknown[]): string {
  const heads: string[] = [];
  const tails: string[] = [];
  let headSize = inputs.length * 32;
  const tailOffsets: number[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const t = inputs[i].type;
    const v = args[i];
    if (t === 'string') {
      tailOffsets.push(i);
      const utf8 = new TextEncoder().encode(String(v ?? ''));
      const paddedLen = Math.ceil(utf8.length / 32) * 32;
      const buf = new Uint8Array(32 + paddedLen);
      buf.set(Buffer.from(encodeAbiWordBigInt(BigInt(utf8.length)), 'hex'), 0);
      buf.set(utf8, 32);
      tails.push(Buffer.from(buf).toString('hex'));
      heads.push('');
    } else if (t === 'address') {
      const hex = String(v ?? '0x0000000000000000000000000000000000000000')
        .replace(/^0x/i, '')
        .toLowerCase()
        .padStart(40, '0')
        .slice(-40);
      heads.push(hex.padStart(64, '0'));
      tails.push('');
    } else if (t === 'bool') {
      heads.push(encodeAbiWordBigInt(v ? 1n : 0n));
      tails.push('');
    } else {
      heads.push(encodeAbiWordBigInt(BigInt((v as any) ?? 0)));
      tails.push('');
    }
  }

  let runningTailOffset = headSize;
  for (const idx of tailOffsets) {
    heads[idx] = encodeAbiWordBigInt(BigInt(runningTailOffset));
    runningTailOffset += tails[idx].length / 2;
  }
  return heads.join('') + tails.join('');
}

function decodeAbiTuple(outputs: Array<{ name?: string; type: string }>, bytes: Uint8Array): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < outputs.length; i++) {
    const off = i * 32;
    if (off + 32 > bytes.length) {
      out.push(undefined);
      continue;
    }
    const t = outputs[i].type;
    const slice = bytes.slice(off, off + 32);
    if (t === 'bool') {
      out.push(bytesToBigInt(slice) !== 0n);
    } else if (t === 'address') {
      out.push(`0x${Buffer.from(slice.slice(12, 32)).toString('hex')}`);
    } else if (t === 'string') {
      const strOffset = Number(bytesToBigInt(slice));
      if (strOffset + 32 <= bytes.length) {
        const strLen = Number(bytesToBigInt(bytes.slice(strOffset, strOffset + 32)));
        const dataEnd = Math.min(bytes.length, strOffset + 32 + strLen);
        out.push(new TextDecoder().decode(bytes.slice(strOffset + 32, dataEnd)));
      } else {
        out.push('');
      }
    } else if (t.startsWith('int')) {
      const w = bytesToBigInt(slice);
      const two255 = 1n << 255n;
      const two256 = 1n << 256n;
      out.push(w >= two255 ? w - two256 : w);
    } else {
      out.push(bytesToBigInt(slice));
    }
  }
  return out;
}

function decodeAbiString(returnBytes: Uint8Array): string {
  if (returnBytes.length < 64) return '';
  const view = new DataView(returnBytes.buffer, returnBytes.byteOffset, returnBytes.byteLength);
  const offset = Number(view.getBigUint64(24));
  if (offset + 32 > returnBytes.length) return '';
  const strLen = Number(view.getBigUint64(offset + 24));
  const dataStart = offset + 32;
  if (dataStart + strLen > returnBytes.length) return '';
  return new TextDecoder().decode(returnBytes.slice(dataStart, dataStart + strLen));
}

function decodeAbiInt64(returnBytes: Uint8Array): bigint {
  if (returnBytes.length < 32) return 0n;
  const word = bytesToBigInt(returnBytes.slice(0, 32));
  const twoPow255 = 1n << 255n;
  const twoPow256 = 1n << 256n;
  return word >= twoPow255 ? word - twoPow256 : word;
}

function decodeManifestLogEvents(
  rawLogs: Array<any>,
  manifestLogTopic0?: string
): string[] {
  const out: string[] = [];
  for (const log of rawLogs) {
    const topics: Uint8Array[] = log[1] || [];
    const dataBytes: Uint8Array = log[2] || new Uint8Array();
    if (manifestLogTopic0 && topics.length > 0) {
      const topicHex = Buffer.from(topics[0]).toString('hex');
      if (topicHex !== manifestLogTopic0) continue;
    }
    const decoded = decodeAbiString(dataBytes);
    if (decoded !== undefined) out.push(decoded);
  }
  return out;
}

function decodeAbiEvents(rawLogs: Array<any>, abi: any[]): Array<{ name: string; args: Record<string, unknown> }> {
  const evAbis = (abi || []).filter((x) => x.type === 'event');
  const topicMap = new Map<string, any>();
  for (const ev of evAbis) {
    const sig = `${ev.name}(${(ev.inputs || []).map((i: any) => i.type).join(',')})`;
    topicMap.set(keccakTopicHex(sig), ev);
  }
  const events: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const log of rawLogs) {
    const topics: Uint8Array[] = log[1] || [];
    const dataBytes: Uint8Array = log[2] || new Uint8Array();
    if (topics.length === 0) continue;
    const t0 = Buffer.from(topics[0]).toString('hex');
    const evAbi = topicMap.get(t0);
    if (!evAbi) continue;
    const nonIndexed = (evAbi.inputs || []).filter((i: any) => !i.indexed);
    const decoded = decodeAbiTuple(nonIndexed, dataBytes);
    const argsObj: Record<string, unknown> = {};
    nonIndexed.forEach((inp: any, idx: number) => {
      argsObj[inp.name || `arg${idx}`] = decoded[idx];
    });
    events.push({ name: evAbi.name, args: argsObj });
  }
  return events;
}

function decodeRevertReason(returnValue: Uint8Array, abi?: any[]): string | undefined {
  if (!returnValue || returnValue.length < 4) return undefined;
  const selector = Buffer.from(returnValue.slice(0, 4)).toString('hex');
  if (selector === '4e487b71' && returnValue.length >= 36) {
    const code = bytesToBigInt(returnValue.slice(4, 36));
    if (code === 0x11n) return 'Solidity Panic(0x11): Arithmetic overflow/underflow';
    if (code === 0x12n) return 'Solidity Panic(0x12): Division or modulo by zero';
    if (code === 0x32n) return 'Solidity Panic(0x32): Array index out of bounds';
    return `Solidity Panic(0x${code.toString(16)})`;
  }
  if (selector === '08c379a0') {
    const msg = decodeAbiString(returnValue.slice(4));
    return msg || 'Solidity Error(string)';
  }
  for (const item of abi || []) {
    if (item.type !== 'error') continue;
    const sig = `${item.name}(${(item.inputs || []).map((i: any) => i.type).join(',')})`;
    if (keccakTopicHex(sig).slice(0, 8) === selector) {
      const vals = decodeAbiTuple(item.inputs || [], returnValue.slice(4));
      return `${item.name}(${vals.map((v) => String(v)).join(', ')})`;
    }
  }
  return `EVM revert (0x${Buffer.from(returnValue).toString('hex')})`;
}

/**
 * Compiles generated Solidity code via real `solc` Standard JSON Input.
 */
export function compileSolidityWithSolc(build: EvmSolidityBuildResult): EvmCompileBytecodeResult {
  if (!build.success || !build.solidityCode) {
    return {
      success: false,
      solidityBuild: build,
      diagnostics: build.diagnostics,
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
    };
  }

  const fileName = `${build.contractName}.sol`;
  const standardInput = {
    language: 'Solidity',
    sources: {
      [fileName]: { content: build.solidityCode },
    },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.methodIdentifiers'],
        },
      },
    },
  };

  let parsed: any;
  try {
    parsed = JSON.parse(solc.compile(JSON.stringify(standardInput)));
  } catch (err: any) {
    return {
      success: false,
      solidityBuild: build,
      diagnostics: [
        ...build.diagnostics,
        {
          code: 'E_SOLC_CRASH',
          severity: 'error',
          message: `solc invocation failed: ${err?.message || String(err)}`,
          line: 1,
          column: 1,
        },
      ],
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
    };
  }

  const solcDiags: SemanticDiagnostic[] = [];
  for (const err of parsed.errors || []) {
    if (err.severity === 'error') {
      solcDiags.push({
        code: `E_SOLC_${err.errorCode || 'ERROR'}`,
        severity: 'error',
        message: err.formattedMessage || err.message,
        line: err.sourceLocation?.start ? 1 : 1,
        column: 1,
      });
    }
  }

  const contractOut = parsed.contracts?.[fileName]?.[build.contractName];
  const bytecodeHex = contractOut?.evm?.bytecode?.object || '';
  const deployedBytecodeHex = contractOut?.evm?.deployedBytecode?.object || '';

  if (solcDiags.length > 0 || !bytecodeHex) {
    return {
      success: false,
      solidityBuild: build,
      diagnostics: [...build.diagnostics, ...solcDiags],
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
    };
  }

  return {
    success: true,
    solidityBuild: build,
    bytecodeHex,
    deployedBytecodeHex,
    abi: contractOut.abi,
    methodIdentifiers: contractOut.evm?.methodIdentifiers || {},
    diagnostics: build.diagnostics,
    compileStatus: 'COMPILE_SUCCEEDED',
    validationStatus: 'VALIDATION_SUCCEEDED',
  };
}

/**
 * Deploys a compiled canonical Manifest contract (or EVM module) to an in-process
 * persistent `@ethereumjs/evm` instance and provides real multi-transaction invocation.
 */
export async function deployEvmContractSession(
  mir: MIRModule,
  options?: { initialDeployerBalance?: bigint }
): Promise<EvmContractSession> {
  const solidityBuild = buildEvmSolidityTarget(mir);
  const compiled = compileSolidityWithSolc(solidityBuild);
  if (!compiled.success || !compiled.bytecodeHex || !compiled.abi) {
    const errText = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
    throw new Error(`EVM contract compilation failed: ${errText || 'unknown error'}`);
  }

  const evm = await createEVM();
  const defaultCaller = '0x1000000000000000000000000000000000000001';
  const deployerAddr = createAddressFromString(defaultCaller);
  await evm.stateManager.modifyAccountFields(deployerAddr, {
    balance: options?.initialDeployerBalance ?? 1_000_000_000_000_000_000n,
  });

  const deployResult = await evm.runCall({
    caller: deployerAddr,
    gasLimit: 10_000_000n,
    data: hexToBytes(`0x${compiled.bytecodeHex}`),
  });

  if (deployResult.execResult.exceptionError || !deployResult.createdAddress) {
    const reason =
      decodeRevertReason(deployResult.execResult.returnValue, compiled.abi) ||
      deployResult.execResult.exceptionError?.error ||
      'Contract deployment reverted';
    throw new Error(`EVM contract deployment reverted: ${reason}`);
  }

  const contractAddr = deployResult.createdAddress;

  return {
    contractName: solidityBuild.contractName,
    contractAddress: contractAddr.toString(),
    abi: compiled.abi,
    compiled,
    async fundAccount(addressHex: string, weiAmount: bigint) {
      const addr = createAddressFromString(addressHex);
      await evm.stateManager.modifyAccountFields(addr, { balance: weiAmount });
    },
    async getBalance(addressHex: string): Promise<bigint> {
      const acc = await evm.stateManager.getAccount(createAddressFromString(addressHex));
      return acc ? acc.balance : 0n;
    },
    async getContractBalance(): Promise<bigint> {
      const acc = await evm.stateManager.getAccount(contractAddr);
      return acc ? acc.balance : 0n;
    },
    async call(
      methodName: string,
      args: unknown[] = [],
      callOpts?: { caller?: string; value?: bigint }
    ): Promise<EvmContractCallResult> {
      const fnAbi = compiled.abi!.find((x: any) => x.type === 'function' && x.name === methodName);
      if (!fnAbi) {
        return {
          ok: false,
          returnValues: [],
          events: [],
          gasUsed: '0',
          reverted: true,
          revertReason: `Method '${methodName}' not found in contract ABI`,
        };
      }
      const sig = `${fnAbi.name}(${(fnAbi.inputs || []).map((i: any) => i.type).join(',')})`;
      const selectorHex =
        compiled.methodIdentifiers?.[sig] || keccakTopicHex(sig).slice(0, 8);
      const encodedArgs = encodeAbiParams(fnAbi.inputs || [], args);
      const callerAddr = createAddressFromString(callOpts?.caller || defaultCaller);

      const res = await evm.runCall({
        caller: callerAddr,
        to: contractAddr,
        value: callOpts?.value ?? 0n,
        gasLimit: 10_000_000n,
        data: hexToBytes(`0x${selectorHex}${encodedArgs}`),
      });

      const events = decodeAbiEvents(res.execResult.logs || [], compiled.abi!);
      const gasUsed = res.execResult.executionGasUsed.toString();

      if (res.execResult.exceptionError) {
        const revertReason =
          decodeRevertReason(res.execResult.returnValue, compiled.abi) ||
          res.execResult.exceptionError.error ||
          'EVM execution reverted';
        return {
          ok: false,
          returnValues: [],
          events: [],
          gasUsed,
          reverted: true,
          revertReason,
        };
      }

      const returnValues = decodeAbiTuple(fnAbi.outputs || [], res.execResult.returnValue);
      return {
        ok: true,
        returnValues,
        returnValue: returnValues.length === 1 ? returnValues[0] : returnValues.length === 0 ? undefined : returnValues,
        events,
        gasUsed,
        reverted: false,
      };
    },
  };
}

/**
 * Compiles Manifest Typed MIR -> Solidity -> solc EVM bytecode and optionally executes
 * constructor + entry method (`main()`) on real in-process `@ethereumjs/evm`.
 */
export async function compileAndRunEvmNode(
  mir: MIRModule,
  options?: { execute?: boolean; args?: Array<bigint | boolean> }
): Promise<EvmExecutionResult> {
  const solidityBuild = buildEvmSolidityTarget(mir);
  const compiled = compileSolidityWithSolc(solidityBuild);

  if (!compiled.success || !compiled.bytecodeHex) {
    return {
      ...compiled,
      executed: false,
      executionStatus: 'EXECUTION_FAILED',
      logs: [],
      reverted: false,
    };
  }

  if (options?.execute === false) {
    return {
      ...compiled,
      executed: false,
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      logs: [],
      reverted: false,
    };
  }

  const evm = await createEVM();
  const caller = createAddressFromString('0x1000000000000000000000000000000000000001');

  // Deploy contract (executes constructor / __init__)
  const deployResult = await evm.runCall({
    caller,
    gasLimit: 10_000_000n,
    data: hexToBytes(`0x${compiled.bytecodeHex}`),
  });

  if (deployResult.execResult.exceptionError || !deployResult.createdAddress) {
    const revertReason =
      decodeRevertReason(deployResult.execResult.returnValue, compiled.abi) ||
      deployResult.execResult.exceptionError?.error ||
      'Contract deployment reverted';
    return {
      ...compiled,
      executed: true,
      executionStatus: 'EXECUTION_FAILED',
      logs: decodeManifestLogEvents(deployResult.execResult.logs || []),
      gasUsed: deployResult.execResult.executionGasUsed.toString(),
      reverted: true,
      revertReason,
    };
  }

  const contractAddr = deployResult.createdAddress;
  const deployLogs = decodeManifestLogEvents(deployResult.execResult.logs || []);

  // Find selector for entry function (`main(...)` or contract view/entry)
  const entryName = solidityBuild.entryFunctionName;
  const sigKey = Object.keys(compiled.methodIdentifiers || {}).find((sig) =>
    sig.startsWith(`${entryName}(`)
  );
  if (!sigKey) {
    return {
      ...compiled,
      executed: false,
      executionStatus: 'EXECUTION_FAILED',
      contractAddress: contractAddr.toString(),
      logs: deployLogs,
      reverted: false,
      revertReason: `No ABI method selector found for entry function '${entryName}'`,
    };
  }

  const selectorHex = compiled.methodIdentifiers![sigKey];
  const encodedArgs = (options?.args || [])
    .map((val) => {
      if (typeof val === 'boolean') return (val ? 1n : 0n).toString(16).padStart(64, '0');
      const masked = val < 0n ? (1n << 256n) + val : val;
      return masked.toString(16).padStart(64, '0');
    })
    .join('');

  const callData = hexToBytes(`0x${selectorHex}${encodedArgs}`);
  const callRes = await evm.runCall({
    caller,
    to: contractAddr,
    gasLimit: 10_000_000n,
    data: callData,
  });

  const callLogs = decodeManifestLogEvents(callRes.execResult.logs || []);
  const allLogs = [...deployLogs, ...callLogs];

  if (callRes.execResult.exceptionError) {
    const revertReason =
      decodeRevertReason(callRes.execResult.returnValue, compiled.abi) ||
      callRes.execResult.exceptionError.error ||
      'EVM execution reverted';
    return {
      ...compiled,
      executed: true,
      executionStatus: 'EXECUTION_FAILED',
      contractAddress: contractAddr.toString(),
      rawReturnHex: Buffer.from(callRes.execResult.returnValue).toString('hex'),
      logs: allLogs,
      gasUsed: (
        deployResult.execResult.executionGasUsed + callRes.execResult.executionGasUsed
      ).toString(),
      reverted: true,
      revertReason,
    };
  }

  const rawRet = callRes.execResult.returnValue;
  const retKind: SemanticType['kind'] = solidityBuild.entryReturnKind;
  let returnValue = '';
  if (retKind === 'i64') {
    returnValue = decodeAbiInt64(rawRet).toString();
  } else if (retKind === 'bool') {
    returnValue = decodeAbiInt64(rawRet) !== 0n ? 'true' : 'false';
  } else if (retKind === 'str') {
    returnValue = decodeAbiString(rawRet);
  } else if (retKind === 'void') {
    returnValue = 'void';
  } else {
    returnValue = `0x${Buffer.from(rawRet).toString('hex')}`;
  }

  return {
    ...compiled,
    executed: true,
    executionStatus: 'EXECUTION_SUCCEEDED',
    contractAddress: contractAddr.toString(),
    returnValue,
    rawReturnHex: Buffer.from(rawRet).toString('hex'),
    logs: allLogs,
    gasUsed: (
      deployResult.execResult.executionGasUsed + callRes.execResult.executionGasUsed
    ).toString(),
    reverted: false,
  };
}
