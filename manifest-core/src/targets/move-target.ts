import { BinaryOp } from '../core/ast-v2.ts';
import { ContractMIR, MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { CompilerTargetArtifact } from './target-registry.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

export interface MoveBuildResult {
  success: boolean;
  packageName: string;
  moduleIdent: string;
  moveCode: string;
  moveToml: string;
  artifacts: CompilerTargetArtifact[];
  diagnostics: SemanticDiagnostic[];
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
}

const MOVE_RESERVED = new Set<string>([
  'abort', 'acquires', 'address', 'as', 'break', 'const', 'continue', 'copy', 'drop',
  'else', 'false', 'friend', 'fun', 'has', 'if', 'invariant', 'key', 'let', 'loop',
  'module', 'move', 'mut', 'native', 'public', 'return', 'script', 'spec', 'store',
  'struct', 'true', 'use', 'vector', 'while',
]);

function toMoveModuleIdent(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!clean) return 'manifest_module';
  return /^[0-9]/.test(clean) ? `m_${clean}` : clean;
}

function toMovePackageName(name: string): string {
  const clean = name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
  return clean || 'ManifestMove';
}

function toMoveStructName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, '_');
  const first = clean.charAt(0).toUpperCase() + clean.slice(1);
  return /^[0-9]/.test(first) ? `S_${first}` : first || 'ManifestStruct';
}

function safeMoveIdent(raw: string, prefix = 'm_'): string {
  let clean = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean || /^[0-9]/.test(clean)) clean = `${prefix}${clean}`;
  if (MOVE_RESERVED.has(clean)) clean = `${prefix}${clean}`;
  return clean;
}

function safeMoveFnIdent(raw: string): string {
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_');
  return safeMoveIdent(snake, 'fn_');
}

function toMoveUpperSnake(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_');
}

function escapeMoveByteString(str: string): string {
  return JSON.stringify(str);
}

class MoveLowering {
  private readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly module: MIRModule;
  private readonly contract: ContractMIR | null;
  private usesString = false;
  private usesVector = false;
  private usesDebug = false;
  private usesSha256 = false;
  private usesSigner = false;
  private usesTable = false;
  private usesEvent = false;
  private usesCoin = false;
  private needsU64ToStr = false;
  private needsBytesToHex = false;
  private activeSignerParamSlots = new Set<number>();

  constructor(module: MIRModule) {
    this.module = module;
    this.contract = module.contracts && module.contracts.length > 0 ? module.contracts[0] : null;
  }

  private diag(code: string, message: string, line = 1, column = 1) {
    this.diagnostics.push({ code, severity: 'error', message, line, column });
  }

