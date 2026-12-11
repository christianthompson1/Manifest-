import { formatManifestSource } from './core/formatter.ts';
import { SyntaxProfile } from './core/profile.ts';
import {
  checkManifestInRust,
  compileManifestInRust,
  RustAstSummary,
} from './engine/rust-engine.ts';
import type { OptimizationPassStats } from './ir/ir-optimizer.ts';
import type { MIRModule } from './ir/typed-ir.ts';
import { auditWorkspaceCapabilityPolicy } from './runtime/host-providers.ts';
import {
  ContractCallOptions,
  ContractCallResult,
  ContractEventRecord,
  ContractExecutionSession,
  ContractRevertError,
  evaluateMIRModule,
} from './runtime/semantic-evaluator.ts';
import type { SemanticEvalResult } from './runtime/semantic-evaluator.ts';
import type { CapabilityAuditReport } from './semantics/capability-analyzer.ts';
import type { WorkspaceFiles } from './semantics/module-resolver.ts';
import type { SemanticDiagnostic } from './semantics/types.ts';
import {
  compileCanonicalContractToSolana,
  compileSolanaProgramSource,
} from './solana/solana-compiler.ts';
import { buildEvmSolidityTarget } from './targets/evm-solidity-target.ts';
import { buildMoveTarget } from './targets/move-target.ts';
import { buildNativeTargetSourceOnly } from './targets/native-target.ts';
import {
  CompileStatus,
  ExecutionStatus,
  getTargetCapabilityEntry,
  TargetCapabilityEntry,
  TargetSupportLevel,
  ValidationStatus,
} from './targets/target-contract.ts';
import {
  CompilerTargetArtifact,
  CompilerTargetSpec,
  resolveCompilerTarget,
} from './targets/target-registry.ts';
import { buildTonTactTarget } from './targets/ton-tact-target.ts';
import { compileMIRToWasm } from './targets/wasm-target.ts';
import { compileMIRToWebJS } from './targets/web-js-target.ts';
import {
  executeMbcInRustVm,
  MvmExecutionOptions,
  MvmExecutionResponse,
} from './vm/mvm-runner.ts';

export interface ManifestPipelineOptions {
  profile?: SyntaxProfile | 'auto';
  target?: string;
  entryFile?: string;
  files?: WorkspaceFiles;
  optimize?: boolean;
}

export interface ManifestCheckSummary {
  ok: boolean;
  compilerEngine?: string;
  compilerVersion?: string;
  resolvedProfile: SyntaxProfile;
  isDomainExtension: boolean;
  domainKind?: 'solana-contract';
  astSummary?: RustAstSummary;
  capabilityAudit?: CapabilityAuditReport;
  mir?: MIRModule;
  irText?: string;
  optimizationStats?: OptimizationPassStats;
  diagnostics: SemanticDiagnostic[];
}

export interface ManifestV1BuildResult {
  success: boolean;
  compilerEngine?: string;
  target: CompilerTargetSpec;
  supportLevel?: TargetSupportLevel;
  compileStatus?: CompileStatus;
  validationStatus?: ValidationStatus;
  executionStatus?: ExecutionStatus;
  capabilityEntry?: TargetCapabilityEntry;
  resolvedProfile: SyntaxProfile;
  diagnostics: SemanticDiagnostic[];
  capabilityAudit?: CapabilityAuditReport;
  mir?: MIRModule;
  irText?: string;
  mbcBytes?: Uint8Array;
  disassembly?: string;
  wasmBytes?: Uint8Array;
  watText?: string;
  jsCode?: string;
  sourceMapJson?: string;
  htmlPreview?: string;
  rustCode?: string;
  solidityCode?: string;
  moveCode?: string;
  moveToml?: string;
  tactCode?: string;
  tactConfigJson?: string;
  idlJson?: string;
  artifacts: CompilerTargetArtifact[];
  limitations: string[];
}

