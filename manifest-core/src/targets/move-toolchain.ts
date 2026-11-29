/**
 * Node-only Move Toolchain Detector & Runner.
 * Probes `aptos`, `move`, and `sui` CLIs and honestly reports availability.
 * Must NEVER be imported by browser Studio bundles.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIRModule } from '../ir/typed-ir.ts';
import { SemanticDiagnostic } from '../semantics/types.ts';
import { buildMoveTarget, MoveBuildResult } from './move-target.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

export interface MoveToolchainProbe {
  aptosAvailable: boolean;
  aptosVersion?: string;
  moveAvailable: boolean;
  moveVersion?: string;
  suiAvailable: boolean;
  suiVersion?: string;
  availableCli: 'aptos' | 'move' | 'sui' | null;
}

export interface MoveNodeCompileResult {
  success: boolean;
  moveBuild: MoveBuildResult;
  probe: MoveToolchainProbe;
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
  diagnostics: SemanticDiagnostic[];
  compilerOutput?: string;
  reason: string;
}

function probeBinary(cmd: string, args: string[]): { found: boolean; version?: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { found: true, version: out.split('\n')[0] };
  } catch {
    return { found: false };
  }
}

export function detectMoveToolchain(): MoveToolchainProbe {
  const aptos = probeBinary('aptos', ['--version']);
  const move = probeBinary('move', ['--version']);
  const sui = probeBinary('sui', ['--version']);
  const availableCli = aptos.found ? 'aptos' : move.found ? 'move' : sui.found ? 'sui' : null;
  return {
    aptosAvailable: aptos.found,
    aptosVersion: aptos.version,
    moveAvailable: move.found,
    moveVersion: move.version,
    suiAvailable: sui.found,
    suiVersion: sui.version,
    availableCli,
  };
}

export function compileMoveNode(mir: MIRModule): MoveNodeCompileResult {
  const moveBuild = buildMoveTarget(mir);
  const probe = detectMoveToolchain();

  if (!moveBuild.success) {
    return {
      success: false,
      moveBuild,
      probe,
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_FAILED',
      diagnostics: moveBuild.diagnostics,
      reason: moveBuild.diagnostics.map((d) => d.message).join('; '),
    };
  }

  if (!probe.availableCli) {
    return {
      success: true,
      moveBuild,
      probe,
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: moveBuild.diagnostics,
      reason:
        'Move source and Move.toml were emitted, but external Move bytecode compilation and Move VM execution failed validation because neither `aptos`, `move`, nor `sui` CLI is installed on the host.',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-move-'));
  try {
    const sourcesDir = path.join(tmpDir, 'sources');
    fs.mkdirSync(sourcesDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'Move.toml'), moveBuild.moveToml, 'utf8');
    fs.writeFileSync(path.join(sourcesDir, `${moveBuild.moduleIdent}.move`), moveBuild.moveCode, 'utf8');

    const args =
      probe.availableCli === 'aptos'
        ? ['move', 'compile', '--package-dir', tmpDir]
        : probe.availableCli === 'sui'
          ? ['move', 'build', '--path', tmpDir]
          : ['build', '--path', tmpDir];

    const out = execFileSync(probe.availableCli, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });

    return {
      success: true,
      moveBuild,
      probe,
      compileStatus: 'COMPILE_SUCCEEDED',
      validationStatus: 'VALIDATION_SUCCEEDED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: moveBuild.diagnostics,
      compilerOutput: out,
      reason: `Compiled Move package via '${probe.availableCli}'.`,
    };
  } catch (err: any) {
    return {
      success: false,
      moveBuild,
      probe,
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_FAILED',
      diagnostics: [
        ...moveBuild.diagnostics,
        {
          code: 'E_MOVE_TOOLCHAIN_COMPILE',
          severity: 'error',
          message: `${probe.availableCli} compilation failed: ${err?.stderr || err?.message || String(err)}`,
          line: 1,
          column: 1,
        },
      ],
      compilerOutput: err?.stdout || err?.stderr,
      reason: `${probe.availableCli} compilation failed.`,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
