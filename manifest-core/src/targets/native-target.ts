import { MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import type { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

export interface NativeTargetResult {
  success: boolean;
  rustSource: string;
  binaryCompiled: boolean;
  binaryPath?: string;
  binarySizeBytes?: number;
  toolchainStatus: 'compiled-with-rustc' | 'requires-host-rustc';
  toolchainVersion?: string;
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
  diagnostics: SemanticDiagnostic[];
}

function sanitizeRustIdent(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, '_');
}

function assertNever(x: never, label: string): never {
  throw new Error(`Unhandled ${label}: ${JSON.stringify(x)}`);
}

class NativeLoweringContext {
  public readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly enumMap = new Map<string, MIRModule['enums'][number]>();
  private readonly fnReturns = new Map<string, SemanticType>();
  private tmpCounter = 0;

  constructor(public readonly mir: MIRModule) {
    for (const en of mir.enums) {
      this.enumMap.set(en.name, en);
    }
    for (const fn of mir.functions) {
      this.fnReturns.set(fn.name, this.resolveConcreteFnReturn(fn));
    }
  }

  public freshTmp(): string {
    return `__m_tmp_${this.tmpCounter++}`;
  }

  public addError(code: string, message: string, line = 1, column = 1, hint?: string): void {
    this.diagnostics.push({
      code,
      severity: 'error',
      message,
      line,
      column,
      hint,
    });
  }

  public resolveConcreteFnReturn(fn: MIRFunction): SemanticType {
    if (fn.returnType.kind !== 'any') return fn.returnType;
    for (const s of fn.body) {
      if (s.kind === 'Return' && s.value && s.value.type.kind !== 'any') {
        return s.value.type;
      }
    }
    return { kind: 'void' };
  }

  public mapRustType(t: SemanticType, spanLine = 1, spanCol = 1): string {
    switch (t.kind) {
      case 'i64':
        return 'i64';
      case 'f64':
        return 'f64';
      case 'bool':
        return 'bool';
      case 'str':
        return 'String';
      case 'void':
      case 'any':
        return '()';
      case 'array':
        return `Vec<${this.mapRustType(t.element, spanLine, spanCol)}>`;
      case 'map':
        return `std::collections::BTreeMap<String, ${this.mapRustType(t.value, spanLine, spanCol)}>`;
      case 'struct':
        return `M_${sanitizeRustIdent(t.name)}`;
      case 'enum':
        if (t.name === 'Result') {
          return 'Result<i64, String>';
        }
        return `M_${sanitizeRustIdent(t.name)}`;
      case 'result':
        return `Result<${this.mapRustType(t.ok, spanLine, spanCol)}, ${this.mapRustType(t.err, spanLine, spanCol)}>`;
      case 'address':
      case 'signer':
        return 'String';
      case 'state_map':
        return `std::collections::BTreeMap<String, ${this.mapRustType(t.value, spanLine, spanCol)}>`;
      case 'type_param':
        this.addError(
          'E_NATIVE_UNSUPPORTED_TYPE',
          `Unresolved generic type parameter '${t.name}' cannot be lowered directly to Rust`,
          spanLine,
          spanCol
        );
        return '()';
      default:
        this.addError(
          'E_NATIVE_UNSUPPORTED_TYPE',
          `Unsupported type '${formatSemanticType(t)}' in Native Rust target`,
          spanLine,
          spanCol
        );
        return '()';
    }
  }

  public defaultRustValue(t: SemanticType, spanLine = 1, spanCol = 1): string {
    switch (t.kind) {
      case 'i64':
        return '0i64';
      case 'f64':
        return '0.0f64';
      case 'bool':
        return 'false';
      case 'str':
        return 'String::new()';
      case 'array':
        return 'Vec::new()';
      case 'map':
        return 'std::collections::BTreeMap::new()';
      case 'struct':
        return `M_${sanitizeRustIdent(t.name)} { ${t.fields.map((f, i) => `f_${i}: ${this.defaultRustValue(f.type, spanLine, spanCol)}`).join(', ')} }`;
      case 'enum': {
        if (t.name === 'Result') return 'Ok(0i64)';
        const en = this.enumMap.get(t.name) || { name: t.name, variants: t.variants.map((v) => ({ name: v.name, tag: v.tag, payloadTypes: v.payload })) };
        const first = en.variants[0];
        if (!first) return '()';
        if (first.payloadTypes.length === 0) return `M_${sanitizeRustIdent(t.name)}::V_${first.tag}`;
        return `M_${sanitizeRustIdent(t.name)}::V_${first.tag}(${first.payloadTypes.map((pt) => this.defaultRustValue(pt, spanLine, spanCol)).join(', ')})`;
      }
      case 'result':
        return `Ok(${this.defaultRustValue(t.ok, spanLine, spanCol)})`;
      case 'address':
      case 'signer':
        return 'String::new()';
      case 'state_map':
        return 'std::collections::BTreeMap::new()';
      case 'void':
      case 'any':
        return '()';
      case 'type_param':
        return '()';
    }
  }

  public emitStmt(stmt: MIRStmt, indent: string, out: string[], fn: MIRFunction, fnRet: SemanticType): void {
    switch (stmt.kind) {
      case 'StoreLocal':
        out.push(`${indent}l_${stmt.slot} = ${this.emitExpr(stmt.value, fn)};`);
        break;
      case 'StoreGlobal':
        out.push(`${indent}let ${this.freshTmp()} = ${this.emitExpr(stmt.value, fn)};`);
        // Emit using dedicated temp variable name
        out.pop();
        {
          const tmp = this.freshTmp();
          out.push(`${indent}let ${tmp} = ${this.emitExpr(stmt.value, fn)};`);
          out.push(`${indent}M_G_${stmt.slot}.with(|__c| { *__c.borrow_mut() = Some(${tmp}); });`);
        }
        break;
      case 'ArraySet':
        out.push(`${indent}m_arr_set(&mut ${this.emitMutableTarget(stmt.array, fn)}, ${this.emitExpr(stmt.index, fn)}, ${this.emitExpr(stmt.value, fn)});`);
        break;
      case 'MapSetStmt':
        out.push(`${indent}${this.emitMutableTarget(stmt.map, fn)}.insert(format!("{}", ${this.emitExpr(stmt.key, fn)}), ${this.emitExpr(stmt.value, fn)});`);
        break;
      case 'FieldSet':
        out.push(`${indent}${this.emitMutableTarget(stmt.object, fn)}.f_${stmt.fieldIndex} = ${this.emitExpr(stmt.value, fn)};`);
        break;
      case 'ExprStmt':
        out.push(`${indent}let _ = ${this.emitExpr(stmt.expr, fn)};`);
        break;
      case 'If':
        out.push(`${indent}if ${this.emitExpr(stmt.condition, fn)} {`);
        for (const s of stmt.thenBranch) this.emitStmt(s, indent + '    ', out, fn, fnRet);
        if (stmt.elseBranch.length > 0) {
          out.push(`${indent}} else {`);
          for (const s of stmt.elseBranch) this.emitStmt(s, indent + '    ', out, fn, fnRet);
        }
        out.push(`${indent}}`);
        break;
      case 'While':
        out.push(`${indent}while ${this.emitExpr(stmt.condition, fn)} {`);
        for (const s of stmt.body) this.emitStmt(s, indent + '    ', out, fn, fnRet);
        out.push(`${indent}}`);
        break;
      case 'Break':
        out.push(`${indent}break;`);
        break;
      case 'Continue':
        out.push(`${indent}continue;`);
        break;
      case 'Return':
        if (stmt.value && fnRet.kind !== 'void' && fnRet.kind !== 'any') {
          out.push(`${indent}return ${this.emitExpr(stmt.value, fn)};`);
        } else {
          out.push(`${indent}return;`);
        }
        break;
      case 'Match': {
        out.push(`${indent}l_${stmt.tempSlot} = ${this.emitExpr(stmt.subject, fn)};`);
        stmt.arms.forEach((arm, idx) => {
          const kw = idx === 0 ? 'if' : 'else if';
          if (arm.pattern.kind === 'Wildcard') {
            out.push(`${indent}${idx === 0 ? '{' : 'else {'}`);
          } else if (arm.pattern.kind === 'Literal') {
            let lit = '';
            if (arm.pattern.litKind === 'i64') lit = `${arm.pattern.value}i64`;
            else if (arm.pattern.litKind === 'f64') lit = `${Number.isInteger(arm.pattern.value) ? `${arm.pattern.value}.0f64` : `${arm.pattern.value}f64`}`;
            else if (arm.pattern.litKind === 'bool') lit = arm.pattern.value ? 'true' : 'false';
            else lit = `String::from(${JSON.stringify(String(arm.pattern.value))})`;
            out.push(`${indent}${kw} l_${stmt.tempSlot} == ${lit} {`);
          } else {
            const enumIdent = arm.pattern.enumName === 'Result'
              ? (arm.pattern.variantTag === 0 ? 'Ok' : 'Err')
              : `M_${sanitizeRustIdent(arm.pattern.enumName)}::V_${arm.pattern.variantTag}`;
            const bindings = arm.pattern.bindingSlots.map((b) => `ref __bind_${b.slot}`).join(', ');
            const pat = arm.pattern.bindingSlots.length > 0 ? `${enumIdent}(${bindings})` : enumIdent;
            out.push(`${indent}${kw} let ${pat} = l_${stmt.tempSlot} {`);
            for (const b of arm.pattern.bindingSlots) {
              out.push(`${indent}    l_${b.slot} = __bind_${b.slot}.clone();`);
            }
          }
          for (const s of arm.body) this.emitStmt(s, indent + '    ', out, fn, fnRet);
          out.push(`${indent}}`);
        });
        break;
      }
      case 'ContractStateSet':
      case 'StateMapSet':
      case 'StateMapRemove':
      case 'EmitEvent':
      case 'CheckFail':
      case 'TokenDeposit':
      case 'TokenTransfer':
        this.addError(
          'E_NATIVE_UNSUPPORTED_CONTRACT',
          `Contract statement '${stmt.kind}' is not supported by the general-purpose Native executable target.`,
          stmt.span.line,
          stmt.span.column
        );
        break;
      default:
        assertNever(stmt, 'MIRStmt');
    }
  }

  private emitMutableTarget(expr: MIRExpr, _fn: MIRFunction): string {
    if (expr.kind === 'LoadLocal') return `l_${expr.slot}`;
    return this.emitExpr(expr, _fn);
  }

  public emitExpr(expr: MIRExpr, fn: MIRFunction): string {
    switch (expr.kind) {
      case 'ConstInt':
        return `${expr.value}i64`;
      case 'ConstFloat':
        return Number.isInteger(expr.value) ? `${expr.value}.0f64` : `${expr.value}f64`;
      case 'ConstBool':
        return expr.value ? 'true' : 'false';
      case 'ConstStr':
        return `String::from(${JSON.stringify(expr.value)})`;
      case 'ConstVoid':
        return '()';
      case 'LoadLocal':
        return `l_${expr.slot}.clone()`;
      case 'LoadGlobal':
        return `M_G_${expr.slot}.with(|__c| __c.borrow().clone().expect(${JSON.stringify(`Manifest trap: uninitialized module variable '${expr.name}'`)}))`;
      case 'Unary':
        if (expr.op === '-' && expr.operand.type.kind === 'i64') {
          return `(${this.emitExpr(expr.operand, fn)}).checked_neg().expect("Manifest trap: checked i64 negation overflow")`;
        }
        return `(${expr.op}(${this.emitExpr(expr.operand, fn)}))`;
      case 'Cast':
        if (expr.castKind === 'i64_to_f64') return `((${this.emitExpr(expr.operand, fn)}) as f64)`;
        if (expr.castKind === 'f64_to_i64') return `m_f64_to_i64(${this.emitExpr(expr.operand, fn)})`;
        return `m_fmt(&(${this.emitExpr(expr.operand, fn)}))`;
      case 'Binary': {
        const l = this.emitExpr(expr.left, fn);
        const r = this.emitExpr(expr.right, fn);
        if (
          expr.op === '+' &&
          (expr.type.kind === 'str' || expr.left.type.kind === 'str' || expr.right.type.kind === 'str')
        ) {
          return `format!("{}{}", ${l}, ${r})`;
        }
        if (expr.left.type.kind === 'i64' && expr.right.type.kind === 'i64') {
          if (expr.op === '+') return `m_add_i64(${l}, ${r})`;
          if (expr.op === '-') return `m_sub_i64(${l}, ${r})`;
          if (expr.op === '*') return `m_mul_i64(${l}, ${r})`;
          if (expr.op === '/') return `m_div_i64(${l}, ${r})`;
          if (expr.op === '%') return `m_mod_i64(${l}, ${r})`;
        }
        if (expr.left.type.kind === 'f64' && expr.op === '/') {
          return `m_div_f64(${l}, ${r})`;
        }
        return `(${l} ${expr.op} ${r})`;
      }
      case 'CallFunction':
        return `m_fn_${sanitizeRustIdent(expr.callee)}(${expr.args.map((a) => this.emitExpr(a, fn)).join(', ')})`;
      case 'CallIntrinsic':
        return this.emitIntrinsic(expr, fn);
      case 'ArrayNew':
        return `vec![${expr.elements.map((e) => this.emitExpr(e, fn)).join(', ')}]`;
      case 'ArrayGet':
        return `m_arr_get(&${this.emitExpr(expr.array, fn)}, ${this.emitExpr(expr.index, fn)})`;
      case 'ArrayLen':
        if (expr.target.type.kind === 'str') {
          return `(${this.emitExpr(expr.target, fn)}.chars().count() as i64)`;
        }
        return `(${this.emitExpr(expr.target, fn)}.len() as i64)`;
      case 'ArrayPush':
        return `${this.emitMutableTarget(expr.array, fn)}.push(${this.emitExpr(expr.value, fn)})`;
      case 'MapNew':
        if (expr.entries.length === 0) {
          return 'std::collections::BTreeMap::new()';
        }
        return `{ let mut __m = std::collections::BTreeMap::new(); ${expr.entries.map((e) => `__m.insert(format!("{}", ${this.emitExpr(e.key, fn)}), ${this.emitExpr(e.value, fn)});`).join(' ')} __m }`;
      case 'MapGet':
        return `m_map_get(&${this.emitExpr(expr.map, fn)}, &format!("{}", ${this.emitExpr(expr.key, fn)}))`;
      case 'MapSet':
        return `{ let _ = ${this.emitMutableTarget(expr.map, fn)}.insert(format!("{}", ${this.emitExpr(expr.key, fn)}), ${this.emitExpr(expr.value, fn)}); () }`;
      case 'MapHas':
        return `${this.emitExpr(expr.map, fn)}.contains_key(&format!("{}", ${this.emitExpr(expr.key, fn)}))`;
      case 'StructNew':
        return `M_${sanitizeRustIdent(expr.structName)} { ${expr.fields.map((f, i) => `f_${i}: ${this.emitExpr(f, fn)}`).join(', ')} }`;
      case 'FieldGet':
        return `${this.emitExpr(expr.object, fn)}.f_${expr.fieldIndex}.clone()`;
      case 'EnumNew':
        if (expr.enumName === 'Result') {
          const variant = expr.variantTag === 0 ? 'Ok' : 'Err';
          return `${variant}(${expr.args.map((a) => this.emitExpr(a, fn)).join(', ')})`;
        }
        if (expr.args.length === 0) {
          return `M_${sanitizeRustIdent(expr.enumName)}::V_${expr.variantTag}`;
        }
        return `M_${sanitizeRustIdent(expr.enumName)}::V_${expr.variantTag}(${expr.args.map((a) => this.emitExpr(a, fn)).join(', ')})`;
      case 'TryPropagate': {
        const retT = this.fnReturns.get(fn.name) || fn.returnType;
        if (retT.kind === 'result' || (retT.kind === 'enum' && retT.name === 'Result')) {
          return `(${this.emitExpr(expr.operand, fn)}?)`;
        }
        return `(${this.emitExpr(expr.operand, fn)}).unwrap_or_else(|e| panic!("Manifest trap: Result::Err propagated: {:?}", e))`;
      }
      case 'ContractStateGet':
      case 'StateMapGet':
      case 'StateMapContains':
        this.addError(
          'E_NATIVE_UNSUPPORTED_CONTRACT',
          `Contract expression '${expr.kind}' is not supported by the general-purpose Native executable target.`,
          expr.span.line,
          expr.span.column
        );
        return '()';
      default:
        assertNever(expr, 'MIRExpr');
    }
  }

  private emitIntrinsic(expr: Extract<MIRExpr, { kind: 'CallIntrinsic' }>, fn: MIRFunction): string {
    const cap = expr.capability;
    if (cap && cap !== 'pure' && cap !== 'none') {
      if (this.mir.denies.some((d) => capabilityCovers(d, cap))) {
        this.addError(
          'E_NATIVE_CAPABILITY_DENIED',
          `Capability '${cap}' required by '${expr.symbol}' is explicitly denied by module '${this.mir.moduleName}'.`,
          expr.span.line,
          expr.span.column
        );
      } else {
        const implicitConsole = cap === 'console' && this.mir.requires.length === 0;
        const explicitlyRequired = this.mir.requires.some((r) => capabilityCovers(r, cap));
        if (!implicitConsole && !explicitlyRequired) {
          this.addError(
            'E_NATIVE_CAPABILITY_REQUIRED',
            `Capability '${cap}' required by '${expr.symbol}' is not declared in module requires.`,
            expr.span.line,
            expr.span.column,
            `Declare 'requires [${cap}];' (provides does not grant capabilities).`
          );
        }
      }
    }
    const capCheck = cap && cap !== 'pure' && cap !== 'none'
      ? `m_require_cap(${JSON.stringify(cap)}, ${JSON.stringify(expr.symbol)}); `
      : '';

    const a = (idx: number) => this.emitExpr(expr.args[idx], fn);

    switch (expr.symbol) {
      case 'console.print': {
        if (expr.args.length === 0) return `{ ${capCheck}println!(); }`;
        const parts = expr.args.map((_, i) => `{}`).join(' ');
        const argsStr = expr.args.map((arg) => `m_fmt(&(${this.emitExpr(arg, fn)}))`).join(', ');
        return `{ ${capCheck}println!("${parts}", ${argsStr}); }`;
      }
      case 'std::conv::to_str':
        return `m_fmt(&(${a(0)}))`;
      case 'std::conv::to_f64':
        return `((${a(0)}) as f64)`;
      case 'std::conv::to_i64':
        return `m_f64_to_i64(${a(0)})`;
      case 'std::math::sqrt':
        return `(${a(0)}).sqrt()`;
      case 'std::math::abs':
        return `(${a(0)}).checked_abs().expect("Manifest trap: checked i64 abs overflow")`;
      case 'std::math::abs_f64':
        return `(${a(0)}).abs()`;
      case 'std::math::min':
        return `std::cmp::min(${a(0)}, ${a(1)})`;
      case 'std::math::max':
        return `std::cmp::max(${a(0)}, ${a(1)})`;
      case 'std::str::len':
        return `((${a(0)}).chars().count() as i64)`;
      case 'std::str::upper':
        return `(${a(0)}).to_uppercase()`;
      case 'std::str::lower':
        return `(${a(0)}).to_lowercase()`;
      case 'std::str::trim':
        return `(${a(0)}).trim().to_string()`;
      case 'std::str::contains':
        return `(${a(0)}).contains(&(${a(1)}))`;
      case 'crypto.hash':
      case 'std::crypto::sha256':
      case 'std::crypto::hash':
        return `{ ${capCheck}m_sha256(&(${a(0)})) }`;
      case 'time.now':
        return `{ ${capCheck}(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64) }`;
      case 'fs.read_text':
        return `{ ${capCheck}std::fs::read_to_string(&(${a(0)})).expect("Manifest trap: fs.read_text failed") }`;
      case 'fs.write_text':
        return `{ ${capCheck}std::fs::write(&(${a(0)}), &(${a(1)})).is_ok() }`;
      case 'fs.exists':
        return `{ ${capCheck}std::path::Path::new(&(${a(0)})).exists() }`;
      case 'net.get':
      case 'db.query':
        this.addError(
          'E_NATIVE_UNSUPPORTED_INTRINSIC',
          `Host intrinsic '${expr.symbol}' requires an external runtime library and is not available in dependency-free standalone Native Rust binaries`,
          expr.span.line,
          expr.span.column,
          'Use Manifest VM (.mbc) or implement an explicit host adapter.'
        );
        return 'String::new()';
      default:
        this.addError(
          'E_NATIVE_UNSUPPORTED_INTRINSIC',
          `Unknown or unsupported intrinsic '${expr.symbol}' in Native Rust target`,
          expr.span.line,
          expr.span.column
        );
        return '()';
    }
  }
}

/**
 * Generates standalone, zero-dependency, memory-safe Rust source from `MIRModule`
 * and collects explicit diagnostics for any unsupported constructs (no silent fallbacks).
 */
export function emitStandaloneRustSourceWithDiagnostics(mir: MIRModule): {
  rustSource: string;
  diagnostics: SemanticDiagnostic[];
} {
  const ctx = new NativeLoweringContext(mir);
  if (mir.contracts && mir.contracts.length > 0) {
    ctx.addError(
      'E_NATIVE_UNSUPPORTED_CONTRACT',
      `Contract '${mir.contracts[0].name}' cannot be compiled to the general-purpose Native executable target.`,
      mir.contracts[0].span.line,
      mir.contracts[0].span.column,
      'Compile stateful contracts with MVM (.mbc), Solana (SBF), EVM Solidity, Move, or TON Tact.'
    );
  }
  for (const r of mir.requires) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(r, d)) {
        ctx.addError(
          'E_NATIVE_CAPABILITY_CONFLICT',
          `Capability '${r}' required by module '${mir.moduleName}' conflicts with denied '${d}'.`
        );
      }
    }
  }
  for (const p of mir.provides) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(p, d)) {
        ctx.addError(
          'E_NATIVE_CAPABILITY_CONFLICT',
          `Capability '${p}' provided by module '${mir.moduleName}' conflicts with denied '${d}'.`
        );
      }
    }
  }
  const lines: string[] = [];
  lines.push(`#![allow(non_snake_case, non_camel_case_types, unused_variables, unused_mut, dead_code)]`);
  lines.push(`// Generated by Manifest v1.0 Native Backend (MIR -> Standalone Safe Rust)`);
  lines.push(`// Module: ${mir.moduleName}`);
  lines.push(`// Capabilities Required: [${mir.requires.join(', ')}]`);
  lines.push(`// Capabilities Provided (metadata only): [${mir.provides.join(', ')}]`);
  lines.push(``);
  lines.push(`const M_REQUIRES: &[&str] = &[${mir.requires.map((r) => JSON.stringify(r)).join(', ')}];`);
  lines.push(`const M_PROVIDES: &[&str] = &[${mir.provides.map((p) => JSON.stringify(p)).join(', ')}];`);
  lines.push(`const M_DENIES: &[&str] = &[${mir.denies.map((d) => JSON.stringify(d)).join(', ')}];`);
  lines.push(`fn m_require_cap(cap: &str, op: &str) {`);
  lines.push(`    if cap == "pure" || cap == "none" { return; }`);
  lines.push(`    for d in M_DENIES { if cap == *d || cap.starts_with(&format!("{}.", d)) { panic!("CapabilityDenied: '{}' explicitly denied ({})", cap, op); } }`);
  lines.push(`    if cap == "console" && M_REQUIRES.is_empty() { return; }`);
  lines.push(`    if !M_REQUIRES.iter().any(|r| cap == *r || cap.starts_with(&format!("{}.", r))) { panic!("CapabilityDenied: '{}' not declared ({})", cap, op); }`);
  lines.push(`}`);
  lines.push(`fn m_fmt<T: std::fmt::Debug>(v: &T) -> String { format!("{:?}", v) }`);
  lines.push(`#[inline] fn m_add_i64(a: i64, b: i64) -> i64 { a.checked_add(b).expect("Manifest trap: checked i64 add overflow") }`);
  lines.push(`#[inline] fn m_sub_i64(a: i64, b: i64) -> i64 { a.checked_sub(b).expect("Manifest trap: checked i64 sub overflow") }`);
  lines.push(`#[inline] fn m_mul_i64(a: i64, b: i64) -> i64 { a.checked_mul(b).expect("Manifest trap: checked i64 mul overflow") }`);
  lines.push(`#[inline] fn m_div_i64(a: i64, b: i64) -> i64 { if b == 0 { panic!("Manifest trap: division by zero"); } a.checked_div(b).expect("Manifest trap: checked i64 div overflow") }`);
  lines.push(`#[inline] fn m_mod_i64(a: i64, b: i64) -> i64 { if b == 0 { panic!("Manifest trap: remainder by zero"); } a.checked_rem(b).expect("Manifest trap: checked i64 rem overflow") }`);
  lines.push(`#[inline] fn m_div_f64(a: f64, b: f64) -> f64 { if b == 0.0 { panic!("Manifest trap: float division by zero"); } a / b }`);
  lines.push(`#[inline] fn m_f64_to_i64(n: f64) -> i64 {`);
  lines.push(`    if !n.is_finite() { panic!("Manifest trap: numeric conversion trap for non-finite f64"); }`);
  lines.push(`    let t = n.trunc();`);
  lines.push(`    if t < -9223372036854775808.0 || t >= 9223372036854775808.0 { panic!("Manifest trap: f64 out of i64 range"); }`);
  lines.push(`    if t == 0.0 { 0 } else { t as i64 }`);
  lines.push(`}`);
  lines.push(`fn m_arr_get<T: Clone>(arr: &[T], idx: i64) -> T {`);
  lines.push(`    if idx < 0 || (idx as usize) >= arr.len() { panic!("Manifest trap: ArrayOutOfBounds index {}", idx); }`);
  lines.push(`    arr[idx as usize].clone()`);
  lines.push(`}`);
  lines.push(`fn m_arr_set<T>(arr: &mut Vec<T>, idx: i64, val: T) {`);
  lines.push(`    if idx < 0 || (idx as usize) >= arr.len() { panic!("Manifest trap: ArrayOutOfBounds index {}", idx); }`);
  lines.push(`    arr[idx as usize] = val;`);
  lines.push(`}`);
  lines.push(`fn m_map_get<V: Clone>(map: &std::collections::BTreeMap<String, V>, key: &str) -> V {`);
  lines.push(`    map.get(key).cloned().unwrap_or_else(|| panic!("Manifest trap: KeyNotFound '{}'", key))`);
  lines.push(`}`);
  lines.push(`fn m_sha256(input: &str) -> String {`);
  lines.push(`    const K: [u32; 64] = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];`);
  lines.push(`    let mut h: [u32; 8] = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];`);
  lines.push(`    let bytes = input.as_bytes();`);
  lines.push(`    let bit_len = (bytes.len() as u64).wrapping_mul(8);`);
  lines.push(`    let mut msg = Vec::with_capacity(bytes.len() + 72);`);
  lines.push(`    msg.extend_from_slice(bytes); msg.push(0x80);`);
  lines.push(`    while msg.len() % 64 != 56 { msg.push(0); }`);
  lines.push(`    msg.extend_from_slice(&bit_len.to_be_bytes());`);
  lines.push(`    for chunk in msg.chunks_exact(64) {`);
  lines.push(`        let mut w = [0u32; 64];`);
  lines.push(`        for i in 0..16 { w[i] = u32::from_be_bytes([chunk[i*4],chunk[i*4+1],chunk[i*4+2],chunk[i*4+3]]); }`);
  lines.push(`        for i in 16..64 {`);
  lines.push(`            let s0 = w[i-15].rotate_right(7) ^ w[i-15].rotate_right(18) ^ (w[i-15] >> 3);`);
  lines.push(`            let s1 = w[i-2].rotate_right(17) ^ w[i-2].rotate_right(19) ^ (w[i-2] >> 10);`);
  lines.push(`            w[i] = w[i-16].wrapping_add(s0).wrapping_add(w[i-7]).wrapping_add(s1);`);
  lines.push(`        }`);
  lines.push(`        let [mut a,mut b,mut c,mut d,mut e,mut f,mut g,mut hh] = h;`);
  lines.push(`        for i in 0..64 {`);
  lines.push(`            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);`);
  lines.push(`            let ch = (e & f) ^ ((!e) & g);`);
  lines.push(`            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);`);
  lines.push(`            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);`);
  lines.push(`            let maj = (a & b) ^ (a & c) ^ (b & c);`);
  lines.push(`            let t2 = s0.wrapping_add(maj);`);
  lines.push(`            hh = g; g = f; f = e; e = d.wrapping_add(t1); d = c; c = b; b = a; a = t1.wrapping_add(t2);`);
  lines.push(`        }`);
  lines.push(`        for (dst, v) in h.iter_mut().zip([a,b,c,d,e,f,g,hh]) { *dst = dst.wrapping_add(v); }`);
  lines.push(`    }`);
  lines.push(`    let mut out = String::with_capacity(64);`);
  lines.push(`    for word in h { out.push_str(&format!("{:08x}", word)); }`);
  lines.push(`    out`);
  lines.push(`}`);
  lines.push(``);

  for (const st of mir.structs) {
    lines.push(`#[derive(Clone, Debug, PartialEq)]`);
    lines.push(`struct M_${sanitizeRustIdent(st.name)} {`);
    st.fields.forEach((f, idx) => {
      lines.push(`    f_${idx}: ${ctx.mapRustType(f.type)}, // ${f.name}`);
    });
    lines.push(`}`);
    lines.push(``);
  }

  for (const en of mir.enums) {
    if (en.name === 'Result') continue;
    lines.push(`#[derive(Clone, Debug, PartialEq)]`);
    lines.push(`enum M_${sanitizeRustIdent(en.name)} {`);
    for (const v of en.variants) {
      if (v.payloadTypes.length === 0) {
        lines.push(`    V_${v.tag}, // ${v.name}`);
      } else {
        lines.push(`    V_${v.tag}(${v.payloadTypes.map((pt) => ctx.mapRustType(pt)).join(', ')}), // ${v.name}`);
      }
    }
    lines.push(`}`);
    lines.push(``);
  }

  if (mir.globals.length > 0) {
    lines.push(`std::thread_local! {`);
    for (const g of mir.globals) {
      lines.push(
        `    static M_G_${g.slot}: std::cell::RefCell<Option<${ctx.mapRustType(g.type, g.span.line, g.span.column)}>> = std::cell::RefCell::new(None); // ${g.name}`
      );
    }
    lines.push(`}`);
    lines.push(``);
  }

  for (const fn of mir.functions) {
    if (fn.name === '__init__' && mir.globals.length === 0) continue;
    const params = fn.params
      .map((p) => `mut l_${p.slot}: ${ctx.mapRustType(p.type, p.span.line, p.span.column)}`)
      .join(', ');
    const concreteRet = ctx.resolveConcreteFnReturn(fn);
    const retType = ctx.mapRustType(concreteRet, fn.span.line, fn.span.column);
    lines.push(`fn m_fn_${sanitizeRustIdent(fn.name)}(${params}) -> ${retType} {`);
    for (let i = fn.params.length; i < fn.locals.length; i++) {
      const loc = fn.locals[i];
      const defaultInit = ctx.defaultRustValue(loc.type, loc.span.line, loc.span.column);
      lines.push(`    let mut l_${loc.slot}: ${ctx.mapRustType(loc.type, loc.span.line, loc.span.column)} = ${defaultInit};`);
    }
    for (const s of fn.body) {
      ctx.emitStmt(s, '    ', lines, fn, concreteRet);
    }
    if (retType !== '()') {
      lines.push(`    ${ctx.defaultRustValue(concreteRet, fn.span.line, fn.span.column)}`);
    }
    lines.push(`}`);
    lines.push(``);
  }

  const hasInitFn = mir.functions.some((f) => f.name === '__init__' && mir.globals.length > 0);
  const entryFn =
    mir.functions.find((f) => f.name === mir.entryFunction) ||
    mir.functions.find((f) => f.name === 'main');
  lines.push(`fn main() {`);
  if (hasInitFn && entryFn?.name !== '__init__') {
    lines.push(`    m_fn___init__();`);
  }
  if (entryFn) {
    const entryRet = ctx.resolveConcreteFnReturn(entryFn);
    if (entryRet.kind === 'void' || entryRet.kind === 'any') {
      lines.push(`    m_fn_${sanitizeRustIdent(entryFn.name)}();`);
    } else {
      lines.push(`    let __res = m_fn_${sanitizeRustIdent(entryFn.name)}();`);
      lines.push(`    println!("{:?}", __res);`);
    }
  }
  lines.push(`}`);

  return {
    rustSource: lines.join('\n'),
    diagnostics: ctx.diagnostics,
  };
}

export function emitStandaloneRustSource(mir: MIRModule): string {
  return emitStandaloneRustSourceWithDiagnostics(mir).rustSource;
}

/**
 * Browser-safe builder: emits standalone Rust codegen and reports honest toolchain status
 * without claiming machine binary compilation succeeded.
 */
export function buildNativeTargetSourceOnly(mir: MIRModule): NativeTargetResult {
  const lowered = emitStandaloneRustSourceWithDiagnostics(mir);
  const hasErr = lowered.diagnostics.some((d) => d.severity === 'error');
  if (hasErr) {
    return {
      success: false,
      rustSource: '',
      binaryCompiled: false,
      toolchainStatus: 'requires-host-rustc',
      compileStatus: 'COMPILE_FAILED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
      diagnostics: lowered.diagnostics,
    };
  }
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
        code: 'I_NATIVE_REQUIRES_HOST_RUSTC',
        severity: 'info',
        message:
          'Standalone Rust source generated. Compiling and executing a native binary requires `rustc` on the host PATH.',
        line: 1,
        column: 1,
      },
    ],
  };
}
