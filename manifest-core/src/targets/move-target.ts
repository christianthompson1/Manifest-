import { BinaryOp } from '../core/ast-v2.ts';
import { MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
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

function escapeMoveByteString(str: string): string {
  return JSON.stringify(str);
}

class MoveLowering {
  private readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly module: MIRModule;
  private usesString = false;
  private usesVector = false;
  private usesDebug = false;
  private usesSha256 = false;
  private needsU64ToStr = false;
  private needsBytesToHex = false;

  constructor(module: MIRModule) {
    this.module = module;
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
        return `l_${expr.slot}_${safeMoveIdent(local?.name ?? expr.name, '')}`;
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
    const packageName = toMovePackageName(this.module.moduleName);
    const moduleIdent = toMoveModuleIdent(this.module.moduleName);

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
