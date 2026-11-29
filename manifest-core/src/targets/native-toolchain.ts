import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MIRModule } from '../ir/typed-ir.ts';
import { emitStandaloneRustSourceWithDiagnostics, NativeTargetResult } from './native-target.ts';

export function detectHostRustc(): { available: boolean; bin?: string; version?: string } {
  for (const bin of ['/usr/local/bin/rustc', 'rustc']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf-8' }).trim();
      if (out.startsWith('rustc')) {
        return { available: true, bin, version: out };
      }
    } catch {
      // keep probing
    }
  }
  return { available: false };
}

export interface NativeExecutionResult extends NativeTargetResult {
  executed: boolean;
  stdout: string;
  exitCode: number | null;
  error?: string;
}

/**
 * Compiles `MIRModule` to standalone Rust and invokes host `rustc -O` when installed.
 * Honestly returns `VALIDATION_FAILED` and `EXECUTION_NOT_AVAILABLE` when host `rustc` is absent.
 */
export function compileAndRunNativeNode(
  mir: MIRModule,
  options: { outBinaryPath?: string; execute?: boolean } = {}
): NativeExecutionResult {
  const lowered = emitStandaloneRustSourceWithDiagnostics(mir);
  if (lowered.diagnostics.some((d) => d.severity === 'error')) {
    return {
      success: false,
      rustSource: '',
      binaryCompiled: false,
      toolchainStatus: 'requires-host-rustc',
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: lowered.diagnostics,
      executed: false,
      stdout: '',
      exitCode: null,
      error: lowered.diagnostics.find((d) => d.severity === 'error')?.message,
    };
  }

  const rustc = detectHostRustc();
  if (!rustc.available || !rustc.bin) {
    return {
      success: true,
      rustSource: lowered.rustSource,
      binaryCompiled: false,
      toolchainStatus: 'requires-host-rustc',
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: [
        ...lowered.diagnostics,
        {
          code: 'W_NATIVE_RUSTC_UNAVAILABLE',
          severity: 'warning',
          message: 'Host `rustc` executable was not found on PATH; standalone Rust source emitted without native binary compilation.',
          line: 1,
          column: 1,
        },
      ],
      executed: false,
      stdout: '',
      exitCode: null,
      error: 'Host `rustc` not found on PATH',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-native-'));
  const rsPath = path.join(tmpDir, 'main.rs');
  const binPath = options.outBinaryPath ? path.resolve(options.outBinaryPath) : path.join(tmpDir, 'main_bin');

  try {
    fs.writeFileSync(rsPath, lowered.rustSource, 'utf-8');
    execFileSync(rustc.bin, ['--edition', '2021', '-O', rsPath, '-o', binPath], {
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    const stat = fs.statSync(binPath);

    let stdout = '';
    let executed = false;
    let exitCode: number | null = null;
    let execErr: string | undefined;

    if (options.execute) {
      try {
        stdout = execFileSync(binPath, [], { encoding: 'utf-8', timeout: 5000 });
        executed = true;
        exitCode = 0;
      } catch (runErr: any) {
        executed = true;
        exitCode = typeof runErr?.status === 'number' ? runErr.status : 1;
        stdout = String(runErr?.stdout || '');
        execErr = String(runErr?.stderr || runErr?.message || runErr);
      }
    }

    return {
      success: options.execute ? exitCode === 0 : true,
      rustSource: lowered.rustSource,
      binaryCompiled: true,
      binaryPath: binPath,
      binarySizeBytes: stat.size,
      toolchainStatus: 'compiled-with-rustc',
      toolchainVersion: rustc.version,
      compileStatus: 'COMPILE_SUCCEEDED',
      validationStatus: 'VALIDATION_SUCCEEDED',
      executionStatus: !options.execute
        ? 'EXECUTION_NOT_AVAILABLE'
        : exitCode === 0
          ? 'EXECUTION_SUCCEEDED'
          : 'EXECUTION_FAILED',
      diagnostics: lowered.diagnostics,
      executed,
      stdout,
      exitCode,
      error: execErr,
    };
  } catch (compileErr: any) {
    const errText = String(compileErr?.stderr || compileErr?.message || compileErr);
    return {
      success: false,
      rustSource: lowered.rustSource,
      binaryCompiled: false,
      toolchainStatus: 'compiled-with-rustc',
      toolchainVersion: rustc.version,
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: [
        ...lowered.diagnostics,
        {
          code: 'E_NATIVE_RUSTC_FAILED',
          severity: 'error',
          message: `rustc failed: ${errText}`,
          line: 1,
          column: 1,
        },
      ],
      executed: false,
      stdout: '',
      exitCode: null,
      error: errText,
    };
  } finally {
    if (!options.outBinaryPath) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      fs.rmSync(rsPath, { force: true });
    }
  }
}