function mergeWorkspaceCapabilityAudit(
  source: string,
  options: ManifestPipelineOptions,
  diagnostics: SemanticDiagnostic[],
  capabilityAudit?: CapabilityAuditReport
): { diagnostics: SemanticDiagnostic[]; capabilityAudit?: CapabilityAuditReport } {
  const audit = auditWorkspaceCapabilityPolicy(source, options.entryFile, options.files);
  const existingKeys = new Set(
    diagnostics.map((d) => `${d.code}:${d.line}:${d.message}`)
  );
  const mergedDiags = [...diagnostics];
  for (const d of audit.diagnostics) {
    const key = `${d.code}:${d.line}:${d.message}`;
    if (!existingKeys.has(key)) {
      mergedDiags.push(d);
    }
  }
  const nextAudit = capabilityAudit
    ? {
        ...capabilityAudit,
        declaredProvides:
          capabilityAudit.declaredProvides && capabilityAudit.declaredProvides.length > 0
            ? capabilityAudit.declaredProvides
            : audit.aggregatedProvides,
        declaredDenies: Array.from(
          new Set([...(capabilityAudit.declaredDenies || []), ...audit.aggregatedDenies])
        ),
        valid:
          capabilityAudit.valid &&
          !mergedDiags.some((d) => d.severity === 'error'),
        diagnostics: mergedDiags,
      }
    : undefined;

  return { diagnostics: mergedDiags, capabilityAudit: nextAudit };
}

/**
 * Authoritative Stage 6 frontend & IR check: routes lexing, parsing, multi-file module linking,
 * static type checking, capability/effect analysis, Typed MIR lowering, and optimization
 * directly through the compiled Rust compiler engine (`manifest-compiler` via `mvm-wasm`).
 */
export async function checkManifestSource(
  source: string,
  options: ManifestPipelineOptions = {}
): Promise<ManifestCheckSummary> {
  const res = await checkManifestInRust(source, {
    profile: options.profile,
    entryFile: options.entryFile,
    files: options.files,
    optimize: options.optimize,
  });
  const merged = res.isDomainExtension
    ? { diagnostics: res.diagnostics, capabilityAudit: res.capabilityAudit }
    : mergeWorkspaceCapabilityAudit(source, options, res.diagnostics, res.capabilityAudit);
  const ok = res.ok && !merged.diagnostics.some((d) => d.severity === 'error');
  return {
    ok,
    compilerEngine: res.engine,
    compilerVersion: res.engineVersion,
    resolvedProfile: res.resolvedProfile,
    isDomainExtension: res.isDomainExtension,
    domainKind: res.domainKind,
    astSummary: res.astSummary,
    capabilityAudit: merged.capabilityAudit,
    mir: res.mir,
    irText: res.irText,
    optimizationStats: res.optimizationStats,
    diagnostics: merged.diagnostics,
  };
}

/**
 * Compiles a Manifest program (Beginner or Professional profile) to the selected
 * compilation target (`mvm`, `web-js`, `wasm`, `native`, `solana-sbf`, or planned targets)
 * using the authoritative Rust compiler engine.
 */