  private mapType(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return 'u64';
      case 'bool':
        return 'bool';
      case 'str':
        this.usesString = true;
        return 'String';
      case 'address':
      case 'signer':
        return 'address';
      case 'array': {
        this.usesVector = true;
        return `vector<${this.mapType(t.element, span)}>`;
      }
      case 'struct':
        return toMoveStructName(t.name);
      case 'f64':
        this.diag(
          'E_MOVE_UNSUPPORTED_FLOAT',
          'Move target does not support IEEE-754 floating-point (f64) values.',
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'u64';
      case 'void':
        return '()';
      default:
        this.diag(
          'E_MOVE_UNSUPPORTED_TYPE',
          `Move target does not support type '${formatSemanticType(t)}'.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'u64';
    }
  }

  private defaultValue(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return '0u64';
      case 'bool':
        return 'false';
      case 'str':
        this.usesString = true;
        return 'string::utf8(b"")';
      case 'address':
      case 'signer':
        return '@0x0';
      case 'array':
        this.usesVector = true;
        return `vector::empty<${this.mapType(t.element, span)}>()`;
      case 'struct': {
        const def = this.module.structs.find((s) => s.name === t.name);
        const sName = toMoveStructName(t.name);
        if (!def) return `${sName} {}`;
        return `${sName} { ${def.fields.map((f) => `${safeMoveIdent(f.name, 'f_')}: ${this.defaultValue(f.type, span)}`).join(', ')} }`;
      }
      default:
        return '0u64';
    }
  }

  private lowerExpr(expr: MIRExpr, fn: MIRFunction): string {
    switch (expr.kind) {
      case 'ConstInt': {
        const val = BigInt(expr.value);
        if (val < 0n) {
          this.diag(
            'E_MOVE_UNSIGNED_VIOLATION',
            `Move integer literals are unsigned u64; negative literal '${val.toString()}' is rejected.`,
            expr.span.line,
            expr.span.column
          );
          return '0u64';
        }
        return `${val.toString()}u64`;
      }
      case 'ConstFloat':
        this.diag(
          'E_MOVE_UNSUPPORTED_FLOAT',
          'Move target does not support floating-point literals.',
          expr.span.line,
          expr.span.column
        );
        return '0u64';
      case 'ConstBool':
        return expr.value ? 'true' : 'false';
      case 'ConstStr':
        this.usesString = true;
        return `string::utf8(b${escapeMoveByteString(expr.value)})`;
      case 'ConstVoid':
        return '()';
      case 'LoadLocal': {
        const local = fn.locals[expr.slot];
        const rawVar = `l_${expr.slot}_${safeMoveIdent(local?.name ?? expr.name, '')}`;
        if (this.activeSignerParamSlots.has(expr.slot)) {
          this.usesSigner = true;
          return `signer::address_of(${rawVar})`;
        }
        return rawVar;
      }
      case 'LoadGlobal': {
        this.diag(
          'E_MOVE_UNSUPPORTED_GLOBAL_STATE',
          `Move pure/stateless modules do not support mutable module-level global variable '${expr.name}' without resource storage.`,
          expr.span.line,
          expr.span.column
        );
        return '0u64';
      }
      case 'Unary': {
        const inner = this.lowerExpr(expr.operand, fn);
        if (expr.op === '-') {
          this.diag(
            'E_MOVE_UNSIGNED_VIOLATION',
            "Move does not support signed negation '-' on unsigned integer type u64.",
            expr.span.line,
            expr.span.column
          );
          return '0u64';
        }
        return `(!(${inner}))`;
      }
      case 'Binary': {
        if (expr.type.kind === 'f64' || expr.left.type.kind === 'f64' || expr.right.type.kind === 'f64') {
          this.diag(
            'E_MOVE_UNSUPPORTED_FLOAT',
            'Move target does not support floating-point arithmetic.',
            expr.span.line,
            expr.span.column
          );
          return '0u64';
        }
        if (expr.left.type.kind === 'str' || expr.right.type.kind === 'str') {
          const lhs = this.lowerExpr(expr.left, fn);
          const rhs = this.lowerExpr(expr.right, fn);
          if (expr.op === '==') return `((${lhs}) == (${rhs}))`;
          if (expr.op === '!=') return `((${lhs}) != (${rhs}))`;
          if (expr.op === '+') {
            this.usesString = true;
            return `concat_strings(${lhs}, ${rhs})`;
          }
        }
        const lhs = this.lowerExpr(expr.left, fn);
        const rhs = this.lowerExpr(expr.right, fn);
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
        const inner = this.lowerExpr(expr.operand, fn);
        if (expr.castKind === 'to_str') {
          if (expr.operand.type.kind === 'i64') {
            this.usesString = true;
            this.usesVector = true;
            this.needsU64ToStr = true;
            return `u64_to_string(${inner})`;
          }
          if (expr.operand.type.kind === 'bool') {
            this.usesString = true;
            return `if (${inner}) string::utf8(b"true") else string::utf8(b"false")`;
          }
          if (expr.operand.type.kind === 'str') return inner;
        }
        this.diag(
          'E_MOVE_UNSUPPORTED_CAST',
          `Move target does not support cast '${expr.castKind}'.`,
          expr.span.line,
          expr.span.column
        );
        return '0u64';
      }
      case 'CallFunction': {
        const callee = safeMoveFnIdent(expr.callee);
        const args = expr.args.map((a) => this.lowerExpr(a, fn)).join(', ');
        return `${callee}(${args})`;
      }
      case 'CallIntrinsic':
        return this.lowerIntrinsic(expr, fn);
      case 'ArrayNew': {
        this.usesVector = true;
        if (expr.type.kind !== 'array') return 'vector::empty<u64>()';
        const elemT = this.mapType(expr.type.element, expr.span);
        if (expr.elements.length === 0) {
          return `vector::empty<${elemT}>()`;
        }
        const elems = expr.elements.map((e) => this.lowerExpr(e, fn)).join(', ');
        return `vector[${elems}]`;
      }
      case 'ArrayGet': {
        this.usesVector = true;
        const arr = this.lowerExpr(expr.array, fn);
        const idx = this.lowerExpr(expr.index, fn);
        return `*vector::borrow(&(${arr}), ${idx})`;
      }
      case 'ArrayLen': {
        const target = this.lowerExpr(expr.target, fn);
        if (expr.target.type.kind === 'str') {
          this.usesString = true;
          return `string::length(&(${target}))`;
        }
        this.usesVector = true;
        return `vector::length(&(${target}))`;
      }
      case 'ArrayPush': {
        this.usesVector = true;
        this.diag(
          'E_MOVE_UNSUPPORTED_EXPR',
          'Move vector::push_back mutates vector in-place by reference; expression-value push is not supported.',
          expr.span.line,
          expr.span.column
        );
        return '0u64';
      }
      case 'StructNew': {
        const def = this.module.structs.find((s) => s.name === expr.structName);
        const sName = toMoveStructName(expr.structName);
        if (!def) return `${sName} {}`;
        const fields = def.fields
          .map((f, idx) => `${safeMoveIdent(f.name, 'f_')}: ${this.lowerExpr(expr.fields[idx], fn)}`)
          .join(', ');
        return `${sName} { ${fields} }`;
      }
      case 'FieldGet': {
        const obj = this.lowerExpr(expr.object, fn);
        return `(${obj}).${safeMoveIdent(expr.fieldName, 'f_')}`;
      }
      case 'ContractStateGet': {
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        return `borrow_global<${stateType}>(@0x1).${safeMoveIdent(expr.fieldName, '')}`;
      }
      case 'StateMapGet': {
        this.usesTable = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const keyExpr = this.lowerExpr(expr.key, fn);
        return `sm_get_${safeMoveIdent(expr.fieldName, '')}(&borrow_global<${stateType}>(@0x1).sm_${safeMoveIdent(expr.fieldName, '')}, ${keyExpr})`;
      }
      case 'StateMapContains': {
        this.usesTable = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const keyExpr = this.lowerExpr(expr.key, fn);
        return `table::contains(&borrow_global<${stateType}>(@0x1).sm_${safeMoveIdent(expr.fieldName, '')}, ${keyExpr})`;
      }
      case 'EnumNew':
      case 'MapNew':
      case 'MapGet':
      case 'MapSet':
      case 'MapHas':
      case 'TryPropagate':
        this.diag(
          'E_MOVE_UNSUPPORTED_TYPE',
          `Move target does not support '${expr.kind}'.`,
          expr.span.line,
          expr.span.column
        );
        return '0u64';
    }
  }

  private lowerIntrinsic(expr: Extract<MIRExpr, { kind: 'CallIntrinsic' }>, fn: MIRFunction): string {
    const cap = expr.capability;
    if (cap && cap !== 'pure' && cap !== 'none') {
      if (this.module.denies.some((d) => capabilityCovers(d, cap))) {
        this.diag(
          'E_MOVE_CAPABILITY_DENIED',
          `Capability '${cap}' required by '${expr.symbol}' is denied by module '${this.module.moduleName}'.`,
          expr.span.line,
          expr.span.column
        );
      } else {
        const implicitConsole = cap === 'console' && this.module.requires.length === 0;
        const explicitlyRequired = this.module.requires.some((r) => capabilityCovers(r, cap));
        if (!implicitConsole && !explicitlyRequired) {
          this.diag(
            'E_MOVE_CAPABILITY_REQUIRED',
            `Capability '${cap}' required by '${expr.symbol}' is not declared in module requires '${this.module.moduleName}'.`,
            expr.span.line,
            expr.span.column
          );
        }
      }
    }

    const args = expr.args.map((a) => this.lowerExpr(a, fn));
    switch (expr.symbol) {
      case 'console.print':
      case 'console.log':
      case 'std::io::println':
      case 'std::io::print': {
        this.usesDebug = true;
        return `debug::print(&(${args[0] ?? '0u64'}))`;
      }
      case 'std::str::len':
        this.usesString = true;
        return `string::length(&(${args[0] ?? 'string::utf8(b"")'}))`;
      case 'std::str::concat':
        this.usesString = true;
        return `concat_strings(${args[0] ?? 'string::utf8(b"")'}, ${args[1] ?? 'string::utf8(b"")'})`;
      case 'std::str::eq':
        return `((${args[0] ?? 'string::utf8(b"")'}) == (${args[1] ?? 'string::utf8(b"")'}))`;
      case 'std::math::abs':
        // u64 is always non-negative in Move
        return `(${args[0] ?? '0u64'})`;
      case 'std::math::min':
        return `if ((${args[0] ?? '0u64'}) < (${args[1] ?? '0u64'})) (${args[0] ?? '0u64'}) else (${args[1] ?? '0u64'})`;
      case 'std::math::max':
        return `if ((${args[0] ?? '0u64'}) > (${args[1] ?? '0u64'})) (${args[0] ?? '0u64'}) else (${args[1] ?? '0u64'})`;
      case 'std::conv::to_str': {
        const arg0 = expr.args[0];
        if (arg0?.type.kind === 'i64') {
          this.usesString = true;
          this.usesVector = true;
          this.needsU64ToStr = true;
          return `u64_to_string(${args[0] ?? '0u64'})`;
        }
        if (arg0?.type.kind === 'bool') {
          this.usesString = true;
          return `if (${args[0] ?? 'false'}) string::utf8(b"true") else string::utf8(b"false")`;
        }
        if (arg0?.type.kind === 'str') {
          return args[0] ?? 'string::utf8(b"")';
        }
        this.diag(
          'E_MOVE_UNSUPPORTED_CAST',
          `Move target does not support to_str on '${arg0 ? formatSemanticType(arg0.type) : 'unknown'}'.`,
          expr.span.line,
          expr.span.column
        );
        return 'string::utf8(b"")';
      }
      case 'std::conv::int_to_str':
        this.usesString = true;
        this.usesVector = true;
        this.needsU64ToStr = true;
        return `u64_to_string(${args[0] ?? '0u64'})`;
      case 'std::conv::bool_to_str':
        this.usesString = true;
        return `if (${args[0] ?? 'false'}) string::utf8(b"true") else string::utf8(b"false")`;
      case 'crypto.hash':
      case 'std::crypto::hash':
      case 'std::crypto::sha256':
        this.usesSha256 = true;
        this.usesString = true;
        this.usesVector = true;
        this.needsBytesToHex = true;
        return `bytes_to_hex(hash::sha2_256(*string::bytes(&(${args[0] ?? 'string::utf8(b"")'}))))`;
      default:
        this.diag(
          'E_MOVE_UNSUPPORTED_INTRINSIC',
          `Intrinsic '${expr.symbol}' (capability '${cap}') cannot be compiled to Move.`,
          expr.span.line,
          expr.span.column
        );
        return '0u64';
    }
  }

  private lowerStmt(stmt: MIRStmt, fn: MIRFunction, indent: string, loopDepth: number, out: string[]): void {
    switch (stmt.kind) {
      case 'StoreLocal': {
        const local = fn.locals[stmt.slot];
        const varName = `l_${stmt.slot}_${safeMoveIdent(local?.name ?? stmt.name, '')}`;
        const rhs = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}${varName} = ${rhs};`);
        return;
      }
      case 'StoreGlobal':
        this.diag(
          'E_MOVE_UNSUPPORTED_GLOBAL_STATE',
          `Move does not allow storing mutable module global '${stmt.name}'.`,
          stmt.span.line,
          stmt.span.column
        );
        return;
      case 'ArraySet': {
        if (stmt.array.kind === 'LoadLocal') {
          this.usesVector = true;
          const local = fn.locals[stmt.array.slot];
          const varName = `l_${stmt.array.slot}_${safeMoveIdent(local?.name ?? stmt.array.name, '')}`;
          const idx = this.lowerExpr(stmt.index, fn);
          const val = this.lowerExpr(stmt.value, fn);
          out.push(`${indent}assert!(${idx} < vector::length(&${varName}), 1);`);
          out.push(`${indent}*vector::borrow_mut(&mut ${varName}, ${idx}) = ${val};`);
          return;
        }
        this.diag(
          'E_MOVE_UNSUPPORTED_EXPR',
          'Move ArraySet requires a local vector binding.',
          stmt.span.line,
          stmt.span.column
        );
        return;
      }
      case 'FieldSet': {
        if (stmt.object.kind === 'LoadLocal') {
          const local = fn.locals[stmt.object.slot];
          const varName = `l_${stmt.object.slot}_${safeMoveIdent(local?.name ?? stmt.object.name, '')}`;
          const val = this.lowerExpr(stmt.value, fn);
          out.push(`${indent}${varName}.${safeMoveIdent(stmt.fieldName, 'f_')} = ${val};`);
          return;
        }
        this.diag(
          'E_MOVE_UNSUPPORTED_EXPR',
          'Move FieldSet requires a direct local struct variable.',
          stmt.span.line,
          stmt.span.column
        );
        return;
      }
      case 'ContractStateSet': {
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const val = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}borrow_global_mut<${stateType}>(@0x1).${safeMoveIdent(stmt.fieldName, '')} = ${val};`);
        return;
      }
      case 'StateMapSet': {
        this.usesTable = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const keyExpr = this.lowerExpr(stmt.key, fn);
        const valExpr = this.lowerExpr(stmt.value, fn);
        out.push(
          `${indent}sm_set_${safeMoveIdent(stmt.fieldName, '')}(&mut borrow_global_mut<${stateType}>(@0x1).sm_${safeMoveIdent(stmt.fieldName, '')}, ${keyExpr}, ${valExpr});`
        );
        return;
      }
      case 'StateMapRemove': {
        this.usesTable = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const keyExpr = this.lowerExpr(stmt.key, fn);
        out.push(
          `${indent}sm_remove_${safeMoveIdent(stmt.fieldName, '')}(&mut borrow_global_mut<${stateType}>(@0x1).sm_${safeMoveIdent(stmt.fieldName, '')}, ${keyExpr});`
        );
        return;
      }
      case 'CheckFail': {
        const cond = this.lowerExpr(stmt.condition, fn);
        const errConst = `E_${toMoveUpperSnake(stmt.errorName)}`;
        out.push(`${indent}assert!(${cond}, ${errConst});`);
        return;
      }
      case 'EmitEvent': {
        this.usesEvent = true;
        const evDef = this.contract?.events.find((e) => e.name === stmt.eventName);
        const evName = toMoveStructName(stmt.eventName);
        const args = stmt.args.map((a) => this.lowerExpr(a, fn));
        const pairs = (evDef?.fields || []).map(
          (f, idx) => `${safeMoveIdent(f.name, 'f_')}: ${args[idx] ?? this.defaultValue(f.type, stmt.span)}`
        );
        out.push(`${indent}event::emit(${evName} { ${pairs.join(', ')} });`);
        return;
      }
      case 'TokenDeposit': {
        this.usesCoin = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const amtExpr = this.lowerExpr(stmt.amount, fn);
        if (stmt.from.kind === 'LoadLocal' && this.activeSignerParamSlots.has(stmt.from.slot)) {
          const loc = fn.locals[stmt.from.slot];
          const signerVar = `l_${stmt.from.slot}_${safeMoveIdent(loc?.name ?? stmt.from.name, '')}`;
          out.push(`${indent}coin::transfer<AptosCoin>(${signerVar}, @0x1, ${amtExpr});`);
        } else {
          out.push(`${indent}assert!(${amtExpr} >= 0u64, E_INVALID_AMOUNT);`);
        }
        out.push(`${indent}borrow_global_mut<${stateType}>(@0x1)._escrow_balance = borrow_global<${stateType}>(@0x1)._escrow_balance + (${amtExpr});`);
        return;
      }
      case 'TokenTransfer': {
        this.usesCoin = true;
        const stateType = `${toMoveStructName(this.contract!.name)}State`;
        const toExpr = this.lowerExpr(stmt.to, fn);
        const amtExpr = this.lowerExpr(stmt.amount, fn);
        out.push(`${indent}let _tx_to: address = ${toExpr};`);
        out.push(`${indent}let _tx_amt: u64 = ${amtExpr};`);
        out.push(`${indent}assert!(borrow_global<${stateType}>(@0x1)._escrow_balance >= _tx_amt, E_INSUFFICIENT_BALANCE);`);
        out.push(`${indent}borrow_global_mut<${stateType}>(@0x1)._escrow_balance = borrow_global<${stateType}>(@0x1)._escrow_balance - _tx_amt;`);
        out.push(`${indent}// Escrow payout of _tx_amt to _tx_to (resource SignerCapability payout on Aptos);`);
        return;
      }
      case 'MapSetStmt':
        this.diag('E_MOVE_UNSUPPORTED_TYPE', 'Move target does not support MapSetStmt.', stmt.span.line, stmt.span.column);
        return;
      case 'ExprStmt': {
        const val = this.lowerExpr(stmt.expr, fn);
        if (val && val !== '()') {
          out.push(`${indent}${val};`);
        }
        return;
      }
      case 'If': {
        const cond = this.lowerExpr(stmt.condition, fn);
        out.push(`${indent}if (${cond}) {`);
        for (const s of stmt.thenBranch) this.lowerStmt(s, fn, indent + '    ', loopDepth, out);
        if (stmt.elseBranch.length > 0) {
          out.push(`${indent}} else {`);
          for (const s of stmt.elseBranch) this.lowerStmt(s, fn, indent + '    ', loopDepth, out);
        }
        out.push(`${indent}};`);
        return;
      }
      case 'While': {
        const cond = this.lowerExpr(stmt.condition, fn);
        out.push(`${indent}while (${cond}) {`);
        for (const s of stmt.body) this.lowerStmt(s, fn, indent + '    ', loopDepth + 1, out);
        out.push(`${indent}};`);
        return;
      }
      case 'Break':
        if (loopDepth <= 0) {
          this.diag('E_MOVE_INVALID_CONTROL_FLOW', '`break` outside loop.', stmt.span.line, stmt.span.column);
          return;
        }
        out.push(`${indent}break;`);
        return;
      case 'Continue':
        if (loopDepth <= 0) {
          this.diag('E_MOVE_INVALID_CONTROL_FLOW', '`continue` outside loop.', stmt.span.line, stmt.span.column);
          return;
        }
        out.push(`${indent}continue;`);
        return;
      case 'Return': {
        if (!stmt.value || stmt.value.kind === 'ConstVoid') {
          out.push(`${indent}return`);
        } else {
          const val = this.lowerExpr(stmt.value, fn);
          out.push(`${indent}return ${val}`);
        }
        return;
      }
      case 'Match': {
        const tmpVar = `l_${stmt.tempSlot}_${safeMoveIdent(fn.locals[stmt.tempSlot]?.name ?? 'match_tmp', '')}`;
        const subj = this.lowerExpr(stmt.subject, fn);
        out.push(`${indent}${tmpVar} = ${subj};`);
        let first = true;
        for (const arm of stmt.arms) {
          if (arm.pattern.kind === 'EnumVariant') {
            this.diag('E_MOVE_UNSUPPORTED_TYPE', 'Move match on enum variants is not supported.', arm.span.line, arm.span.column);
            continue;
          }
          if (arm.pattern.kind === 'Wildcard') {
            out.push(`${indent}${first ? '{' : '} else {'}`);
            first = false;
            for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', loopDepth, out);
            out.push(`${indent}};`);
            return;
          }
          const lit = arm.pattern;
          let cond: string;
          if (lit.litKind === 'i64') {
            const bi = BigInt(lit.value as any);
            if (bi < 0n) {
              this.diag('E_MOVE_UNSIGNED_VIOLATION', `Negative literal ${bi} in Move match rejected.`, arm.span.line, arm.span.column);
              cond = 'false';
            } else {
              cond = `${tmpVar} == ${bi.toString()}u64`;
            }
          } else if (lit.litKind === 'bool') {
            cond = `${tmpVar} == ${lit.value ? 'true' : 'false'}`;
          } else if (lit.litKind === 'str') {
            this.usesString = true;
            cond = `${tmpVar} == string::utf8(b${escapeMoveByteString(String(lit.value))})`;
          } else {
            this.diag('E_MOVE_UNSUPPORTED_FLOAT', 'Move match does not support f64 literals.', arm.span.line, arm.span.column);
            cond = 'false';
          }
          out.push(`${indent}${first ? 'if' : '} else if'} (${cond}) {`);
          first = false;
          for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', loopDepth, out);
        }
        if (!first) {
          out.push(`${indent}};`);
        }
        return;
      }
    }
  }

  public compile(): MoveBuildResult {
    for (const r of this.module.requires) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(r, d)) {
          this.diag(
            'E_MOVE_CAPABILITY_CONFLICT',
            `Capability '${r}' required by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    for (const p of this.module.provides) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(p, d)) {
          this.diag(
            'E_MOVE_CAPABILITY_CONFLICT',
            `Capability '${p}' provided by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    if (this.module.contracts && this.module.contracts.length > 1) {
      this.diag(
        'E_MOVE_MULTIPLE_CONTRACTS',
        `Move lowering supports one canonical contract per module (found ${this.module.contracts.length}).`
      );
    }

    const packageName = toMovePackageName(this.contract ? this.contract.name : this.module.moduleName);
    const moduleIdent = toMoveModuleIdent(this.contract ? this.contract.name : this.module.moduleName);

    if (this.module.globals.length > 0) {
      this.diag(
        'E_MOVE_UNSUPPORTED_GLOBAL_STATE',
        `Move target does not support module-level variables (${this.module.globals.map((g) => g.name).join(', ')}).`,
        this.module.globals[0].span.line,
        this.module.globals[0].span.column
      );
    }

    for (const en of this.module.enums) {
      if (en.name === 'Result') continue;
      this.diag(
        'E_MOVE_UNSUPPORTED_TYPE',
        `Move target (Aptos dialect) does not support custom enum '${en.name}'.`
      );
    }

    const bodyLines: string[] = [];

    for (const st of this.module.structs) {
      bodyLines.push(`    struct ${toMoveStructName(st.name)} has copy, drop, store {`);
      for (const f of st.fields) {
        bodyLines.push(`        ${safeMoveIdent(f.name, 'f_')}: ${this.mapType(f.type)},`);
      }
      bodyLines.push('    }');
      bodyLines.push('');
    }

    // Canonical contract errors, events, resource storage, StateMap helpers, and methods
    if (this.contract) {
      let nextErrCode = 1;
      bodyLines.push(`    const E_ALREADY_INITIALIZED: u64 = ${nextErrCode++};`);
      bodyLines.push(`    const E_NOT_INITIALIZED: u64 = ${nextErrCode++};`);
      bodyLines.push(`    const E_INVALID_AMOUNT: u64 = ${nextErrCode++};`);
      bodyLines.push(`    const E_INSUFFICIENT_BALANCE: u64 = ${nextErrCode++};`);
      for (const err of this.contract.errors) {
        bodyLines.push(`    const E_${toMoveUpperSnake(err.name)}: u64 = ${nextErrCode++};`);
      }
      bodyLines.push('');

      for (const ev of this.contract.events) {
        this.usesEvent = true;
        bodyLines.push(`    #[event]`);
        bodyLines.push(`    struct ${toMoveStructName(ev.name)} has drop, store {`);
        for (const f of ev.fields) {
          bodyLines.push(`        ${safeMoveIdent(f.name, 'f_')}: ${this.mapType(f.type, ev.span)},`);
        }
        bodyLines.push('    }');
        bodyLines.push('');
      }

      const stateStructName = `${toMoveStructName(this.contract.name)}State`;
      bodyLines.push(`    struct ${stateStructName} has key {`);
      bodyLines.push('        _initialized: bool,');
      bodyLines.push('        _escrow_balance: u64,');
      for (const sf of this.contract.stateFields) {
        if (sf.type.kind === 'state_map') {
          this.usesTable = true;
          if (sf.type.value.kind === 'state_map') {
            this.diag(
              'E_MOVE_UNSUPPORTED_STATEMAP',
              `Move Table lowering does not support nested StateMap '${sf.name}'.`,
              sf.span.line,
              sf.span.column
            );
            continue;
          }
          const kM = this.mapType(sf.type.key, sf.span);
          const vM = this.mapType(sf.type.value, sf.span);
          bodyLines.push(`        sm_${safeMoveIdent(sf.name, '')}: Table<${kM}, ${vM}>,`);
        } else {
          bodyLines.push(`        ${safeMoveIdent(sf.name, '')}: ${this.mapType(sf.type, sf.span)},`);
        }
      }
      bodyLines.push('    }');
      bodyLines.push('');

      // StateMap table helpers
      for (const sf of this.contract.stateFields) {
        if (sf.type.kind !== 'state_map' || sf.type.value.kind === 'state_map') continue;
        this.usesTable = true;
        const ident = safeMoveIdent(sf.name, '');
        const kM = this.mapType(sf.type.key, sf.span);
        const vM = this.mapType(sf.type.value, sf.span);
        const defVal = this.defaultValue(sf.type.value, sf.span);
        bodyLines.push(
          `    fun sm_get_${ident}(tbl: &Table<${kM}, ${vM}>, k: ${kM}): ${vM} {`,
          `        if (table::contains(tbl, k)) { *table::borrow(tbl, k) } else { ${defVal} }`,
          '    }',
          '',
          `    fun sm_set_${ident}(tbl: &mut Table<${kM}, ${vM}>, k: ${kM}, v: ${vM}) {`,
          `        if (table::contains(tbl, k)) { *table::borrow_mut(tbl, k) = v; } else { table::add(tbl, k, v); };`,
          '    }',
          '',
          `    fun sm_remove_${ident}(tbl: &mut Table<${kM}, ${vM}>, k: ${kM}) {`,
          `        if (table::contains(tbl, k)) { table::remove(tbl, k); };`,
          '    }',
          ''
        );
      }

      const hasContractInit = this.contract.methods.some((m) => m.role === 'init');
      if (!hasContractInit) {
        const dummyFn: MIRFunction = {
          name: '__init_module__',
          exported: false,
          isAsync: false,
          isEntry: false,
          isSynthetic: true,
          params: [],
          locals: [],
          returnType: { kind: 'void' },
          effects: [],
          body: [],
          span: { line: 1, column: 1, endLine: 1, endColumn: 1 },
        };
        bodyLines.push('    fun init_module(publisher: &signer) {');
        bodyLines.push(`        move_to(publisher, ${stateStructName} {`);
        bodyLines.push('            _initialized: true,');
        bodyLines.push('            _escrow_balance: 0u64,');
        for (const sf of this.contract.stateFields) {
          if (sf.type.kind === 'state_map') {
            bodyLines.push(`            sm_${safeMoveIdent(sf.name, '')}: table::new(),`);
          } else if (sf.defaultInit) {
            bodyLines.push(`            ${safeMoveIdent(sf.name, '')}: ${this.lowerExpr(sf.defaultInit, dummyFn)},`);
          } else {
            bodyLines.push(`            ${safeMoveIdent(sf.name, '')}: ${this.defaultValue(sf.type, sf.span)},`);
          }
        }
        bodyLines.push('        });');
        bodyLines.push('    }', '');
      }

      for (const m of this.contract.methods) {
        const signerSlotSet = new Set<number>();
        for (const p of m.params) {
          if (m.signerParams.includes(p.name) || p.type.kind === 'signer') {
            signerSlotSet.add(p.slot);
          }
        }
        this.activeSignerParamSlots = signerSlotSet;

        const fnName = safeMoveFnIdent(m.name);
        const isInit = m.role === 'init';
        const isView = m.role === 'view';
        const isEntry = m.role === 'entry';

        const sigParams = m.params.map((p) => {
          const pType = signerSlotSet.has(p.slot) ? '&signer' : this.mapType(p.type, p.span);
          return `l_${p.slot}_${safeMoveIdent(p.name, '')}: ${pType}`;
        });
        if (isInit && signerSlotSet.size === 0) {
          sigParams.unshift('publisher: &signer');
        }
        const retStr = m.returnType.kind === 'void' ? '' : `: ${this.mapType(m.returnType, m.span)}`;
        const acquiresClause = this.contract.stateFields.length > 0 || isInit || isEntry ? ` acquires ${stateStructName}` : '';

        if (isView) {
          bodyLines.push('    #[view]');
          bodyLines.push(`    public fun ${fnName}(${sigParams.join(', ')})${retStr}${acquiresClause} {`);
        } else if (isInit || isEntry) {
          const modVis = m.returnType.kind === 'void' ? 'public entry fun' : 'public fun';
          bodyLines.push(`    ${modVis} ${fnName}(${sigParams.join(', ')})${retStr}${acquiresClause} {`);
        } else {
          bodyLines.push(`    fun ${fnName}(${sigParams.join(', ')})${retStr}${acquiresClause} {`);
        }

        if (isInit) {
          const initSignerVar =
            signerSlotSet.size > 0
              ? (() => {
                  const firstSigner = m.params.find((p) => signerSlotSet.has(p.slot))!;
                  return `l_${firstSigner.slot}_${safeMoveIdent(firstSigner.name, '')}`;
                })()
              : 'publisher';
          bodyLines.push(`        assert!(!exists<${stateStructName}>(@0x1), E_ALREADY_INITIALIZED);`);
          bodyLines.push(`        move_to(${initSignerVar}, ${stateStructName} {`);
          bodyLines.push('            _initialized: false,');
          bodyLines.push('            _escrow_balance: 0u64,');
          for (const sf of this.contract.stateFields) {
            if (sf.type.kind === 'state_map') {
              bodyLines.push(`            sm_${safeMoveIdent(sf.name, '')}: table::new(),`);
            } else if (sf.defaultInit) {
              bodyLines.push(`            ${safeMoveIdent(sf.name, '')}: ${this.lowerExpr(sf.defaultInit, m)},`);
            } else {
              bodyLines.push(`            ${safeMoveIdent(sf.name, '')}: ${this.defaultValue(sf.type, sf.span)},`);
            }
          }
          bodyLines.push('        });');
        } else if ((isEntry || isView) && hasContractInit) {
          bodyLines.push(`        assert!(exists<${stateStructName}>(@0x1) && borrow_global<${stateStructName}>(@0x1)._initialized, E_NOT_INITIALIZED);`);
        }

        const paramSlots = new Set(m.params.map((p) => p.slot));
        for (const loc of m.locals) {
          if (paramSlots.has(loc.slot)) continue;
          const typeStr = this.mapType(loc.type, loc.span);
          const defVal = this.defaultValue(loc.type, loc.span);
          bodyLines.push(`        let l_${loc.slot}_${safeMoveIdent(loc.name, '')}: ${typeStr} = ${defVal};`);
        }

        for (const s of m.body) {
          this.lowerStmt(s, m, '        ', 0, bodyLines);
        }

        if (isInit) {
          bodyLines.push(`        borrow_global_mut<${stateStructName}>(@0x1)._initialized = true;`);
        }
        if (m.returnType.kind === 'void') {
          bodyLines.push('        ()');
        } else if (m.body.length === 0 || m.body[m.body.length - 1].kind !== 'Return') {
          bodyLines.push(`        ${this.defaultValue(m.returnType, m.span)}`);
        }
        bodyLines.push('    }', '');
        this.activeSignerParamSlots = new Set<number>();
      }
    }

    const entryName = this.module.entryFunction || 'main';
    for (const fn of this.module.functions) {
      if (fn.name === '__init__') continue;
      const fnName = fn.name === entryName ? entryName : safeMoveFnIdent(fn.name);
      const vis = fn.exported || fn.name === entryName ? 'public fun' : 'fun';
      const params = fn.params
        .map((p) => `l_${p.slot}_${safeMoveIdent(p.name, '')}: ${this.mapType(p.type, p.span)}`)
        .join(', ');
      const ret = fn.returnType.kind === 'void' ? '' : `: ${this.mapType(fn.returnType, fn.span)}`;

      bodyLines.push(`    ${vis} ${fnName}(${params})${ret} {`);
      const paramSlots = new Set(fn.params.map((p) => p.slot));
      for (const loc of fn.locals) {
        if (paramSlots.has(loc.slot)) continue;
        const typeStr = this.mapType(loc.type, loc.span);
        const defVal = this.defaultValue(loc.type, loc.span);
        bodyLines.push(`        let l_${loc.slot}_${safeMoveIdent(loc.name, '')}: ${typeStr} = ${defVal};`);
      }

      for (const s of fn.body) {
        this.lowerStmt(s, fn, '        ', 0, bodyLines);
      }

      if (fn.returnType.kind === 'void') {
        bodyLines.push('        ()');
      } else if (fn.body.length === 0 || fn.body[fn.body.length - 1].kind !== 'Return') {
        bodyLines.push(`        ${this.defaultValue(fn.returnType, fn.span)}`);
      }
      bodyLines.push('    }');
      bodyLines.push('');
    }

    // String concat helper if strings used
    if (this.usesString) {
      bodyLines.push(
        '    fun concat_strings(a: String, b: String): String {',
        '        let out = a;',
        '        string::append(&mut out, b);',
        '        out',
        '    }',
        ''
      );
    }
    if (this.needsU64ToStr) {
      bodyLines.push(
        '    fun u64_to_string(v: u64): String {',
        '        if (v == 0) return string::utf8(b"0");',
        '        let bytes = vector::empty<u8>();',
        '        let n = v;',
        '        while (n > 0) {',
        '            vector::push_back(&mut bytes, ((48 + (n % 10)) as u8));',
        '            n = n / 10;',
        '        };',
        '        vector::reverse(&mut bytes);',
        '        string::utf8(bytes)',
        '    }',
        ''
      );
    }
    if (this.needsBytesToHex) {
      bodyLines.push(
        '    fun bytes_to_hex(data: vector<u8>): String {',
        '        let hex = b"0123456789abcdef";',
        '        let out = vector::empty<u8>();',
        '        let i = 0u64;',
        '        let len = vector::length(&data);',
        '        while (i < len) {',
        '            let b = *vector::borrow(&data, i);',
        '            vector::push_back(&mut out, *vector::borrow(&hex, ((b >> 4) as u64)));',
        '            vector::push_back(&mut out, *vector::borrow(&hex, ((b & 15) as u64)));',
        '            i = i + 1;',
        '        };',
        '        string::utf8(out)',
        '    }',
        ''
      );
    }

    const headerLines: string[] = [
      `// Generated by Manifest Compiler v1.0 (target: move / Aptos Move dialect)`,
      `// Note: Manifest i64 is lowered strictly as unsigned u64 in Move.`,
      `module 0x1::${moduleIdent} {`,
    ];
    if (this.usesString) headerLines.push('    use std::string::{Self, String};');
    if (this.usesVector) headerLines.push('    use std::vector;');
    if (this.usesSigner) headerLines.push('    use std::signer;');
    if (this.usesTable) headerLines.push('    use aptos_std::table::{Self, Table};');
    if (this.usesEvent) headerLines.push('    use aptos_framework::event;');
    if (this.usesCoin) {
      headerLines.push('    use aptos_framework::coin;');
      headerLines.push('    use aptos_framework::aptos_coin::AptosCoin;');
    }
    if (this.usesDebug) headerLines.push('    use aptos_std::debug;');
    if (this.usesSha256) headerLines.push('    use std::hash;');
    headerLines.push('');

    const moveCode = [...headerLines, ...bodyLines, '}', ''].join('\n');
    const moveToml = [
      '[package]',
      `name = "${packageName}"`,
      'version = "0.1.0"',
      'upgrade_policy = "compatible"',
      '',
      '[addresses]',
      `${moduleIdent} = "0x1"`,
      '',
      '[dependencies]',
      'AptosFramework = { git = "https://github.com/aptos-labs/aptos-core.git", subdir = "aptos-move/framework/aptos-framework", rev = "mainnet" }',
      '',
    ].join('\n');

    const hasErrors = this.diagnostics.some((d) => d.severity === 'error');
    if (hasErrors) {
      return {
        success: false,
        packageName,
        moduleIdent,
        moveCode: '',
        moveToml: '',
        artifacts: [],
        diagnostics: this.diagnostics,
        compileStatus: 'COMPILE_FAILED',
        validationStatus: 'VALIDATION_FAILED',
        executionStatus: 'EXECUTION_FAILED',
      };
    }

    return {
      success: true,
      packageName,
      moduleIdent,
      moveCode,
      moveToml,
      artifacts: [
        { filename: `build/sources/${moduleIdent}.move`, mimeType: 'text/plain', isBinary: false, text: moveCode },
        { filename: 'build/Move.toml', mimeType: 'text/plain', isBinary: false, text: moveToml },
      ],
      diagnostics: this.diagnostics,
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
    };
  }
}

export function buildMoveTarget(module: MIRModule): MoveBuildResult {
  return new MoveLowering(module).compile();
}
