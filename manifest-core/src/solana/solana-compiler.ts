import { BinaryOp } from '../core/ast-v2.ts';
import { ContractMIR, MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { CompilerTargetArtifact } from '../targets/target-registry.ts';
import { AnchorGenerator } from './anchor-generator.ts';
import { SolanaProgramIR } from './solana-ir.ts';
import { parseSolanaProgramSource } from './solana-program-parser.ts';
import { validateSolanaProgramIR } from './solana-validator.ts';

export interface SolanaGeneratedArtifact {
  fileName: string;
  content: string;
  fileType: 'text' | 'json';
}

export interface SolanaCompileResult {
  success: boolean;
  program?: SolanaProgramIR;
  rustCode?: string;
  idlJson?: string;
  idl?: any;
  artifacts: CompilerTargetArtifact[];
  legacyArtifacts: SolanaGeneratedArtifact[];
  diagnostics: SemanticDiagnostic[];
}

const DEFAULT_SOLANA_PROGRAM_ID = 'Manifest11111111111111111111111111111111111';

function solSnake(raw: string): string {
  const s = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return 'item';
  return /^[0-9]/.test(s) ? `m_${s}` : s;
}

function solPascal(raw: string): string {
  const cleaned = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  if (!cleaned) return 'ManifestItem';
  return /^[0-9]/.test(cleaned) ? `M${cleaned}` : cleaned;
}

function buildAnchorWorkspaceArtifacts(
  snakeName: string,
  programId: string,
  rustCode: string,
  idlJson: string
): { artifacts: CompilerTargetArtifact[]; legacyArtifacts: SolanaGeneratedArtifact[] } {
  const programCargo = `[package]
name = "${snakeName}"
version = "0.1.0"
description = "Created with Manifest Solana Compiler v1.0"
edition = "2021"

[lib]
crate-type = ["cdylib", "lib"]
name = "${snakeName}"

[features]
no-entrypoint = []
no-idl = []
no-log-ix-name = []
cpi = ["no-entrypoint"]
default = []

[dependencies]
anchor-lang = "0.30.1"
anchor-spl = "0.30.1"
`;

  const workspaceCargo = `[workspace]
members = [
    "programs/*"
]
resolver = "2"

[profile.release]
overflow-checks = true
lto = "fat"
codegen-units = 1
`;

  const anchorToml = `[features]
seeds = false
skip-lint = false

[programs.localnet]
${snakeName} = "${programId}"

[registry]
url = "https://api.apr.dev"

[provider]
cluster = "Localnet"
wallet = "~/.config/solana/id.json"

[scripts]
test = "bun run manifest:test"
`;

  const legacyArtifacts: SolanaGeneratedArtifact[] = [
    { fileName: 'lib.rs', content: rustCode, fileType: 'text' },
    { fileName: `programs/${snakeName}/src/lib.rs`, content: rustCode, fileType: 'text' },
    { fileName: `programs/${snakeName}/Cargo.toml`, content: programCargo, fileType: 'text' },
    { fileName: 'Cargo.toml', content: workspaceCargo, fileType: 'text' },
    { fileName: `${snakeName}.json`, content: idlJson, fileType: 'json' },
    { fileName: 'Anchor.toml', content: anchorToml, fileType: 'text' },
  ];

  const artifacts: CompilerTargetArtifact[] = [
    { filename: 'build/lib.rs', mimeType: 'text/x-rust', isBinary: false, text: rustCode },
    { filename: 'build/idl.json', mimeType: 'application/json', isBinary: false, text: idlJson },
    {
      filename: `build/programs/${snakeName}/src/lib.rs`,
      mimeType: 'text/x-rust',
      isBinary: false,
      text: rustCode,
    },
    {
      filename: `build/programs/${snakeName}/Cargo.toml`,
      mimeType: 'text/plain',
      isBinary: false,
      text: programCargo,
    },
    { filename: 'build/Cargo.toml', mimeType: 'text/plain', isBinary: false, text: workspaceCargo },
    { filename: 'build/Anchor.toml', mimeType: 'text/plain', isBinary: false, text: anchorToml },
  ];

  return { artifacts, legacyArtifacts };
}

export class SolanaTargetCompiler {
  public readonly targetName = 'solana-sbf';
  public readonly fileExtension = 'rs';

  public compileProgramIR(program: SolanaProgramIR): SolanaCompileResult {
    const validationDiagnostics = validateSolanaProgramIR(program);
    if (validationDiagnostics.some((d) => d.severity === 'error')) {
      return {
        success: false,
        program,
        artifacts: [],
        legacyArtifacts: [],
        diagnostics: validationDiagnostics,
      };
    }

    try {
      const result = AnchorGenerator.generate(program);
      const snakeName = program.programName.toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'manifest_program';
      const { artifacts, legacyArtifacts } = buildAnchorWorkspaceArtifacts(
        snakeName,
        program.programId,
        result.rustCode,
        result.idlJson
      );

      return {
        success: true,
        program,
        rustCode: result.rustCode,
        idlJson: result.idlJson,
        idl: result.idl,
        artifacts,
        legacyArtifacts,
        diagnostics: [],
      };
    } catch (err: any) {
      return {
        success: false,
        artifacts: [],
        legacyArtifacts: [],
        diagnostics: [
          {
            code: 'E_SOLANA_CODEGEN',
            severity: 'error',
            message: `Solana Anchor compilation failed: ${err?.message || String(err)}`,
            line: 1,
            column: 1,
          },
        ],
      };
    }
  }
}

interface StateMapAccessInfo {
  reads: boolean;
  writes: boolean;
  keyExprs: MIRExpr[];
}

class CanonicalSolanaLowering {
  private readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly module: MIRModule;
  private readonly contract: ContractMIR;
  private usesTokenCpi = false;

  constructor(module: MIRModule, contract: ContractMIR) {
    this.module = module;
    this.contract = contract;
  }

  private diag(code: string, message: string, line = 1, column = 1) {
    this.diagnostics.push({ code, severity: 'error', message, line, column });
  }

  private mapRustType(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return 'i64';
      case 'bool':
        return 'bool';
      case 'str':
        return 'String';
      case 'address':
      case 'signer':
        return 'Pubkey';
      case 'struct':
        return solPascal(t.name);
      case 'void':
        return '()';
      case 'f64':
        this.diag(
          'E_SOLANA_UNSUPPORTED_FLOAT',
          'Solana SBF target does not support IEEE-754 floating-point (f64) types.',
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'i64';
      default:
        this.diag(
          'E_SOLANA_UNSUPPORTED_TYPE',
          `Solana Anchor lowering does not support type '${formatSemanticType(t)}'.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'i64';
    }
  }

  private mapIdlType(t: SemanticType): string {
    switch (t.kind) {
      case 'i64':
        return 'i64';
      case 'bool':
        return 'bool';
      case 'str':
        return 'string';
      case 'address':
      case 'signer':
        return 'publicKey';
      case 'struct':
        return solPascal(t.name);
      default:
        return 'i64';
    }
  }

  private defaultRustValue(t: SemanticType): string {
    switch (t.kind) {
      case 'i64':
        return '0i64';
      case 'bool':
        return 'false';
      case 'str':
        return 'String::new()';
      case 'address':
      case 'signer':
        return 'Pubkey::default()';
      case 'struct':
        return `${solPascal(t.name)}::default()`;
      default:
        return '0i64';
    }
  }

  private accountByteLen(t: SemanticType): number {
    switch (t.kind) {
      case 'i64':
        return 8;
      case 'bool':
        return 1;
      case 'address':
      case 'signer':
        return 32;
      case 'str':
        return 4 + 64;
      case 'struct': {
        const def = this.module.structs.find((s) => s.name === t.name);
        return def ? def.fields.reduce((acc, f) => acc + this.accountByteLen(f.type), 0) : 64;
      }
      default:
        return 8;
    }
  }

  private collectStmtStateAccess(
    stmts: MIRStmt[],
    out: {
      readsState: boolean;
      writesState: boolean;
      usesTokenDeposit: boolean;
      usesTokenTransfer: boolean;
      stateMaps: Map<string, StateMapAccessInfo>;
    }
  ): void {
    const visitExpr = (e: MIRExpr) => {
      switch (e.kind) {
        case 'ContractStateGet':
          out.readsState = true;
          return;
        case 'StateMapGet':
        case 'StateMapContains': {
          const prev = out.stateMaps.get(e.fieldName) || { reads: false, writes: false, keyExprs: [] };
          prev.reads = true;
          prev.keyExprs.push(e.key);
          out.stateMaps.set(e.fieldName, prev);
          visitExpr(e.key);
          return;
        }
        case 'Binary':
          visitExpr(e.left);
          visitExpr(e.right);
          return;
        case 'Unary':
          visitExpr(e.operand);
          return;
        case 'Cast':
          visitExpr(e.operand);
          return;
        case 'CallFunction':
        case 'CallIntrinsic':
          for (const a of e.args) visitExpr(a);
          return;
        case 'FieldGet':
          visitExpr(e.object);
          return;
        case 'StructNew':
          for (const f of e.fields) visitExpr(f);
          return;
        default:
          return;
      }
    };

    for (const s of stmts) {
      switch (s.kind) {
        case 'StoreLocal':
        case 'StoreGlobal':
          visitExpr(s.value);
          break;
        case 'ContractStateSet':
          out.writesState = true;
          visitExpr(s.value);
          break;
        case 'StateMapSet': {
          const prev = out.stateMaps.get(s.fieldName) || { reads: false, writes: false, keyExprs: [] };
          prev.writes = true;
          prev.keyExprs.push(s.key);
          out.stateMaps.set(s.fieldName, prev);
          visitExpr(s.key);
          visitExpr(s.value);
          break;
        }
        case 'StateMapRemove': {
          const prev = out.stateMaps.get(s.fieldName) || { reads: false, writes: false, keyExprs: [] };
          prev.writes = true;
          prev.keyExprs.push(s.key);
          out.stateMaps.set(s.fieldName, prev);
          visitExpr(s.key);
          break;
        }
        case 'CheckFail':
          visitExpr(s.condition);
          for (const a of s.args) visitExpr(a);
          break;
        case 'EmitEvent':
          for (const a of s.args) visitExpr(a);
          break;
        case 'TokenDeposit':
          out.usesTokenDeposit = true;
          this.usesTokenCpi = true;
          visitExpr(s.from);
          visitExpr(s.amount);
          break;
        case 'TokenTransfer':
          out.usesTokenTransfer = true;
          this.usesTokenCpi = true;
          visitExpr(s.to);
          visitExpr(s.amount);
          break;
        case 'ExprStmt':
          visitExpr(s.expr);
          break;
        case 'If':
          visitExpr(s.condition);
          this.collectStmtStateAccess(s.thenBranch, out);
          this.collectStmtStateAccess(s.elseBranch, out);
          break;
        case 'While':
          visitExpr(s.condition);
          this.collectStmtStateAccess(s.body, out);
          break;
        case 'Return':
          if (s.value) visitExpr(s.value);
          break;
        case 'Match':
          visitExpr(s.subject);
          for (const arm of s.arms) this.collectStmtStateAccess(arm.body, out);
          break;
      }
    }
  }

  private lowerExpr(expr: MIRExpr, fn: MIRFunction, stateVar: string): string {
    switch (expr.kind) {
      case 'ConstInt':
        return `${BigInt(expr.value).toString()}i64`;
      case 'ConstFloat':
        this.diag('E_SOLANA_UNSUPPORTED_FLOAT', 'Solana SBF does not support f64.', expr.span.line, expr.span.column);
        return '0i64';
      case 'ConstBool':
        return expr.value ? 'true' : 'false';
      case 'ConstStr':
        return `${JSON.stringify(expr.value)}.to_string()`;
      case 'ConstVoid':
        return '()';
      case 'LoadLocal': {
        const loc = fn.locals[expr.slot];
        return `l_${expr.slot}_${solSnake(loc?.name ?? expr.name)}`;
      }
      case 'Unary': {
        const inner = this.lowerExpr(expr.operand, fn, stateVar);
        if (expr.op === '-') {
          return `(${inner}).checked_neg().ok_or(ErrorCode::IntegerOverflow)?`;
        }
        return `(!(${inner}))`;
      }
      case 'Binary': {
        const lhs = this.lowerExpr(expr.left, fn, stateVar);
        const rhs = this.lowerExpr(expr.right, fn, stateVar);
        if (expr.left.type.kind === 'str' || expr.right.type.kind === 'str') {
          if (expr.op === '+') return `format!("{}{}", ${lhs}, ${rhs})`;
          if (expr.op === '==') return `((${lhs}) == (${rhs}))`;
          if (expr.op === '!=') return `((${lhs}) != (${rhs}))`;
        }
        if (expr.type.kind === 'i64') {
          if (expr.op === '+') return `(${lhs}).checked_add(${rhs}).ok_or(ErrorCode::IntegerOverflow)?`;
          if (expr.op === '-') return `(${lhs}).checked_sub(${rhs}).ok_or(ErrorCode::IntegerOverflow)?`;
          if (expr.op === '*') return `(${lhs}).checked_mul(${rhs}).ok_or(ErrorCode::IntegerOverflow)?`;
          if (expr.op === '/') return `(${lhs}).checked_div(${rhs}).ok_or(ErrorCode::DivisionByZero)?`;
          if (expr.op === '%') return `(${lhs}).checked_rem(${rhs}).ok_or(ErrorCode::DivisionByZero)?`;
        }
        const opMap: Record<BinaryOp, string> = {
          '+': '+',
          '-': '-',
          '*': '*',
          '/': '/',
          '%': '%',
          '==': '==',
          '!=': '!=',
          '<': '<',
          '<=': '<=',
          '>': '>',
          '>=': '>=',
          '&&': '&&',
          '||': '||',
        };
        return `((${lhs}) ${opMap[expr.op]} (${rhs}))`;
      }
      case 'Cast': {
        const inner = this.lowerExpr(expr.operand, fn, stateVar);
        if (expr.castKind === 'to_str') {
          return `(${inner}).to_string()`;
        }
        this.diag('E_SOLANA_UNSUPPORTED_TYPE', `Unsupported cast '${expr.castKind}'`, expr.span.line, expr.span.column);
        return '0i64';
      }
      case 'CallFunction': {
        const callee = solSnake(expr.callee);
        const args = expr.args.map((a) => this.lowerExpr(a, fn, stateVar)).join(', ');
        return `${callee}_helper(${args})`;
      }
      case 'CallIntrinsic': {
        const args = expr.args.map((a) => this.lowerExpr(a, fn, stateVar));
        switch (expr.symbol) {
          case 'console.print':
          case 'console.log':
          case 'std::io::println':
          case 'std::io::print':
            return `msg!("{}", ${args[0] ?? '""'})`;
          case 'std::str::len':
            return `(${args[0] ?? '""'}.len() as i64)`;
          case 'std::conv::to_str':
          case 'std::conv::int_to_str':
          case 'std::conv::bool_to_str':
            return `(${args[0] ?? '0'}).to_string()`;
          case 'std::math::abs':
            return `(${args[0] ?? '0i64'}).checked_abs().ok_or(ErrorCode::IntegerOverflow)?`;
          case 'std::math::min':
            return `std::cmp::min(${args[0] ?? '0i64'}, ${args[1] ?? '0i64'})`;
          case 'std::math::max':
            return `std::cmp::max(${args[0] ?? '0i64'}, ${args[1] ?? '0i64'})`;
          default:
            this.diag(
              'E_SOLANA_UNSUPPORTED_INTRINSIC',
              `Intrinsic '${expr.symbol}' is not supported inside Solana SBF programs.`,
              expr.span.line,
              expr.span.column
            );
            return '0i64';
        }
      }
      case 'ContractStateGet':
        return `${stateVar}.${solSnake(expr.fieldName)}.clone()`;
      case 'StateMapGet': {
        const sf = this.contract.stateFields.find((f) => f.name === expr.fieldName);
        const defVal = sf && sf.type.kind === 'state_map' ? this.defaultRustValue(sf.type.value) : '0i64';
        const entryVar = `ctx.accounts.${solSnake(expr.fieldName)}_entry`;
        return `(if ${entryVar}.initialized { ${entryVar}.value.clone() } else { ${defVal} })`;
      }
      case 'StateMapContains': {
        const entryVar = `ctx.accounts.${solSnake(expr.fieldName)}_entry`;
        return `${entryVar}.initialized`;
      }
      case 'StructNew': {
        const def = this.module.structs.find((s) => s.name === expr.structName);
        const sName = solPascal(expr.structName);
        if (!def) return `${sName}::default()`;
        return `${sName} { ${def.fields.map((f, i) => `${solSnake(f.name)}: ${this.lowerExpr(expr.fields[i], fn, stateVar)}`).join(', ')} }`;
      }
      case 'FieldGet':
        return `${this.lowerExpr(expr.object, fn, stateVar)}.${solSnake(expr.fieldName)}.clone()`;
      default:
        this.diag('E_SOLANA_UNSUPPORTED_EXPR', `Unsupported expression '${expr.kind}' in Solana Anchor target.`, expr.span.line, expr.span.column);
        return '0i64';
    }
  }

  private lowerStmt(
    stmt: MIRStmt,
    fn: MIRFunction,
    stateVar: string,
    indent: string,
    isInit: boolean,
    isView: boolean,
    out: string[]
  ): void {
    switch (stmt.kind) {
      case 'StoreLocal': {
        const loc = fn.locals[stmt.slot];
        const rhs = this.lowerExpr(stmt.value, fn, stateVar);
        out.push(`${indent}l_${stmt.slot}_${solSnake(loc?.name ?? stmt.name)} = ${rhs};`);
        return;
      }
      case 'ContractStateSet': {
        const rhs = this.lowerExpr(stmt.value, fn, stateVar);
        out.push(`${indent}${stateVar}.${solSnake(stmt.fieldName)} = ${rhs};`);
        return;
      }
      case 'StateMapSet': {
        const keyExpr = this.lowerExpr(stmt.key, fn, stateVar);
        const valExpr = this.lowerExpr(stmt.value, fn, stateVar);
        const entryVar = `ctx.accounts.${solSnake(stmt.fieldName)}_entry`;
        out.push(`${indent}${entryVar}.initialized = true;`);
        out.push(`${indent}${entryVar}.key = ${keyExpr};`);
        out.push(`${indent}${entryVar}.value = ${valExpr};`);
        return;
      }
      case 'StateMapRemove': {
        const sf = this.contract.stateFields.find((f) => f.name === stmt.fieldName);
        const defVal = sf && sf.type.kind === 'state_map' ? this.defaultRustValue(sf.type.value) : '0i64';
        const entryVar = `ctx.accounts.${solSnake(stmt.fieldName)}_entry`;
        out.push(`${indent}${entryVar}.initialized = false;`);
        out.push(`${indent}${entryVar}.value = ${defVal};`);
        return;
      }
      case 'CheckFail': {
        const cond = this.lowerExpr(stmt.condition, fn, stateVar);
        out.push(`${indent}require!(${cond}, ErrorCode::${solPascal(stmt.errorName)});`);
        return;
      }
      case 'EmitEvent': {
        const evDef = this.contract.events.find((e) => e.name === stmt.eventName);
        const args = stmt.args.map((a) => this.lowerExpr(a, fn, stateVar));
        const fieldsStr = (evDef?.fields || [])
          .map((f, idx) => `${solSnake(f.name)}: ${args[idx] ?? 'Default::default()'}`)
          .join(', ');
        out.push(`${indent}emit!(${solPascal(stmt.eventName)} { ${fieldsStr} });`);
        return;
      }
      case 'TokenDeposit': {
        const amt = this.lowerExpr(stmt.amount, fn, stateVar);
        out.push(`${indent}require!(${amt} >= 0, ErrorCode::InvalidAmount);`);
        out.push(`${indent}let cpi_accounts = Transfer {`);
        out.push(`${indent}    from: ctx.accounts.source.to_account_info(),`);
        out.push(`${indent}    to: ctx.accounts.vault_token_account.to_account_info(),`);
        out.push(`${indent}    authority: ctx.accounts.authority.to_account_info(),`);
        out.push(`${indent}};`);
        out.push(`${indent}let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);`);
        out.push(`${indent}token::transfer(cpi_ctx, (${amt}) as u64)?;`);
        return;
      }
      case 'TokenTransfer': {
        const amt = this.lowerExpr(stmt.amount, fn, stateVar);
        out.push(`${indent}require!(${amt} >= 0, ErrorCode::InvalidAmount);`);
        out.push(`${indent}let seeds: &[&[u8]] = &[b"state", &[ctx.bumps.state]];`);
        out.push(`${indent}let signer_seeds = &[seeds];`);
        out.push(`${indent}let cpi_accounts = Transfer {`);
        out.push(`${indent}    from: ctx.accounts.vault_token_account.to_account_info(),`);
        out.push(`${indent}    to: ctx.accounts.destination.to_account_info(),`);
        out.push(`${indent}    authority: ctx.accounts.state.to_account_info(),`);
        out.push(`${indent}};`);
        out.push(`${indent}let cpi_ctx = CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), cpi_accounts, signer_seeds);`);
        out.push(`${indent}token::transfer(cpi_ctx, (${amt}) as u64)?;`);
        return;
      }
      case 'ExprStmt':
        out.push(`${indent}${this.lowerExpr(stmt.expr, fn, stateVar)};`);
        return;
      case 'If': {
        const cond = this.lowerExpr(stmt.condition, fn, stateVar);
        out.push(`${indent}if ${cond} {`);
        for (const s of stmt.thenBranch) this.lowerStmt(s, fn, stateVar, indent + '    ', isInit, isView, out);
        if (stmt.elseBranch.length > 0) {
          out.push(`${indent}} else {`);
          for (const s of stmt.elseBranch) this.lowerStmt(s, fn, stateVar, indent + '    ', isInit, isView, out);
        }
        out.push(`${indent}}`);
        return;
      }
      case 'While': {
        const cond = this.lowerExpr(stmt.condition, fn, stateVar);
        out.push(`${indent}while ${cond} {`);
        for (const s of stmt.body) this.lowerStmt(s, fn, stateVar, indent + '    ', isInit, isView, out);
        out.push(`${indent}}`);
        return;
      }
      case 'Break':
        out.push(`${indent}break;`);
        return;
      case 'Continue':
        out.push(`${indent}continue;`);
        return;
      case 'Return': {
        if (isInit) out.push(`${indent}${stateVar}.initialized = true;`);
        if (!stmt.value || stmt.value.kind === 'ConstVoid') {
          out.push(`${indent}return Ok(());`);
        } else {
          out.push(`${indent}return Ok(${this.lowerExpr(stmt.value, fn, stateVar)});`);
        }
        return;
      }
      default:
        this.diag('E_SOLANA_UNSUPPORTED_STMT', `Unsupported statement '${stmt.kind}' in Solana Anchor target.`, stmt.span.line, stmt.span.column);
    }
  }

  public compile(): SolanaCompileResult {
    for (const r of this.module.requires) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(r, d)) {
          this.diag('E_SOLANA_CAPABILITY_CONFLICT', `Capability '${r}' conflicts with denied '${d}'.`);
        }
      }
    }

    // Validate StateMap fields upfront (reject nested StateMap)
    for (const sf of this.contract.stateFields) {
      if (sf.type.kind === 'state_map') {
        if (sf.type.value.kind === 'state_map') {
          this.diag(
            'E_SOLANA_UNSUPPORTED_STATEMAP',
            `Solana PDA lowering does not support nested StateMap '${sf.name}'.`,
            sf.span.line,
            sf.span.column
          );
        } else if (
          sf.type.key.kind !== 'address' &&
          sf.type.key.kind !== 'signer' &&
          sf.type.key.kind !== 'i64' &&
          sf.type.key.kind !== 'str'
        ) {
          this.diag(
            'E_SOLANA_UNSUPPORTED_STATEMAP',
            `Solana PDA StateMap '${sf.name}' key type '${formatSemanticType(sf.type.key)}' is not supported.`,
            sf.span.line,
            sf.span.column
          );
        }
      }
    }

    const progSnake = solSnake(this.contract.name);
    const stateStructName = `${solPascal(this.contract.name)}State`;
    const hasContractInit = this.contract.methods.some((m) => m.role === 'init');

    const lines: string[] = [];
    lines.push('// Generated by Manifest Compiler v1.0 (target: solana-sbf)');
    lines.push(`// Contract: ${this.contract.name}`);
    lines.push('use anchor_lang::prelude::*;');

    // Pre-scan methods for accounts and token CPI usage
    const methodAnalyses = this.contract.methods.map((m) => {
      const info = {
        readsState: false,
        writesState: false,
        usesTokenDeposit: false,
        usesTokenTransfer: false,
        stateMaps: new Map<string, StateMapAccessInfo>(),
      };
      this.collectStmtStateAccess(m.body, info);
      return { method: m, info };
    });

    if (this.usesTokenCpi) {
      lines.push('use anchor_spl::token::{self, Token, TokenAccount, Transfer};');
    } else {
      lines.push('#[allow(unused_imports)] use anchor_spl::token::{self, Token, TokenAccount, Transfer};');
    }
    lines.push('');
    lines.push(`declare_id!("${DEFAULT_SOLANA_PROGRAM_ID}");`);
    lines.push('');

    // Struct definitions
    for (const st of this.module.structs) {
      lines.push('#[derive(AnchorSerialize, AnchorDeserialize, Clone, Default)]');
      lines.push(`pub struct ${solPascal(st.name)} {`);
      for (const f of st.fields) {
        lines.push(`    pub ${solSnake(f.name)}: ${this.mapRustType(f.type, st.fields[0] ? undefined : undefined)},`);
      }
      lines.push('}', '');
    }

    // Program module
    lines.push('#[program]');
    lines.push(`pub mod ${progSnake} {`);
    lines.push('    use super::*;');
    lines.push('');

    const contextBlocks: string[] = [];
    const idlInstructions: any[] = [];

    for (const { method: m, info } of methodAnalyses) {
      if (m.role === 'helper') {
        const retType = m.returnType.kind === 'void' ? '()' : this.mapRustType(m.returnType, m.span);
        const pSig = m.params
          .map((p) => `l_${p.slot}_${solSnake(p.name)}: ${this.mapRustType(p.type, p.span)}`)
          .join(', ');
        lines.push(`    fn ${solSnake(m.name)}_helper(${pSig}) -> Result<${retType}> {`);
        const pSlots = new Set(m.params.map((p) => p.slot));
        for (const loc of m.locals) {
          if (pSlots.has(loc.slot)) continue;
          lines.push(`        let mut l_${loc.slot}_${solSnake(loc.name)}: ${this.mapRustType(loc.type, loc.span)} = ${this.defaultRustValue(loc.type)};`);
        }
        for (const s of m.body) this.lowerStmt(s, m, 'state', '        ', false, false, lines);
        if (m.returnType.kind === 'void') lines.push('        Ok(())');
        lines.push('    }', '');
        continue;
      }

      const fnSnake = solSnake(m.name);
      const ctxName = `${solPascal(m.name)}Context`;
      const isInit = m.role === 'init';
      const isView = m.role === 'view';
      const signerParamSet = new Set(m.signerParams);
      const argParams = m.params.filter((p) => !signerParamSet.has(p.name));

      const rustArgsSig = argParams
        .map((p) => `${solSnake(p.name)}: ${this.mapRustType(p.type, p.span)}`)
        .join(', ');
      const retRust = m.returnType.kind === 'void' ? '()' : this.mapRustType(m.returnType, m.span);

      lines.push(
        `    pub fn ${fnSnake}(ctx: Context<${ctxName}>${rustArgsSig ? `, ${rustArgsSig}` : ''}) -> Result<${retRust}> {`
      );

      if (isInit) {
        lines.push('        require!(!ctx.accounts.state.initialized, ErrorCode::AlreadyInitialized);');
      } else if (m.role === 'entry' && hasContractInit) {
        lines.push('        require!(ctx.accounts.state.initialized, ErrorCode::NotInitialized);');
      }

      // Bind params into local slot names expected by lowerExpr
      for (const p of m.params) {
        const localVar = `l_${p.slot}_${solSnake(p.name)}`;
        if (signerParamSet.has(p.name)) {
          lines.push(`        let mut ${localVar}: Pubkey = ctx.accounts.${solSnake(p.name)}.key();`);
        } else {
          lines.push(`        let mut ${localVar}: ${this.mapRustType(p.type, p.span)} = ${solSnake(p.name)};`);
        }
      }

      const pSlots = new Set(m.params.map((p) => p.slot));
      for (const loc of m.locals) {
        if (pSlots.has(loc.slot)) continue;
        lines.push(
          `        let mut l_${loc.slot}_${solSnake(loc.name)}: ${this.mapRustType(loc.type, loc.span)} = ${this.defaultRustValue(loc.type)};`
        );
      }

      const stateBinding = info.writesState || isInit ? '&mut ctx.accounts.state' : '&ctx.accounts.state';
      if (info.readsState || info.writesState || isInit) {
        lines.push(`        let state = ${stateBinding};`);
      }

      for (const s of m.body) {
        this.lowerStmt(s, m, 'state', '        ', isInit, isView, lines);
      }

      if (isInit) {
        lines.push('        state.initialized = true;');
      }
      if (m.returnType.kind === 'void' && (m.body.length === 0 || m.body[m.body.length - 1].kind !== 'Return')) {
        lines.push('        Ok(())');
      }
      lines.push('    }', '');

      // Build #[derive(Accounts)] Context struct
      const ctxAccounts: Array<{ name: string; isMut: boolean; isSigner: boolean; pda?: any }> = [];
      const argAttr =
        argParams.length > 0 && info.stateMaps.size > 0
          ? `#[instruction(${argParams.map((p) => `${solSnake(p.name)}: ${this.mapRustType(p.type, p.span)}`).join(', ')})]`
          : '';
      contextBlocks.push('#[derive(Accounts)]');
      if (argAttr) contextBlocks.push(argAttr);
      contextBlocks.push(`pub struct ${ctxName}<'info> {`);

      // Signer / payer accounts
      const primaryPayer =
        m.signerParams[0]
          ? solSnake(m.signerParams[0])
          : isInit || Array.from(info.stateMaps.values()).some((v) => v.writes)
            ? 'payer'
            : undefined;

      for (const spName of m.signerParams) {
        const spSnake = solSnake(spName);
        contextBlocks.push('    #[account(mut)]');
        contextBlocks.push(`    pub ${spSnake}: Signer<'info>,`);
        ctxAccounts.push({ name: spSnake, isMut: true, isSigner: true });
      }
      if (!m.signerParams.length && primaryPayer === 'payer') {
        contextBlocks.push('    #[account(mut)]');
        contextBlocks.push('    pub payer: Signer<' + 'info>,');
        ctxAccounts.push({ name: 'payer', isMut: true, isSigner: true });
      }

      // Contract state PDA account
      if (isInit) {
        contextBlocks.push(
          `    #[account(init_if_needed, payer = ${primaryPayer || 'payer'}, space = 8 + ${stateStructName}::LEN, seeds = [b"state"], bump)]`
        );
        contextBlocks.push(`    pub state: Account<'info, ${stateStructName}>,`);
        ctxAccounts.push({ name: 'state', isMut: true, isSigner: false, pda: { seeds: ['state'] } });
      } else {
        if (info.writesState || info.usesTokenTransfer) {
          contextBlocks.push('    #[account(mut, seeds = [b"state"], bump)]');
          ctxAccounts.push({ name: 'state', isMut: true, isSigner: false, pda: { seeds: ['state'] } });
        } else {
          contextBlocks.push('    #[account(seeds = [b"state"], bump)]');
          ctxAccounts.push({ name: 'state', isMut: false, isSigner: false, pda: { seeds: ['state'] } });
        }
        contextBlocks.push(`    pub state: Account<'info, ${stateStructName}>,`);
      }

      // StateMap PDA Entry accounts
      for (const [fieldName, access] of info.stateMaps.entries()) {
        const sf = this.contract.stateFields.find((f) => f.name === fieldName);
        if (!sf || sf.type.kind !== 'state_map') continue;
        const entryStruct = `${solPascal(fieldName)}Entry`;
        const entryField = `${solSnake(fieldName)}_entry`;
        const keySeedExpr = access.keyExprs[0];
        let seedPart = `b"${fieldName}_key"`;
        if (keySeedExpr && keySeedExpr.kind === 'LoadLocal') {
          const kName = solSnake(keySeedExpr.name);
          if (sf.type.key.kind === 'i64') {
            seedPart = `&${kName}.to_le_bytes()`;
          } else {
            seedPart = `${kName}.as_ref()`;
          }
        }
        if (access.writes) {
          contextBlocks.push(
            `    #[account(init_if_needed, payer = ${primaryPayer || 'payer'}, space = 8 + ${entryStruct}::LEN, seeds = [b"${solSnake(fieldName)}", ${seedPart}], bump)]`
          );
          ctxAccounts.push({ name: entryField, isMut: true, isSigner: false, pda: { seeds: [solSnake(fieldName)] } });
        } else {
          contextBlocks.push(`    #[account(seeds = [b"${solSnake(fieldName)}", ${seedPart}], bump)]`);
          ctxAccounts.push({ name: entryField, isMut: false, isSigner: false, pda: { seeds: [solSnake(fieldName)] } });
        }
        contextBlocks.push(`    pub ${entryField}: Account<'info, ${entryStruct}>,`);
      }

      // Token CPI accounts
      if (info.usesTokenDeposit || info.usesTokenTransfer) {
        if (info.usesTokenDeposit) {
          contextBlocks.push('    #[account(mut)]', '    pub source: Account<\'info, TokenAccount>,');
          ctxAccounts.push({ name: 'source', isMut: true, isSigner: false });
          if (!m.signerParams.length) {
            contextBlocks.push('    pub authority: Signer<\'info>,');
            ctxAccounts.push({ name: 'authority', isMut: false, isSigner: true });
          } else {
            contextBlocks.push('    pub authority: Signer<\'info>,');
            ctxAccounts.push({ name: 'authority', isMut: false, isSigner: true });
          }
        }
        if (info.usesTokenTransfer) {
          contextBlocks.push('    #[account(mut)]', '    pub destination: Account<\'info, TokenAccount>,');
          ctxAccounts.push({ name: 'destination', isMut: true, isSigner: false });
        }
        contextBlocks.push('    #[account(mut)]', '    pub vault_token_account: Account<\'info, TokenAccount>,');
        ctxAccounts.push({ name: 'vault_token_account', isMut: true, isSigner: false });
        contextBlocks.push('    pub token_program: Program<\'info, Token>,');
        ctxAccounts.push({ name: 'token_program', isMut: false, isSigner: false });
      }

      if (isInit || Array.from(info.stateMaps.values()).some((v) => v.writes)) {
        contextBlocks.push("    pub system_program: Program<'info, System>,");
        ctxAccounts.push({ name: 'system_program', isMut: false, isSigner: false });
      }

      contextBlocks.push('}', '');

      idlInstructions.push({
        name: fnSnake,
        accounts: ctxAccounts,
        args: argParams.map((p) => ({ name: solSnake(p.name), type: this.mapIdlType(p.type) })),
        ...(m.returnType.kind !== 'void' ? { returns: this.mapIdlType(m.returnType) } : {}),
      });
    }

    lines.push('}', '', ...contextBlocks);

    // State account struct
    const idlAccounts: any[] = [];
    const scalarFields = this.contract.stateFields.filter((sf) => sf.type.kind !== 'state_map');
    const scalarLen = 1 + scalarFields.reduce((acc, f) => acc + this.accountByteLen(f.type), 0);
    lines.push('#[account]');
    lines.push(`pub struct ${stateStructName} {`);
    lines.push('    pub initialized: bool,');
    for (const sf of scalarFields) {
      lines.push(`    pub ${solSnake(sf.name)}: ${this.mapRustType(sf.type, sf.span)},`);
    }
    lines.push('}');
    lines.push(`impl ${stateStructName} {`);
    lines.push(`    pub const LEN: usize = ${scalarLen};`);
    lines.push('}', '');

    idlAccounts.push({
      name: stateStructName,
      type: {
        kind: 'struct',
        fields: [
          { name: 'initialized', type: 'bool' },
          ...scalarFields.map((sf) => ({ name: solSnake(sf.name), type: this.mapIdlType(sf.type) })),
        ],
      },
    });

    // StateMap PDA Entry structs
    for (const sf of this.contract.stateFields) {
      if (sf.type.kind !== 'state_map') continue;
      const entryName = `${solPascal(sf.name)}Entry`;
      const entryLen = 1 + this.accountByteLen(sf.type.key) + this.accountByteLen(sf.type.value);
      lines.push('#[account]');
      lines.push(`pub struct ${entryName} {`);
      lines.push('    pub initialized: bool,');
      lines.push(`    pub key: ${this.mapRustType(sf.type.key, sf.span)},`);
      lines.push(`    pub value: ${this.mapRustType(sf.type.value, sf.span)},`);
      lines.push('}');
      lines.push(`impl ${entryName} {`);
      lines.push(`    pub const LEN: usize = ${entryLen};`);
      lines.push('}', '');
      idlAccounts.push({
        name: entryName,
        type: {
          kind: 'struct',
          fields: [
            { name: 'initialized', type: 'bool' },
            { name: 'key', type: this.mapIdlType(sf.type.key) },
            { name: 'value', type: this.mapIdlType(sf.type.value) },
          ],
        },
      });
    }

    // Events
    const idlEvents: any[] = [];
    for (const ev of this.contract.events) {
      lines.push('#[event]');
      lines.push(`pub struct ${solPascal(ev.name)} {`);
      for (const f of ev.fields) {
        lines.push(`    pub ${solSnake(f.name)}: ${this.mapRustType(f.type, ev.span)},`);
      }
      lines.push('}', '');
      idlEvents.push({
        name: solPascal(ev.name),
        fields: ev.fields.map((f) => ({ name: solSnake(f.name), type: this.mapIdlType(f.type), index: false })),
      });
    }

    // Error codes
    const idlErrors: any[] = [];
    let errCode = 6000;
    lines.push('#[error_code]');
    lines.push('pub enum ErrorCode {');
    const emitErr = (variant: string, msg: string) => {
      lines.push(`    #[msg(${JSON.stringify(msg)})]`);
      lines.push(`    ${variant},`);
      idlErrors.push({ code: errCode++, name: variant, msg });
    };
    emitErr('AlreadyInitialized', 'Contract has already been initialized');
    emitErr('NotInitialized', 'Contract is not initialized');
    emitErr('IntegerOverflow', 'Arithmetic overflow');
    emitErr('DivisionByZero', 'Division or modulo by zero');
    emitErr('InvalidAmount', 'Amount must be non-negative');
    emitErr('ConstraintFailed', 'Constraint check failed');
    for (const err of this.contract.errors) {
      emitErr(solPascal(err.name), `Contract error: ${err.name}`);
    }
    lines.push('}', '');

    if (this.diagnostics.some((d) => d.severity === 'error')) {
      return {
        success: false,
        artifacts: [],
        legacyArtifacts: [],
        diagnostics: this.diagnostics,
      };
    }

    const rustCode = lines.join('\n');
    const idl = {
      version: '0.1.0',
      name: progSnake,
      instructions: idlInstructions,
      accounts: idlAccounts,
      events: idlEvents,
      errors: idlErrors,
      metadata: {
        address: DEFAULT_SOLANA_PROGRAM_ID,
        manifestContract: this.contract.name,
      },
    };
    const idlJson = JSON.stringify(idl, null, 2);
    const { artifacts, legacyArtifacts } = buildAnchorWorkspaceArtifacts(
      progSnake,
      DEFAULT_SOLANA_PROGRAM_ID,
      rustCode,
      idlJson
    );

    return {
      success: true,
      rustCode,
      idlJson,
      idl,
      artifacts,
      legacyArtifacts,
      diagnostics: this.diagnostics,
    };
  }
}