export async function compileManifestV1(
  source: string,
  options: ManifestPipelineOptions = {}
): Promise<ManifestV1BuildResult> {
  const target = resolveCompilerTarget(options.target);

  if (target.id === 'mvm') {
    const rustBuild = await compileManifestInRust(source, {
      profile: options.profile,
      entryFile: options.entryFile,
      files: options.files,
      optimize: options.optimize,
    });

    if (rustBuild.isDomainExtension) {
      return {
        success: false,
        compilerEngine: rustBuild.engine,
        target,
        resolvedProfile: rustBuild.resolvedProfile,
        diagnostics: rustBuild.diagnostics,
        artifacts: [],
        limitations: target.limitations,
      };
    }

    const merged = mergeWorkspaceCapabilityAudit(
      source,
      options,
      rustBuild.diagnostics,
      rustBuild.capabilityAudit
    );
    const hasErr = merged.diagnostics.some((d) => d.severity === 'error');

    if (!rustBuild.ok || !rustBuild.mbcBytes || hasErr) {
      return {
        success: false,
        compilerEngine: rustBuild.engine,
        target,
        resolvedProfile: rustBuild.resolvedProfile,
        diagnostics: merged.diagnostics,
        capabilityAudit: merged.capabilityAudit,
        mir: rustBuild.mir,
        irText: rustBuild.irText,
        artifacts: [],
        limitations: target.limitations,
      };
    }

    const modBase = (rustBuild.moduleName || 'main').replace(/[^a-zA-Z0-9_-]/g, '_');
    const disassembly = rustBuild.disassembly || '';
    const artifacts: CompilerTargetArtifact[] = [
      {
        filename: `build/${modBase}.mbc`,
        mimeType: 'application/x-manifest-bytecode',
        isBinary: true,
        bytes: rustBuild.mbcBytes,
      },
      {
        filename: `build/${modBase}.disasm.txt`,
        mimeType: 'text/plain',
        isBinary: false,
        text: disassembly,
      },
      {
        filename: `build/${modBase}.mir.txt`,
        mimeType: 'text/plain',
        isBinary: false,
        text: rustBuild.irText || '',
      },
    ];

    return {
      success: true,
      compilerEngine: rustBuild.engine,
      target,
      supportLevel: target.supportLevel,
      compileStatus: 'COMPILE_SUCCEEDED',
      validationStatus: 'VALIDATION_SUCCEEDED',
      executionStatus: 'EXECUTION_SUCCEEDED',
      capabilityEntry: getTargetCapabilityEntry('mvm'),
      resolvedProfile: rustBuild.resolvedProfile,
      diagnostics: merged.diagnostics,
      capabilityAudit: merged.capabilityAudit,
      mir: rustBuild.mir,
      irText: rustBuild.irText,
      mbcBytes: rustBuild.mbcBytes,
      disassembly,
      artifacts,
      limitations: target.limitations,
    };
  }

  const check = await checkManifestSource(source, options);

  if (target.status === 'planned') {
    return {
      success: false,
      compilerEngine: check.compilerEngine,
      target,
      resolvedProfile: check.resolvedProfile,
      diagnostics: [
        ...check.diagnostics,
        {
          code: 'E_TARGET_PLANNED',
          severity: 'error',
          message: `Compilation target '${target.name}' has status 'Planned' and is not yet implemented.`,
          line: 1,
          column: 1,
          hint: 'Select Manifest VM (.mbc), JavaScript / Web, WebAssembly (.wasm), Native, or Solana (SBF).',
        },
      ],
      artifacts: [],
      limitations: target.limitations,
    };
  }

  if (check.isDomainExtension) {
    if (target.id === 'solana-sbf') {
      return compileSolanaExtension(source, target, check);
    }
    return {
      success: false,
      compilerEngine: check.compilerEngine,
      target,
      resolvedProfile: check.resolvedProfile,
      diagnostics: check.diagnostics.some((d) => d.severity === 'error')
        ? check.diagnostics
        : [
            ...check.diagnostics,
            {
              code: 'E_SOLANA_TARGET_ONLY',
              severity: 'error',
              message: `Solana smart contract source ('PROGRAM ... END') must target 'solana-sbf', not '${target.id}'.`,
              line: 1,
              column: 1,
            },
          ],
      artifacts: [],
      limitations: target.limitations,
    };
  }

  if (!check.ok || !check.mir) {
    return {
      success: false,
      compilerEngine: check.compilerEngine,
      target,
      resolvedProfile: check.resolvedProfile,
      diagnostics: check.diagnostics,
      capabilityAudit: check.capabilityAudit,
      artifacts: [],
      limitations: target.limitations,
    };
  }

  const mir = check.mir;
  const modBase = (mir.moduleName || 'main').replace(/[^a-zA-Z0-9_-]/g, '_');

  const capEntry = getTargetCapabilityEntry(target.id);

  switch (target.id) {
    case 'web-js': {
      const web = compileMIRToWebJS(mir);
      const allDiags = [...check.diagnostics, ...web.diagnostics];
      const hasErr = !web.success || web.diagnostics.some((d) => d.severity === 'error');
      if (hasErr) {
        return {
          success: false,
          compilerEngine: check.compilerEngine,
          target,
          supportLevel: target.supportLevel,
          compileStatus: 'COMPILE_FAILED',
          validationStatus: 'VALIDATION_FAILED',
          executionStatus: 'EXECUTION_FAILED',
          capabilityEntry: capEntry,
          resolvedProfile: check.resolvedProfile,
          diagnostics: allDiags,
          capabilityAudit: check.capabilityAudit,
          mir,
          irText: check.irText,
          artifacts: [],
          limitations: target.limitations,
        };
      }
      const artifacts: CompilerTargetArtifact[] = [
        {
          filename: 'dist/app.js',
          mimeType: 'text/javascript',
          isBinary: false,
          text: web.jsCode,
        },
        {
          filename: 'dist/index.html',
          mimeType: 'text/html',
          isBinary: false,
          text: web.htmlPreview,
        },
      ];
      if (web.sourceMapJson) {
        artifacts.push({
          filename: 'dist/app.js.map',
          mimeType: 'application/json',
          isBinary: false,
          text: web.sourceMapJson,
        });
      }
      return {
        success: true,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: 'COMPILE_SUCCEEDED',
        validationStatus: 'VALIDATION_SUCCEEDED',
        executionStatus: 'EXECUTION_SUCCEEDED',
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: allDiags,
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        jsCode: web.jsCode,
        sourceMapJson: web.sourceMapJson,
        htmlPreview: web.htmlPreview,
        artifacts,
        limitations: target.limitations,
      };
    }

    case 'wasm': {
      const wasmRes = compileMIRToWasm(mir);
      const allDiags = [...check.diagnostics, ...wasmRes.diagnostics];
      if (!wasmRes.success || !wasmRes.wasmBytes) {
        return {
          success: false,
          compilerEngine: check.compilerEngine,
          target,
          supportLevel: target.supportLevel,
          compileStatus: 'COMPILE_FAILED',
          validationStatus: 'VALIDATION_FAILED',
          executionStatus: 'EXECUTION_FAILED',
          capabilityEntry: capEntry,
          resolvedProfile: check.resolvedProfile,
          diagnostics: allDiags,
          capabilityAudit: check.capabilityAudit,
          mir,
          irText: check.irText,
          artifacts: [],
          limitations: target.limitations,
        };
      }
      return {
        success: true,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: 'COMPILE_SUCCEEDED',
        validationStatus: 'VALIDATION_SUCCEEDED',
        executionStatus: 'EXECUTION_SUCCEEDED',
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: allDiags,
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        wasmBytes: wasmRes.wasmBytes,
        watText: wasmRes.watText,
        artifacts: [
          {
            filename: `build/${modBase}.wasm`,
            mimeType: 'application/wasm',
            isBinary: true,
            bytes: wasmRes.wasmBytes,
          },
          {
            filename: `build/${modBase}.wat`,
            mimeType: 'text/plain',
            isBinary: false,
            text: wasmRes.watText || '',
          },
        ],
        limitations: target.limitations,
      };
    }

    case 'native': {
      const nat = buildNativeTargetSourceOnly(mir);
      return {
        success: nat.success,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: nat.compileStatus,
        validationStatus: nat.validationStatus,
        executionStatus: nat.executionStatus,
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: [...check.diagnostics, ...nat.diagnostics],
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        rustCode: nat.rustSource,
        artifacts: nat.success
          ? [
              {
                filename: `build/${modBase}.rs`,
                mimeType: 'text/x-rust',
                isBinary: false,
                text: nat.rustSource,
              },
            ]
          : [],
        limitations: target.limitations,
      };
    }

    case 'evm-solidity': {
      const evm = buildEvmSolidityTarget(mir);
      return {
        success: evm.success,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: evm.compileStatus,
        validationStatus: evm.validationStatus,
        executionStatus: evm.executionStatus,
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: [...check.diagnostics, ...evm.diagnostics],
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        solidityCode: evm.solidityCode,
        artifacts: evm.artifacts,
        limitations: target.limitations,
      };
    }

    case 'move': {
      const mv = buildMoveTarget(mir);
      return {
        success: mv.success,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: mv.compileStatus,
        validationStatus: mv.validationStatus,
        executionStatus: mv.executionStatus,
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: [...check.diagnostics, ...mv.diagnostics],
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        moveCode: mv.moveCode,
        moveToml: mv.moveToml,
        artifacts: mv.artifacts,
        limitations: target.limitations,
      };
    }

    case 'ton-tact': {
      const ton = buildTonTactTarget(mir);
      return {
        success: ton.success,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: ton.compileStatus,
        validationStatus: ton.validationStatus,
        executionStatus: ton.executionStatus,
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: [...check.diagnostics, ...ton.diagnostics],
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        tactCode: ton.tactCode,
        tactConfigJson: ton.tactConfigJson,
        artifacts: ton.artifacts,
        limitations: target.limitations,
      };
    }

    case 'solana-sbf': {
      if (mir.contracts && mir.contracts.length > 0) {
        const solRes = compileCanonicalContractToSolana(mir);
        const allDiags = [...check.diagnostics, ...solRes.diagnostics];
        return {
          success: solRes.success,
          compilerEngine: check.compilerEngine,
          target,
          supportLevel: target.supportLevel,
          compileStatus: solRes.success ? 'PARTIALLY_SUPPORTED' : 'COMPILE_FAILED',
          validationStatus: solRes.success ? 'VALIDATION_SUCCEEDED' : 'VALIDATION_FAILED',
          executionStatus: 'EXECUTION_NOT_AVAILABLE',
          capabilityEntry: capEntry,
          resolvedProfile: check.resolvedProfile,
          diagnostics: allDiags,
          capabilityAudit: check.capabilityAudit,
          mir,
          irText: check.irText,
          rustCode: solRes.rustCode,
          idlJson: solRes.idlJson,
          artifacts: solRes.artifacts,
          limitations: target.limitations,
        };
      }
      return {
        success: false,
        compilerEngine: check.compilerEngine,
        target,
        supportLevel: target.supportLevel,
        compileStatus: 'COMPILE_FAILED',
        validationStatus: 'VALIDATION_FAILED',
        executionStatus: 'EXECUTION_NOT_AVAILABLE',
        capabilityEntry: capEntry,
        resolvedProfile: check.resolvedProfile,
        diagnostics: [
          ...check.diagnostics,
          {
            code: 'E_SOLANA_CONTRACT_REQUIRED',
            severity: 'error',
            message:
              'Solana (SBF) target requires a canonical contract declaration (e.g. contract Counter { ... }) or legacy PROGRAM block. For general-purpose Manifest programs, select another target.',
            line: 1,
            column: 1,
          },
        ],
        capabilityAudit: check.capabilityAudit,
        mir,
        irText: check.irText,
        artifacts: [],
        limitations: target.limitations,
      };
    }

    default:
      return {
        success: false,
        compilerEngine: check.compilerEngine,
        target,
        resolvedProfile: check.resolvedProfile,
        diagnostics: check.diagnostics,
        artifacts: [],
        limitations: target.limitations,
      };
  }
}

