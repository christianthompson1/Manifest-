import { SemanticDiagnostic } from '../semantics/types.ts';
import {
  SolanaAccountIR,
  SolanaInstructionContextField,
  SolanaInstructionIR,
  SolanaProgramIR,
} from './solana-ir.ts';

export interface ResolvedFieldTarget {
  accountName: string;
  accountSnake: string;
  fieldName: string;
  fieldSnake: string;
  accountContext: SolanaInstructionContextField;
}

function toSnakeCase(str: string): string {
  return str
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');
}

const SOLANA_RESERVED_IDENTIFIERS = new Set<string>([
  'true',
  'false',
  'and',
  'or',
  'not',
  'signer',
]);

export function resolveInstructionAccountSchema(
  program: SolanaProgramIR,
  accCtx: SolanaInstructionContextField
): SolanaAccountIR | undefined {
  if (!accCtx.accountType) return undefined;
  return program.accounts.find((a) => a.name === accCtx.accountType);
}

/**
 * Resolves either a qualified (`state.count`) or unambiguous unqualified (`balance`)
 * state field target inside an instruction.
 */
export function resolveFieldTarget(
  program: SolanaProgramIR,
  inst: SolanaInstructionIR,
  rawTarget: string
): { resolved?: ResolvedFieldTarget; error?: string } {
  const target = rawTarget.trim();
  const dotIdx = target.indexOf('.');
  if (dotIdx !== -1) {
    const accPart = target.slice(0, dotIdx).trim();
    const fieldPart = target.slice(dotIdx + 1).trim();
    if (!accPart || !fieldPart || fieldPart.includes('.')) {
      return { error: `Invalid target expression '${rawTarget}' in instruction '${inst.name}'.` };
    }
    const accCtx = inst.accounts.find(
      (a) => a.name === accPart || toSnakeCase(a.name) === toSnakeCase(accPart)
    );
    if (!accCtx) {
      return {
        error: `Unknown account '${accPart}' referenced in target '${rawTarget}' of instruction '${inst.name}'.`,
      };
    }
    const schema = resolveInstructionAccountSchema(program, accCtx);
    if (!schema) {
      return {
        error: `Account '${accCtx.name}' has no structured account schema; cannot access field '${fieldPart}' in instruction '${inst.name}'.`,
      };
    }
    const field = schema.fields.find(
      (f) => f.name === fieldPart || toSnakeCase(f.name) === toSnakeCase(fieldPart)
    );
    if (!field) {
      return {
        error: `Account '${schema.name}' has no field '${fieldPart}' (referenced as '${rawTarget}' in instruction '${inst.name}').`,
      };
    }
    return {
      resolved: {
        accountName: accCtx.name,
        accountSnake: toSnakeCase(accCtx.name),
        fieldName: field.name,
        fieldSnake: toSnakeCase(field.name),
        accountContext: accCtx,
      },
    };
  }

  // Unqualified field lookup across context accounts with schemas
  const matches: ResolvedFieldTarget[] = [];
  for (const accCtx of inst.accounts) {
    const schema = resolveInstructionAccountSchema(program, accCtx);
    if (!schema) continue;
    const field = schema.fields.find(
      (f) => f.name === target || toSnakeCase(f.name) === toSnakeCase(target)
    );
    if (field) {
      matches.push({
        accountName: accCtx.name,
        accountSnake: toSnakeCase(accCtx.name),
        fieldName: field.name,
        fieldSnake: toSnakeCase(field.name),
        accountContext: accCtx,
      });
    }
  }

  if (matches.length === 1) {
    return { resolved: matches[0] };
  }
  if (matches.length > 1) {
    return {
      error: `Ambiguous field '${rawTarget}' in instruction '${inst.name}' matches multiple accounts (${matches.map((m) => `${m.accountName}.${m.fieldName}`).join(', ')}). Qualify as '<account>.${rawTarget}'.`,
    };
  }
  return {
    error: `Unknown mutation target '${rawTarget}' in instruction '${inst.name}'. Target must reference a valid account state field.`,
  };
}

function extractIdentifiersOutsideStrings(expr: string): string[] {
  const withoutStrings = expr
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ');
  const tokens: string[] = [];
  const regex = /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\b/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(withoutStrings)) !== null) {
    const tok = m[1];
    if (/^\d+$/.test(tok)) continue;
    tokens.push(tok);
  }
  return tokens;
}

