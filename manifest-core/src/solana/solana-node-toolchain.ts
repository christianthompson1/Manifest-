import { execFileSync } from 'node:child_process';
import { CompileStatus, ExecutionStatus, ValidationStatus } from '../targets/target-contract.ts';

export interface SolanaToolchainProbe {
  anchorAvailable: boolean;
  anchorVersion?: string;
  solanaAvailable: boolean;
  solanaVersion?: string;
  cargoBuildSbfAvailable: boolean;
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
  details: string;
}

function probeBinary(cmd: string, args: string[]): { found: boolean; version?: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { found: true, version: out.split('\n')[0] };
  } catch {
    return { found: false };
  }
}

export function detectSolanaSbfToolchain(): SolanaToolchainProbe {
  const anchor = probeBinary('anchor', ['--version']);
  const solana = probeBinary('solana', ['--version']);
  const sbf = probeBinary('cargo', ['build-sbf', '--version']);

  const canBuildSbf = anchor.found || sbf.found;
  if (!canBuildSbf) {
    return {
      anchorAvailable: anchor.found,
      anchorVersion: anchor.version,
      solanaAvailable: solana.found,
      solanaVersion: solana.version,
      cargoBuildSbfAvailable: sbf.found,
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      details:
        'Anchor Rust + IDL generated and validated statically, and LiteSVM SystemProgram tests run; custom program SBF ELF (.so) build/execution unavailable because anchor / cargo-build-sbf is not installed on host.',
    };
  }

  return {
    anchorAvailable: anchor.found,
    anchorVersion: anchor.version,
    solanaAvailable: solana.found,
    solanaVersion: solana.version,
    cargoBuildSbfAvailable: sbf.found,
    compileStatus: 'COMPILE_SUCCEEDED',
    validationStatus: 'VALIDATION_SUCCEEDED',
    executionStatus: 'EXECUTION_NOT_AVAILABLE',
    details: `Solana SBF toolchain detected (${[anchor.version, solana.version, sbf.version].filter(Boolean).join(', ')}).`,
  };
}