function compileSolanaExtension(
  source: string,
  target: CompilerTargetSpec,
  check: ManifestCheckSummary
): ManifestV1BuildResult {
  const solRes = compileSolanaProgramSource(source);
  return {
    success: solRes.success,
    compilerEngine: check.compilerEngine,
    target,
    supportLevel: target.supportLevel,
    compileStatus: solRes.success ? 'PARTIALLY_SUPPORTED' : 'COMPILE_FAILED',
    validationStatus: solRes.success ? 'VALIDATION_SUCCEEDED' : 'VALIDATION_FAILED',
    executionStatus: 'EXECUTION_NOT_AVAILABLE',
    capabilityEntry: getTargetCapabilityEntry('solana-sbf'),
    resolvedProfile: check.resolvedProfile,
    diagnostics: [
      ...check.diagnostics.filter((d) => d.code !== 'E_SOLANA_TARGET_ONLY'),
      ...solRes.diagnostics,
    ],
    rustCode: solRes.rustCode,
    idlJson: solRes.idlJson,
    artifacts: solRes.artifacts,
    limitations: target.limitations,
  };
}

export interface ManifestV1RunResult {
  ok: boolean;
  target: CompilerTargetSpec;
  resolvedProfile: SyntaxProfile;
  build: ManifestV1BuildResult;
  vmResult?: MvmExecutionResponse;
  referenceResult?: SemanticEvalResult;
  stdout: string[];
  returnValue: string;
  stepsExecuted: number;
  error?: string;
}