/**
 * Compiles canonical Manifest contracts (`ContractMIR` in Typed MIR) into Solana Anchor 0.30+ Rust
 * source, IDL JSON, PDA StateMap entry structs, and Cargo/Anchor workspace files.
 */
export function compileCanonicalContractToSolana(mir: MIRModule): SolanaCompileResult {
  if (!mir.contracts || mir.contracts.length === 0) {
    return {
      success: false,
      artifacts: [],
      legacyArtifacts: [],
      diagnostics: [
        {
          code: 'E_SOLANA_NO_CONTRACT',
          severity: 'error',
          message: "Module contains no canonical 'contract' definition for Solana SBF compilation.",
          line: 1,
          column: 1,
        },
      ],
    };
  }
  if (mir.contracts.length > 1) {
    return {
      success: false,
      artifacts: [],
      legacyArtifacts: [],
      diagnostics: [
        {
          code: 'E_SOLANA_MULTIPLE_CONTRACTS',
          severity: 'error',
          message: `Solana SBF lowering currently supports one canonical contract per module (found ${mir.contracts.length}).`,
          line: 1,
          column: 1,
        },
      ],
    };
  }
  return new CanonicalSolanaLowering(mir, mir.contracts[0]).compile();
}

/**
 * Compiles standalone Manifest Solana smart-contract source (`PROGRAM <Name> ... END`)
 * directly into Anchor Rust source, Anchor workspace manifests, and IDL JSON.
 */
export function compileSolanaProgramSource(source: string): SolanaCompileResult {
  const parsed = parseSolanaProgramSource(source);
  if (!parsed.ok || !parsed.program) {
    return {
      success: false,
      artifacts: [],
      legacyArtifacts: [],
      diagnostics: parsed.diagnostics,
    };
  }
  const compiler = new SolanaTargetCompiler();
  const compiled = compiler.compileProgramIR(parsed.program);
  return {
    ...compiled,
    diagnostics: [...parsed.diagnostics, ...compiled.diagnostics],
  };
}
