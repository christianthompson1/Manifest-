/**
 * Node-only EVM Solidity Toolchain & @ethereumjs/evm Execution Harness.
 * Must NEVER be imported by browser Studio bundles.
 */
import solc from 'solc';
import { createEVM } from '@ethereumjs/evm';
import { bytesToBigInt, createAddressFromString, hexToBytes } from '@ethereumjs/util';
import { MIRModule } from '../ir/typed-ir.ts';
import { SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { buildEvmSolidityTarget, EvmSolidityBuildResult } from './evm-solidity-target.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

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
    // @ethereumjs/evm log tuple: [addressBytes, topicsArray, dataBytes]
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

function decodeRevertReason(returnValue: Uint8Array): string | undefined {
  if (!returnValue || returnValue.length < 4) return undefined;
  const selector = Buffer.from(returnValue.slice(0, 4)).toString('hex');
  if (selector === '4e487b71' && returnValue.length >= 36) {
    // Solidity Panic(uint256 code)
    const code = bytesToBigInt(returnValue.slice(4, 36));
    if (code === 0x11n) return 'Solidity Panic(0x11): Arithmetic overflow/underflow';
    if (code === 0x12n) return 'Solidity Panic(0x12): Division or modulo by zero';
    if (code === 0x32n) return 'Solidity Panic(0x32): Array index out of bounds';
    return `Solidity Panic(0x${code.toString(16)})`;
  }
  if (selector === '08c379a0') {
    // Error(string)
    const msg = decodeAbiString(returnValue.slice(4));
    return msg || 'Solidity Error(string)';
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
      decodeRevertReason(deployResult.execResult.returnValue) ||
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

  // Find selector for entry function (`main(...)`)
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
      decodeRevertReason(callRes.execResult.returnValue) ||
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