function validateIdentifierInInstruction(
  program: SolanaProgramIR,
  inst: SolanaInstructionIR,
  ident: string
): string | null {
  if (SOLANA_RESERVED_IDENTIFIERS.has(ident.toLowerCase())) {
    if (ident.toLowerCase() === 'signer') {
      const hasSigner = inst.accounts.some((a) => a.isSigner);
      if (!hasSigner) {
        return `Condition references 'signer', but instruction '${inst.name}' declares no SIGNER account.`;
      }
    }
    return null;
  }

  // Exact context account name or arg name
  if (inst.args?.some((a) => a.name === ident || toSnakeCase(a.name) === toSnakeCase(ident))) {
    return null;
  }
  if (inst.accounts.some((a) => a.name === ident || toSnakeCase(a.name) === toSnakeCase(ident))) {
    return null;
  }

  // Qualified account.field or unqualified unique account field
  const fieldCheck = resolveFieldTarget(program, inst, ident);
  if (fieldCheck.resolved) {
    return null;
  }

  return `Unbound symbol '${ident}' in instruction '${inst.name}'. Declare an account field, instruction arg, or context account before referencing it.`;
}

export function resolveEventFieldValueExpr(
  program: SolanaProgramIR,
  inst: SolanaInstructionIR,
  fieldName: string
): { expr?: string; error?: string } {
  const fieldSnake = toSnakeCase(fieldName);

  // 1. Instruction arg
  const matchingArg = inst.args?.find((arg) => toSnakeCase(arg.name) === fieldSnake);
  if (matchingArg) {
    return { expr: toSnakeCase(matchingArg.name) };
  }

  // 2. Context account (pubkey)
  const matchingAcc = inst.accounts.find((a) => toSnakeCase(a.name) === fieldSnake);
  if (matchingAcc) {
    return { expr: `ctx.accounts.${fieldSnake}.key()` };
  }

  // 3. Unique account state field on a context account
  const fieldMatches: ResolvedFieldTarget[] = [];
  for (const accCtx of inst.accounts) {
    const schema = resolveInstructionAccountSchema(program, accCtx);
    if (!schema) continue;
    const f = schema.fields.find((fld) => toSnakeCase(fld.name) === fieldSnake);
    if (f) {
      fieldMatches.push({
        accountName: accCtx.name,
        accountSnake: toSnakeCase(accCtx.name),
        fieldName: f.name,
        fieldSnake: toSnakeCase(f.name),
        accountContext: accCtx,
      });
    }
  }

  if (fieldMatches.length === 1) {
    const m = fieldMatches[0];
    return { expr: `${m.accountSnake}.${m.fieldSnake}.clone()` };
  }
  if (fieldMatches.length > 1) {
    return {
      error: `Event field '${fieldName}' in instruction '${inst.name}' is ambiguous across multiple state accounts (${fieldMatches.map((m) => `${m.accountName}.${m.fieldName}`).join(', ')}).`,
    };
  }

  return {
    error: `Event field '${fieldName}' in instruction '${inst.name}' has no matching instruction argument, context account, or state field (Manifest does not invent default values for events).`,
  };
}

/**
 * Validates a SolanaProgramIR statically before Anchor Rust / IDL generation.
 * Rejects unknown account types, missing init payers, immutable mutations,
 * unbound REQUIRE/SET/EVENT symbols, and unsupported custom CPIs.
 */