/**
 * Compiles and executes a Manifest v1.0 program through the Rust Manifest Virtual Machine (`mvm`).
 */
export async function runManifestOnRustMvm(
  source: string,
  options: ManifestPipelineOptions & MvmExecutionOptions = {}
): Promise<ManifestV1RunResult> {
  const build = await compileManifestV1(source, { ...options, target: 'mvm' });
  if (!build.success || !build.mbcBytes) {
    const firstErr = build.diagnostics.find((d) => d.severity === 'error');
    return {
      ok: false,
      target: build.target,
      resolvedProfile: build.resolvedProfile,
      build,
      stdout: [],
      returnValue: 'void',
      stepsExecuted: 0,
      error: firstErr ? `${firstErr.code}: ${firstErr.message}` : 'Compilation failed',
    };
  }

  const grantedCapabilities = options.grantedCapabilities ?? ['console'];
  const vmResult = await executeMbcInRustVm(build.mbcBytes, {
    ...options,
    grantedCapabilities,
  });

  return {
    ok: vmResult.ok,
    target: build.target,
    resolvedProfile: build.resolvedProfile,
    build,
    vmResult,
    stdout: vmResult.stdout,
    returnValue: vmResult.returnValue,
    stepsExecuted: vmResult.steps,
    error: vmResult.error,
  };
}

export {
  formatManifestSource,
  evaluateMIRModule,
  ContractExecutionSession,
  ContractRevertError,
};
export type { ContractCallOptions, ContractCallResult, ContractEventRecord };