export function validateSolanaProgramIR(program: SolanaProgramIR): SemanticDiagnostic[] {
  const diagnostics: SemanticDiagnostic[] = [];

  if (!program.programName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(program.programName)) {
    diagnostics.push({
      code: 'E_SOLANA_PROGRAM_NAME',
      severity: 'error',
      message: `Invalid Solana program name '${program.programName}'.`,
      line: 1,
      column: 1,
    });
  }

  // Check duplicate account schema names
  const accountNames = new Set<string>();
  for (const acc of program.accounts) {
    if (accountNames.has(acc.name)) {
      diagnostics.push({
        code: 'E_SOLANA_DUPLICATE_ACCOUNT',
        severity: 'error',
        message: `Duplicate Solana ACCOUNT schema '${acc.name}'.`,
        line: 1,
        column: 1,
      });
    }
    accountNames.add(acc.name);
  }

  // Validate instructions
  for (const inst of program.instructions) {
    for (const acc of inst.accounts) {
      if (acc.accountType && !accountNames.has(acc.accountType)) {
        diagnostics.push({
          code: 'E_SOLANA_UNKNOWN_ACCOUNT_TYPE',
          severity: 'error',
          message: `Instruction '${inst.name}' references undeclared account type '${acc.accountType}' on '${acc.name}'.`,
          line: 1,
          column: 1,
        });
      }
      if (acc.constraints?.init) {
        const payerName = acc.constraints.payer;
        if (!payerName) {
          diagnostics.push({
            code: 'E_SOLANA_INIT_MISSING_PAYER',
            severity: 'error',
            message: `Initialized account '${acc.name}' in instruction '${inst.name}' must specify a payer account.`,
            line: 1,
            column: 1,
          });
        } else {
          const payerAcc = inst.accounts.find(
            (a) => a.name === payerName || toSnakeCase(a.name) === toSnakeCase(payerName)
          );
          if (!payerAcc) {
            diagnostics.push({
              code: 'E_SOLANA_INIT_UNKNOWN_PAYER',
              severity: 'error',
              message: `Initialized account '${acc.name}' in instruction '${inst.name}' references undeclared payer '${payerName}'.`,
              line: 1,
              column: 1,
            });
          } else if (!payerAcc.isMut) {
            diagnostics.push({
              code: 'E_SOLANA_INIT_PAYER_IMMUTABLE',
              severity: 'error',
              message: `Payer account '${payerAcc.name}' for INIT account '${acc.name}' in instruction '${inst.name}' must be mutable.`,
              line: 1,
              column: 1,
            });
          }
        }
      }
    }

    // Validate requires expressions
    for (const req of inst.requires) {
      const idents = extractIdentifiersOutsideStrings(req);
      for (const ident of idents) {
        const err = validateIdentifierInInstruction(program, inst, ident);
        if (err) {
          diagnostics.push({
            code: 'E_SOLANA_CONDITION_UNKNOWN_SYMBOL',
            severity: 'error',
            message: err,
            line: 1,
            column: 1,
          });
        }
      }
    }

    // Validate mutations
    for (const mutItem of inst.mutations) {
      const targetRes = resolveFieldTarget(program, inst, mutItem.target);
      if (targetRes.error || !targetRes.resolved) {
        diagnostics.push({
          code: 'E_SOLANA_MUTATION_TARGET',
          severity: 'error',
          message: targetRes.error || `Invalid mutation target '${mutItem.target}'.`,
          line: 1,
          column: 1,
        });
      } else if (!targetRes.resolved.accountContext.isMut) {
        diagnostics.push({
          code: 'E_SOLANA_MUTATE_IMMUTABLE_ACCOUNT',
          severity: 'error',
          message: `Cannot mutate '${mutItem.target}' in instruction '${inst.name}' because account '${targetRes.resolved.accountName}' is readonly (missing MUT/INIT).`,
          line: 1,
          column: 1,
        });
      }

      const rhsIdents = extractIdentifiersOutsideStrings(mutItem.expression);
      for (const ident of rhsIdents) {
        const err = validateIdentifierInInstruction(program, inst, ident);
        if (err) {
          diagnostics.push({
            code: 'E_SOLANA_MUTATION_UNKNOWN_SYMBOL',
            severity: 'error',
            message: err,
            line: 1,
            column: 1,
          });
        }
      }
    }

    // Validate CPIs: only structured SPL Token transfer is currently supported
    for (const cpi of inst.cpis) {
      const targetProg = cpi.targetProgram.toLowerCase();
      const ixName = cpi.instructionName.toLowerCase();
      if (targetProg === 'token' && ixName === 'transfer') {
        const requiredNames = ['source', 'destination', 'authority'];
        for (const reqAcc of requiredNames) {
          if (!inst.accounts.some((a) => toSnakeCase(a.name) === reqAcc)) {
            diagnostics.push({
              code: 'E_SOLANA_CPI_MISSING_ACCOUNT',
              severity: 'error',
              message: `CPI token::transfer in instruction '${inst.name}' requires context account '${reqAcc}'.`,
              line: 1,
              column: 1,
            });
          }
        }
      } else {
        diagnostics.push({
          code: 'E_SOLANA_UNSUPPORTED_CPI',
          severity: 'error',
          message: `Unsupported CPI '${cpi.targetProgram}::${cpi.instructionName}' in instruction '${inst.name}'. Only structured 'token::transfer' is supported in this release.`,
          line: 1,
          column: 1,
        });
      }
    }

    // Validate emitted events have real bindings for every field (no Default::default() placeholders)
    for (const ev of inst.events || []) {
      for (const ef of ev.fields) {
        const bound = resolveEventFieldValueExpr(program, inst, ef.name);
        if (bound.error) {
          diagnostics.push({
            code: 'E_SOLANA_EVENT_FIELD_UNBOUND',
            severity: 'error',
            message: bound.error,
            line: 1,
            column: 1,
          });
        }
      }
    }
  }

  return diagnostics;
}
