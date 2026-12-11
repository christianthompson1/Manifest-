import { BinaryOp } from '../core/ast-v2.ts';
import { ContractMIR, MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { CompilerTargetArtifact } from './target-registry.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

export interface TonContractMethodMeta {
  name: string;
  role: 'init' | 'entry' | 'view' | 'helper';
  isPayable: boolean;
  messageName?: string;
  getterName?: string;
  params: Array<{ name: string; fieldName: string; type: SemanticType; isSigner: boolean }>;
  returnType: SemanticType;
}

export interface TonTactBuildResult {
  success: boolean;
  contractName: string;
  entryFunctionName: string;
  entryReturnKind: SemanticType['kind'];
  hasMutableGlobals: boolean;
  isCanonicalContract?: boolean;
  contractMethods?: Record<string, TonContractMethodMeta>;
  eventMessageMap?: Record<string, string>;
  tactCode: string;
  tactConfigJson: string;
  artifacts: CompilerTargetArtifact[];
  diagnostics: SemanticDiagnostic[];
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
}

const TACT_RESERVED = new Set<string>([
  'abstract', 'as', 'bool', 'catch', 'const', 'contract', 'do', 'else', 'extends',
  'false', 'fun', 'get', 'if', 'implements', 'import', 'in', 'init', 'initOf',
  'inline', 'int', 'let', 'map', 'message', 'mutates', 'null', 'override',
  'primitive', 'receive', 'repeat', 'return', 'self', 'struct', 'trait', 'true',
  'try', 'until', 'virtual', 'while', 'with',
]);

function toTactContractName(moduleName: string): string {
  const cleaned = moduleName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  const base = cleaned || 'ManifestTonContract';
  return /^[0-9]/.test(base) ? `T${base}` : base;
}

function toTactStructName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, '_');
  const first = clean.charAt(0).toUpperCase() + clean.slice(1);
  return /^[0-9]/.test(first) ? `S_${first}` : first || 'ManifestStruct';
}

function safeTactIdent(raw: string, prefix = '_m_'): string {
  let clean = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean || /^[0-9]/.test(clean)) clean = `${prefix}${clean}`;
  if (TACT_RESERVED.has(clean.toLowerCase())) clean = `${prefix}${clean}`;
  return clean;
}

class TactLowering {
  private readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly module: MIRModule;
  private readonly contract: ContractMIR | null;
  private readonly hasGlobals: boolean;
  private usesCheckedMath = false;
  private usesCheckedDiv = false;
  private usesStrConcat = false;
  private usesSha256 = false;
  private usesAbs = false;
  private usesMinMax = false;

  constructor(module: MIRModule) {
    this.module = module;
    this.contract = module.contracts && module.contracts.length > 0 ? module.contracts[0] : null;
    this.hasGlobals = module.globals.length > 0 || this.contract !== null;
  }

  private diag(code: string, message: string, line = 1, column = 1) {
    this.diagnostics.push({ code, severity: 'error', message, line, column });
  }

  private mapType(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return 'Int';
      case 'bool':
        return 'Bool';
      case 'str':
        return 'String';
      case 'address':
      case 'signer':
        return 'Address';
      case 'struct':
        return toTactStructName(t.name);
      case 'f64':
        this.diag(
          'E_TACT_UNSUPPORTED_FLOAT',
          'TON Tact does not support IEEE-754 floating-point (f64) types.',
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'Int';
      case 'array':
        this.diag(
          'E_TACT_UNSUPPORTED_TYPE',
          `TON Tact v1.6 does not support dynamic Array<${formatSemanticType(t.element)}> values.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'Int';
      case 'map':
        this.diag(
          'E_TACT_UNSUPPORTED_TYPE',
          'TON Tact does not support dynamic local Map expressions or returns.',
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'Int';
      case 'void':
        return 'void';
      default:
        this.diag(
          'E_TACT_UNSUPPORTED_TYPE',
          `TON Tact does not support type '${formatSemanticType(t)}'.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'Int';
    }
  }

  private mapFieldSerializedType(t: SemanticType, span?: { line: number; column: number }): string {
    if (t.kind === 'i64') return 'Int as int64';
    return this.mapType(t, span);
  }

  private mapStateMapKeyType(t: SemanticType, fieldName: string, span?: { line: number; column: number }): string {
    if (t.kind === 'i64') return 'Int as int64';
    if (t.kind === 'address' || t.kind === 'signer') return 'Address';
    if (t.kind === 'str') {
      this.diag(
        'E_TACT_UNSUPPORTED_STATEMAP_KEY',
        `StateMap '${fieldName}' uses 'str' keys, which TON Tact maps do not support (only i64 and Address keys are supported by Tact).`,
        span?.line ?? 1,
        span?.column ?? 1
      );
      return 'Int as int64';
    }
    this.diag(
      'E_TACT_UNSUPPORTED_STATEMAP_KEY',
      `StateMap '${fieldName}' key type '${formatSemanticType(t)}' is not supported in TON Tact maps.`,
      span?.line ?? 1,
      span?.column ?? 1
    );
    return 'Int as int64';
  }

  private mapStateMapValueType(t: SemanticType, fieldName: string, span?: { line: number; column: number }): string {
    if (t.kind === 'i64') return 'Int as int64';
    if (t.kind === 'bool') return 'Bool';
    if (t.kind === 'address' || t.kind === 'signer') return 'Address';
    if (t.kind === 'struct') return toTactStructName(t.name);
    this.diag(
      'E_TACT_UNSUPPORTED_STATEMAP_VALUE',
      `StateMap '${fieldName}' value type '${formatSemanticType(t)}' is not supported in TON Tact maps.`,
      span?.line ?? 1,
      span?.column ?? 1
    );
    return 'Int as int64';
  }

  private defaultValue(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return '0';
      case 'bool':
        return 'false';
      case 'str':
        return '""';
      case 'address':
      case 'signer':
        return 'newAddress(0, 0)';
      case 'struct': {
        const def = this.module.structs.find((s) => s.name === t.name);
        const sName = toTactStructName(t.name);
        if (!def) return `${sName}{}`;
        return `${sName}{${def.fields.map((f) => `${safeTactIdent(f.name, 'f_')}: ${this.defaultValue(f.type, span)}`).join(', ')}}`;
      }
      default:
        return '0';
    }
  }

  private lowerExpr(expr: MIRExpr, fn: MIRFunction, insideContract: boolean): string {
    switch (expr.kind) {
      case 'ConstInt': {
        const val = BigInt(expr.value);
        return val.toString();
      }
      case 'ConstFloat':
        this.diag(
          'E_TACT_UNSUPPORTED_FLOAT',
          'TON Tact does not support floating-point literals.',
          expr.span.line,
          expr.span.column
        );
        return '0';
      case 'ConstBool':
        return expr.value ? 'true' : 'false';
      case 'ConstStr':
        return JSON.stringify(expr.value);
      case 'ConstVoid':
        return '';
      case 'LoadLocal': {
        const local = fn.locals[expr.slot];
        return `l_${expr.slot}_${safeTactIdent(local?.name ?? expr.name, '')}`;
      }
      case 'LoadGlobal': {
        const glob = this.module.globals.find((g) => g.slot === expr.slot);
        return `self._g_${expr.slot}_${safeTactIdent(glob?.name ?? expr.name, '')}`;
      }
      case 'Unary': {
        const inner = this.lowerExpr(expr.operand, fn, insideContract);
        if (expr.op === '-') {
          if (expr.type.kind !== 'i64') {
            this.diag('E_TACT_UNSUPPORTED_FLOAT', 'Tact unary negation requires Int.', expr.span.line, expr.span.column);
          }
          this.usesCheckedMath = true;
          return `_m_chk_i64(-(${inner}))`;
        }
        return `(!(${inner}))`;
      }
      case 'Binary': {
        if (expr.type.kind === 'f64' || expr.left.type.kind === 'f64' || expr.right.type.kind === 'f64') {
          this.diag(
            'E_TACT_UNSUPPORTED_FLOAT',
            'TON Tact does not support floating-point arithmetic.',
            expr.span.line,
            expr.span.column
          );
          return '0';
        }
        const lhs = this.lowerExpr(expr.left, fn, insideContract);
        const rhs = this.lowerExpr(expr.right, fn, insideContract);
        if (expr.left.type.kind === 'str' || expr.right.type.kind === 'str') {
          if (expr.op === '+') {
            this.usesStrConcat = true;
            return `_m_str_concat(${lhs}, ${rhs})`;
          }
          if (expr.op === '==') return `((${lhs}) == (${rhs}))`;
          if (expr.op === '!=') return `((${lhs}) != (${rhs}))`;
        }
        if (expr.type.kind === 'i64' && (expr.op === '+' || expr.op === '-' || expr.op === '*')) {
          this.usesCheckedMath = true;
          return `_m_chk_i64((${lhs}) ${expr.op} (${rhs}))`;
        }
        if (expr.type.kind === 'i64' && (expr.op === '/' || expr.op === '%')) {
          this.usesCheckedMath = true;
          this.usesCheckedDiv = true;
          return expr.op === '/' ? `_m_div_i64(${lhs}, ${rhs})` : `_m_mod_i64(${lhs}, ${rhs})`;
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
        const inner = this.lowerExpr(expr.operand, fn, insideContract);
        if (expr.castKind === 'to_str') {
          if (expr.operand.type.kind === 'i64') return `(${inner}).toString()`;
          if (expr.operand.type.kind === 'bool') return `((${inner}) ? "true" : "false")`;
          if (expr.operand.type.kind === 'address' || expr.operand.type.kind === 'signer') return `(${inner}).toString()`;
          if (expr.operand.type.kind === 'str') return inner;
        }
        this.diag(
          'E_TACT_UNSUPPORTED_CAST',
          `TON Tact does not support cast '${expr.castKind}'.`,
          expr.span.line,
          expr.span.column
        );
        return '0';
      }
      case 'CallFunction': {
        const prefix = insideContract ? 'self.' : '';
        const calleeName = `_m_fn_${safeTactIdent(expr.callee, '')}`;
        const args = expr.args.map((a) => this.lowerExpr(a, fn, insideContract)).join(', ');
        return `${prefix}${calleeName}(${args})`;
      }
      case 'CallIntrinsic':
        return this.lowerIntrinsic(expr, fn, insideContract);
      case 'ArrayLen': {
        if (expr.target.type.kind === 'str') {
          const t = this.lowerExpr(expr.target, fn, insideContract);
          return `((${t}).asSlice().bits() / 8)`;
        }
        this.diag('E_TACT_UNSUPPORTED_TYPE', 'TON Tact does not support array lengths.', expr.span.line, expr.span.column);
        return '0';
      }
      case 'StructNew': {
        const def = this.module.structs.find((s) => s.name === expr.structName);
        const sName = toTactStructName(expr.structName);
        if (!def) return `${sName}{}`;
        const fields = def.fields
          .map((f, idx) => `${safeTactIdent(f.name, 'f_')}: ${this.lowerExpr(expr.fields[idx], fn, insideContract)}`)
          .join(', ');
        return `${sName}{${fields}}`;
      }
      case 'FieldGet': {
        const obj = this.lowerExpr(expr.object, fn, insideContract);
        return `(${obj}).${safeTactIdent(expr.fieldName, 'f_')}`;
      }
      case 'ContractStateGet':
        return `self._cs_${safeTactIdent(expr.fieldName, '')}`;
      case 'StateMapGet': {
        const keyExpr = this.lowerExpr(expr.key, fn, insideContract);
        return `self._sm_get_${safeTactIdent(expr.fieldName, '')}(${keyExpr})`;
      }
      case 'StateMapContains': {
        const keyExpr = this.lowerExpr(expr.key, fn, insideContract);
        return `(self._sm_${safeTactIdent(expr.fieldName, '')}.get(${keyExpr}) != null)`;
      }
      case 'ArrayNew':
      case 'ArrayGet':
      case 'ArrayPush':
      case 'EnumNew':
      case 'MapNew':
      case 'MapGet':
      case 'MapSet':
      case 'MapHas':
      case 'TryPropagate':
        this.diag(
          'E_TACT_UNSUPPORTED_TYPE',
          `TON Tact target does not support '${expr.kind}'.`,
          expr.span.line,
          expr.span.column
        );
        return '0';
    }
  }

  private lowerIntrinsic(
    expr: Extract<MIRExpr, { kind: 'CallIntrinsic' }>,
    fn: MIRFunction,
    insideContract: boolean
  ): string {
    const cap = expr.capability;
    if (cap && cap !== 'pure' && cap !== 'none') {
      if (this.module.denies.some((d) => capabilityCovers(d, cap))) {
        this.diag(
          'E_TACT_CAPABILITY_DENIED',
          `Capability '${cap}' required by '${expr.symbol}' is denied by module '${this.module.moduleName}'.`,
          expr.span.line,
          expr.span.column
        );
      } else {
        const implicitConsole = cap === 'console' && this.module.requires.length === 0;
        const explicitlyRequired = this.module.requires.some((r) => capabilityCovers(r, cap));
        if (!implicitConsole && !explicitlyRequired) {
          this.diag(
            'E_TACT_CAPABILITY_REQUIRED',
            `Capability '${cap}' required by '${expr.symbol}' is not declared in module requires '${this.module.moduleName}'.`,
            expr.span.line,
            expr.span.column
          );
        }
      }
    }

    const args = expr.args.map((a) => this.lowerExpr(a, fn, insideContract));
    switch (expr.symbol) {
      case 'console.print':
      case 'console.log':
      case 'std::io::println':
      case 'std::io::print':
        return `dump(${args[0] ?? '""'})`;
      case 'std::str::len':
        return `((${args[0] ?? '""'}).asSlice().bits() / 8)`;
      case 'std::str::concat':
        this.usesStrConcat = true;
        return `_m_str_concat(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case 'std::str::eq':
        return `((${args[0] ?? '""'}) == (${args[1] ?? '""'}))`;
      case 'std::math::abs':
        this.usesCheckedMath = true;
        this.usesAbs = true;
        return `_m_abs_i64(${args[0] ?? '0'})`;
      case 'std::math::min':
        this.usesMinMax = true;
        return `_m_min_i64(${args[0] ?? '0'}, ${args[1] ?? '0'})`;
      case 'std::math::max':
        this.usesMinMax = true;
        return `_m_max_i64(${args[0] ?? '0'}, ${args[1] ?? '0'})`;
      case 'std::conv::to_str': {
        const arg0 = expr.args[0];
        if (arg0?.type.kind === 'i64') return `(${args[0] ?? '0'}).toString()`;
        if (arg0?.type.kind === 'bool') return `((${args[0] ?? 'false'}) ? "true" : "false")`;
        if (arg0?.type.kind === 'address' || arg0?.type.kind === 'signer') return `(${args[0] ?? 'newAddress(0, 0)'}).toString()`;
        if (arg0?.type.kind === 'str') return args[0] ?? '""';
        this.diag(
          'E_TACT_UNSUPPORTED_CAST',
          `TON Tact does not support to_str on '${arg0 ? formatSemanticType(arg0.type) : 'unknown'}'.`,
          expr.span.line,
          expr.span.column
        );
        return '""';
      }
      case 'std::conv::int_to_str':
        return `(${args[0] ?? '0'}).toString()`;
      case 'std::conv::bool_to_str':
        return `((${args[0] ?? 'false'}) ? "true" : "false")`;
      case 'crypto.hash':
      case 'std::crypto::hash':
      case 'std::crypto::sha256':
        this.usesSha256 = true;
        return `_m_u256_to_hex(sha256(${args[0] ?? '""'}))`;
      default:
        this.diag(
          'E_TACT_UNSUPPORTED_INTRINSIC',
          `Intrinsic '${expr.symbol}' (capability '${cap}') cannot be compiled to TON Tact.`,
          expr.span.line,
          expr.span.column
        );
        return '0';
    }
  }

  private lowerStmt(
    stmt: MIRStmt,
    fn: MIRFunction,
    indent: string,
    insideContract: boolean,
    out: string[]
  ): void {
    switch (stmt.kind) {
      case 'StoreLocal': {
        const local = fn.locals[stmt.slot];
        const varName = `l_${stmt.slot}_${safeTactIdent(local?.name ?? stmt.name, '')}`;
        const rhs = this.lowerExpr(stmt.value, fn, insideContract);
        out.push(`${indent}${varName} = ${rhs};`);
        return;
      }
      case 'StoreGlobal': {
        const glob = this.module.globals.find((g) => g.slot === stmt.slot);
        const varName = `self._g_${stmt.slot}_${safeTactIdent(glob?.name ?? stmt.name, '')}`;
        const rhs = this.lowerExpr(stmt.value, fn, insideContract);
        out.push(`${indent}${varName} = ${rhs};`);
        return;
      }
      case 'FieldSet': {
        const obj = this.lowerExpr(stmt.object, fn, insideContract);
        const val = this.lowerExpr(stmt.value, fn, insideContract);
        out.push(`${indent}${obj}.${safeTactIdent(stmt.fieldName, 'f_')} = ${val};`);
        return;
      }
      case 'ContractStateSet': {
        const val = this.lowerExpr(stmt.value, fn, insideContract);
        out.push(`${indent}self._cs_${safeTactIdent(stmt.fieldName, '')} = ${val};`);
        return;
      }
      case 'StateMapSet': {
        const keyExpr = this.lowerExpr(stmt.key, fn, insideContract);
        const valExpr = this.lowerExpr(stmt.value, fn, insideContract);
        out.push(`${indent}self._sm_${safeTactIdent(stmt.fieldName, '')}.set(${keyExpr}, ${valExpr});`);
        return;
      }
      case 'StateMapRemove': {
        const keyExpr = this.lowerExpr(stmt.key, fn, insideContract);
        out.push(`${indent}self._sm_${safeTactIdent(stmt.fieldName, '')}.set(${keyExpr}, null);`);
        return;
      }
      case 'EmitEvent': {
        const evDef = this.contract?.events.find((e) => e.name === stmt.eventName);
        const msgName = `Ev_${safeTactIdent(stmt.eventName, '')}`;
        const args = stmt.args.map((a) => this.lowerExpr(a, fn, insideContract));
        const pairs = (evDef?.fields || []).map(
          (f, idx) => `${safeTactIdent(f.name, 'f_')}: ${args[idx] ?? this.defaultValue(f.type, stmt.span)}`
        );
        out.push(`${indent}emit(${msgName}{ ${pairs.join(', ')} }.toCell());`);
        return;
      }
      case 'CheckFail': {
        const cond = this.lowerExpr(stmt.condition, fn, insideContract);
        out.push(`${indent}require(${cond}, ${JSON.stringify(stmt.errorName)});`);
        return;
      }
      case 'TokenDeposit': {
        const fromExpr = this.lowerExpr(stmt.from, fn, insideContract);
        const amtExpr = this.lowerExpr(stmt.amount, fn, insideContract);
        out.push(`${indent}require(sender() == ${fromExpr}, "UnauthorizedSigner");`);
        out.push(`${indent}require(${amtExpr} >= 0, "InvalidDepositAmount");`);
        out.push(`${indent}require(context().value >= ${amtExpr}, "InsufficientDepositValue");`);
        return;
      }
      case 'TokenTransfer': {
        const toExpr = this.lowerExpr(stmt.to, fn, insideContract);
        const amtExpr = this.lowerExpr(stmt.amount, fn, insideContract);
        out.push(`${indent}require(${amtExpr} >= 0, "InvalidTransferAmount");`);
        out.push(`${indent}require(myBalance() >= ${amtExpr}, "InsufficientContractBalance");`);
        out.push(
          `${indent}if (${amtExpr} > 0) { send(SendParameters{ to: ${toExpr}, value: ${amtExpr}, mode: SendPayGasSeparately, bounce: false, body: emptyCell() }); }`
        );
        return;
      }
      case 'ArraySet':
      case 'MapSetStmt':
        this.diag(
          'E_TACT_UNSUPPORTED_TYPE',
          `TON Tact does not support ${stmt.kind}.`,
          stmt.span.line,
          stmt.span.column
        );
        return;
      case 'ExprStmt': {
        const val = this.lowerExpr(stmt.expr, fn, insideContract);
        if (val) out.push(`${indent}${val};`);
        return;
      }
      case 'If': {
        const cond = this.lowerExpr(stmt.condition, fn, insideContract);
        out.push(`${indent}if (${cond}) {`);
        for (const s of stmt.thenBranch) this.lowerStmt(s, fn, indent + '    ', insideContract, out);
        if (stmt.elseBranch.length > 0) {
          out.push(`${indent}} else {`);
          for (const s of stmt.elseBranch) this.lowerStmt(s, fn, indent + '    ', insideContract, out);
        }
        out.push(`${indent}}`);
        return;
      }
      case 'While': {
        const cond = this.lowerExpr(stmt.condition, fn, insideContract);
        out.push(`${indent}while (${cond}) {`);
        for (const s of stmt.body) this.lowerStmt(s, fn, indent + '    ', insideContract, out);
        out.push(`${indent}}`);
        return;
      }
      case 'Break':
      case 'Continue':
        this.diag(
          'E_TACT_UNSUPPORTED_CONTROL_FLOW',
          `TON Tact v1.6 does not support '${stmt.kind.toLowerCase()}' inside loops; restructure the loop condition instead.`,
          stmt.span.line,
          stmt.span.column
        );
        return;
      case 'Return': {
        if (!stmt.value || stmt.value.kind === 'ConstVoid') {
          out.push(`${indent}return;`);
        } else {
          const val = this.lowerExpr(stmt.value, fn, insideContract);
          out.push(`${indent}return ${val};`);
        }
        return;
      }
      case 'Match': {
        const tmpVar = `l_${stmt.tempSlot}_${safeTactIdent(fn.locals[stmt.tempSlot]?.name ?? 'match_tmp', '')}`;
        const subj = this.lowerExpr(stmt.subject, fn, insideContract);
        out.push(`${indent}${tmpVar} = ${subj};`);
        let first = true;
        for (const arm of stmt.arms) {
          if (arm.pattern.kind === 'EnumVariant') {
            this.diag('E_TACT_UNSUPPORTED_TYPE', 'TON Tact does not support enum match patterns.', arm.span.line, arm.span.column);
            continue;
          }
          if (arm.pattern.kind === 'Wildcard') {
            out.push(`${indent}${first ? 'if (true) {' : '} else {'}`);
            first = false;
            for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', insideContract, out);
            out.push(`${indent}}`);
            return;
          }
          let cond: string;
          if (arm.pattern.litKind === 'i64') {
            cond = `${tmpVar} == ${BigInt(arm.pattern.value as any).toString()}`;
          } else if (arm.pattern.litKind === 'bool') {
            cond = `${tmpVar} == ${arm.pattern.value ? 'true' : 'false'}`;
          } else if (arm.pattern.litKind === 'str') {
            cond = `${tmpVar} == ${JSON.stringify(String(arm.pattern.value))}`;
          } else {
            this.diag('E_TACT_UNSUPPORTED_FLOAT', 'TON Tact match does not support f64.', arm.span.line, arm.span.column);
            cond = 'false';
          }
          out.push(`${indent}${first ? 'if' : '} else if'} (${cond}) {`);
          first = false;
          for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', insideContract, out);
        }
        if (!first) out.push(`${indent}}`);
        return;
      }
    }
  }

  private emitFunction(fn: MIRFunction, insideContract: boolean, indent: string): string[] {
    const out: string[] = [];
    const fnName = `_m_fn_${safeTactIdent(fn.name, '')}`;
    const params = fn.params
      .map((p) => `l_${p.slot}_${safeTactIdent(p.name, '')}: ${this.mapType(p.type, p.span)}`)
      .join(', ');
    const ret = fn.returnType.kind === 'void' ? '' : `: ${this.mapType(fn.returnType, fn.span)}`;
    out.push(`${indent}fun ${fnName}(${params})${ret} {`);
    const paramSlots = new Set(fn.params.map((p) => p.slot));
    for (const loc of fn.locals) {
      if (paramSlots.has(loc.slot)) continue;
      const tStr = this.mapType(loc.type, loc.span);
      const defVal = this.defaultValue(loc.type, loc.span);
      out.push(`${indent}    let l_${loc.slot}_${safeTactIdent(loc.name, '')}: ${tStr} = ${defVal};`);
    }
    for (const s of fn.body) {
      this.lowerStmt(s, fn, indent + '    ', insideContract, out);
    }
    out.push(`${indent}}`);
    return out;
  }

  public compile(): TonTactBuildResult {
    for (const r of this.module.requires) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(r, d)) {
          this.diag(
            'E_TACT_CAPABILITY_CONFLICT',
            `Capability '${r}' required by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    for (const p of this.module.provides) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(p, d)) {
          this.diag(
            'E_TACT_CAPABILITY_CONFLICT',
            `Capability '${p}' provided by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    if (this.module.contracts && this.module.contracts.length > 1) {
      this.diag(
        'E_TACT_MULTIPLE_CONTRACTS',
        `TON Tact module lowering currently supports one canonical contract per module (found ${this.module.contracts.length}).`
      );
    }

    const contractName = this.contract
      ? toTactContractName(this.contract.name)
      : toTactContractName(this.module.moduleName);
    const entryName = this.contract
      ? this.contract.methods.find((m) => m.role === 'init' || m.role === 'entry')?.name || this.module.entryFunction || 'main'
      : this.module.entryFunction || 'main';
    const entryFn = this.contract
      ? this.contract.methods.find((m) => m.name === entryName)
      : this.module.functions.find((f) => f.name === entryName);
    const entryReturnKind: SemanticType['kind'] = entryFn?.returnType.kind ?? 'void';

    for (const en of this.module.enums) {
      if (en.name === 'Result') continue;
      this.diag(
        'E_TACT_UNSUPPORTED_TYPE',
        `TON Tact target does not support enum '${en.name}'.`
      );
    }

    const lines: string[] = [];
    lines.push('// Generated by Manifest Compiler v1.0 (target: ton-tact)');
    lines.push(`// Module: ${this.module.moduleName}`);
    lines.push('');

    // Struct definitions
    for (const st of this.module.structs) {
      lines.push(`struct ${toTactStructName(st.name)} {`);
      for (const f of st.fields) {
        lines.push(`    ${safeTactIdent(f.name, 'f_')}: ${this.mapFieldSerializedType(f.type)};`);
      }
      lines.push('}');
      lines.push('');
    }

    // Canonical contract event & receiver message declarations
    const contractMethodMeta: Record<string, TonContractMethodMeta> = {};
    const eventMessageMap: Record<string, string> = {};
    const contractMessageDecls: string[] = [];

    if (this.contract) {
      for (const ev of this.contract.events) {
        const msgName = `Ev_${safeTactIdent(ev.name, '')}`;
        eventMessageMap[msgName] = ev.name;
        contractMessageDecls.push(`message ${msgName} {`);
        for (const f of ev.fields) {
          contractMessageDecls.push(`    ${safeTactIdent(f.name, 'f_')}: ${this.mapFieldSerializedType(f.type, ev.span)};`);
        }
        contractMessageDecls.push('}', '');
      }

      for (const m of this.contract.methods) {
        if ((m.role === 'init' || m.role === 'entry') && m.signerParams.length > 1) {
          this.diag(
            'E_TON_MULTIPLE_SIGNERS',
            `Method '${m.name}' declares ${m.signerParams.length} Signer parameters (${m.signerParams.join(', ')}); TON Tact supports a single sender() signer per internal message.`,
            m.span.line,
            m.span.column
          );
        }

        const paramMetas = m.params.map((p) => ({
          name: p.name,
          fieldName: safeTactIdent(p.name, 'p_'),
          type: p.type,
          isSigner: m.signerParams.includes(p.name),
        }));

        if (m.role === 'init' || m.role === 'entry') {
          const msgName = `Msg_${safeTactIdent(m.name, '')}`;
          contractMessageDecls.push(`message ${msgName} {`);
          for (const pm of paramMetas) {
            contractMessageDecls.push(`    ${pm.fieldName}: ${this.mapFieldSerializedType(pm.type, m.span)};`);
          }
          contractMessageDecls.push('}', '');
          contractMethodMeta[m.name] = {
            name: m.name,
            role: m.role,
            isPayable: m.isPayable,
            messageName: msgName,
            params: paramMetas,
            returnType: m.returnType,
          };
        } else if (m.role === 'view') {
          const getterName = TACT_RESERVED.has(m.name.toLowerCase()) ? `get_${m.name}` : m.name;
          contractMethodMeta[m.name] = {
            name: m.name,
            role: m.role,
            isPayable: false,
            getterName,
            params: paramMetas,
            returnType: m.returnType,
          };
        } else {
          contractMethodMeta[m.name] = {
            name: m.name,
            role: 'helper',
            isPayable: false,
            params: paramMetas,
            returnType: m.returnType,
          };
        }
      }
    }

    // Functions & contract methods
    const freeFunctions: string[] = [];
    const contractMethods: string[] = [];

    for (const fn of this.module.functions) {
      if (fn.name === '__init__') continue;
      if (this.hasGlobals) {
        contractMethods.push(...this.emitFunction(fn, true, '    '), '');
      } else {
        freeFunctions.push(...this.emitFunction(fn, false, ''), '');
      }
    }

    if (this.contract) {
      for (const m of this.contract.methods) {
        contractMethods.push(...this.emitFunction(m, true, '    '), '');
      }
    }

    // Emit helpers only if actually needed
    const helperLines: string[] = [];
    if (this.usesCheckedMath) {
      helperLines.push(
        'const I64_MIN: Int = -9223372036854775808;',
        'const I64_MAX: Int = 9223372036854775807;',
        '',
        'fun _m_chk_i64(x: Int): Int {',
        '    require(x >= I64_MIN && x <= I64_MAX, "IntegerOverflow");',
        '    return x;',
        '}',
        ''
      );
    }
    if (this.usesCheckedDiv) {
      helperLines.push(
        'fun _m_div_i64(a: Int, b: Int): Int {',
        '    require(b != 0, "DivisionByZero");',
        '    return _m_chk_i64(a / b);',
        '}',
        '',
        'fun _m_mod_i64(a: Int, b: Int): Int {',
        '    require(b != 0, "DivisionByZero");',
        '    return _m_chk_i64(a % b);',
        '}',
        ''
      );
    }
    if (this.usesAbs) {
      helperLines.push(
        'fun _m_abs_i64(x: Int): Int {',
        '    return _m_chk_i64(x < 0 ? -x : x);',
        '}',
        ''
      );
    }
    if (this.usesMinMax) {
      helperLines.push(
        'fun _m_min_i64(a: Int, b: Int): Int { return a < b ? a : b; }',
        'fun _m_max_i64(a: Int, b: Int): Int { return a > b ? a : b; }',
        ''
      );
    }
    if (this.usesStrConcat) {
      helperLines.push(
        'fun _m_str_concat(a: String, b: String): String {',
        '    let sb: StringBuilder = beginString();',
        '    sb.append(a);',
        '    sb.append(b);',
        '    return sb.toString();',
        '}',
        ''
      );
    }
    if (this.usesSha256) {
      helperLines.push(
        'fun _m_hex_digit(d: Int): String {',
        '    if (d == 0) { return "0"; }',
        '    if (d == 1) { return "1"; }',
        '    if (d == 2) { return "2"; }',
        '    if (d == 3) { return "3"; }',
        '    if (d == 4) { return "4"; }',
        '    if (d == 5) { return "5"; }',
        '    if (d == 6) { return "6"; }',
        '    if (d == 7) { return "7"; }',
        '    if (d == 8) { return "8"; }',
        '    if (d == 9) { return "9"; }',
        '    if (d == 10) { return "a"; }',
        '    if (d == 11) { return "b"; }',
        '    if (d == 12) { return "c"; }',
        '    if (d == 13) { return "d"; }',
        '    if (d == 14) { return "e"; }',
        '    return "f";',
        '}',
        '',
        'fun _m_u256_to_hex(hashVal: Int): String {',
        '    let sb: StringBuilder = beginString();',
        '    let shift: Int = 252;',
        '    while (shift >= 0) {',
        '        let nibble: Int = (hashVal >> shift) & 15;',
        '        sb.append(_m_hex_digit(nibble));',
        '        shift = shift - 4;',
        '    }',
        '    return sb.toString();',
        '}',
        ''
      );
    }

    lines.push(...helperLines, ...contractMessageDecls, ...freeFunctions);

    // Contract block
    const hasContractInit = Boolean(this.contract?.methods.some((m) => m.role === 'init'));
    lines.push(`contract ${contractName} {`);

    if (this.module.globals.length > 0) {
      for (const g of this.module.globals) {
        lines.push(`    _g_${g.slot}_${safeTactIdent(g.name, '')}: ${this.mapFieldSerializedType(g.type, g.span)};`);
      }
      if (!this.contract && entryReturnKind !== 'void') {
        lines.push(`    _lastResult: ${this.mapFieldSerializedType(entryFn!.returnType)};`);
      }
      if (!this.contract) {
        lines.push('    _initialized: Bool = false;');
      }
      lines.push('');
    }

    if (this.contract) {
      lines.push(`    _initialized: Bool = ${hasContractInit ? 'false' : 'true'};`);
      for (const sf of this.contract.stateFields) {
        const ident = safeTactIdent(sf.name, '');
        if (sf.type.kind === 'state_map') {
          const kTact = this.mapStateMapKeyType(sf.type.key, sf.name, sf.span);
          const vTact = this.mapStateMapValueType(sf.type.value, sf.name, sf.span);
          lines.push(`    _sm_${ident}: map<${kTact}, ${vTact}>;`);
        } else {
          lines.push(`    _cs_${ident}: ${this.mapFieldSerializedType(sf.type, sf.span)};`);
        }
      }
      lines.push('');
    }

    // init()
    lines.push('    init() {');
    const initFn = this.module.functions.find((f) => f.name === '__init__');
    if (this.module.globals.length > 0) {
      for (const g of this.module.globals) {
        lines.push(`        self._g_${g.slot}_${safeTactIdent(g.name, '')} = ${this.defaultValue(g.type, g.span)};`);
      }
      if (!this.contract && entryReturnKind !== 'void') {
        lines.push(`        self._lastResult = ${this.defaultValue(entryFn!.returnType)};`);
      }
      if (initFn) {
        for (const s of initFn.body) {
          this.lowerStmt(s, initFn, '        ', true, lines);
        }
      }
      if (!this.contract) {
        lines.push('        self._initialized = true;');
      }
    }
    if (this.contract) {
      const dummyFn: MIRFunction = {
        name: '__ctor__',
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
      for (const sf of this.contract.stateFields) {
        const ident = safeTactIdent(sf.name, '');
        if (sf.type.kind === 'state_map') {
          lines.push(`        self._sm_${ident} = emptyMap();`);
        } else if (sf.defaultInit) {
          lines.push(`        self._cs_${ident} = ${this.lowerExpr(sf.defaultInit, dummyFn, true)};`);
        } else {
          lines.push(`        self._cs_${ident} = ${this.defaultValue(sf.type, sf.span)};`);
        }
      }
    }
    lines.push('    }');
    lines.push('');

    // StateMap get helpers
    if (this.contract) {
      for (const sf of this.contract.stateFields) {
        if (sf.type.kind !== 'state_map') continue;
        const ident = safeTactIdent(sf.name, '');
        const kType = this.mapType(sf.type.key, sf.span);
        const vType = this.mapType(sf.type.value, sf.span);
        const defVal = this.defaultValue(sf.type.value, sf.span);
        lines.push(`    fun _sm_get_${ident}(k: ${kType}): ${vType} {`);
        lines.push(`        let v: ${vType}? = self._sm_${ident}.get(k);`);
        lines.push(`        if (v != null) { return v!!; }`);
        lines.push(`        return ${defVal};`);
        lines.push('    }');
        lines.push('');
      }
    }

    if (contractMethods.length > 0) {
      lines.push(...contractMethods);
    }

    if (this.contract) {
      // Deploy ping receiver so initial deployment sets up storage without triggering Manifest init()
      lines.push('    receive("__deploy__") {');
      lines.push('    }');
      lines.push('');

      for (const m of this.contract.methods) {
        const meta = contractMethodMeta[m.name];
        const internalCall = `_m_fn_${safeTactIdent(m.name, '')}`;
        if (m.role === 'init' || m.role === 'entry') {
          lines.push(`    receive(msg: ${meta.messageName}) {`);
          if (m.role === 'init') {
            lines.push('        require(!self._initialized, "AlreadyInitialized");');
          } else if (hasContractInit) {
            lines.push('        require(self._initialized, "ContractNotInitialized");');
          }
          for (const pm of meta.params) {
            if (pm.isSigner) {
              lines.push(`        require(sender() == msg.${pm.fieldName}, "UnauthorizedSigner");`);
            }
          }
          if (m.role === 'init') {
            lines.push('        self._initialized = true;');
          }
          const callArgs = meta.params.map((pm) => `msg.${pm.fieldName}`).join(', ');
          lines.push(`        self.${internalCall}(${callArgs});`);
          lines.push('    }');
          lines.push('');
        } else if (m.role === 'view') {
          const pSig = meta.params
            .map((pm) => `${pm.fieldName}: ${this.mapType(pm.type, m.span)}`)
            .join(', ');
          const retStr = m.returnType.kind === 'void' ? '' : `: ${this.mapType(m.returnType, m.span)}`;
          lines.push(`    get fun ${meta.getterName}(${pSig})${retStr} {`);
          if (hasContractInit) {
            lines.push('        require(self._initialized, "ContractNotInitialized");');
          }
          const callArgs = meta.params.map((pm) => pm.fieldName).join(', ');
          if (m.returnType.kind === 'void') {
            lines.push(`        self.${internalCall}(${callArgs});`);
          } else {
            lines.push(`        return self.${internalCall}(${callArgs});`);
          }
          lines.push('    }');
          lines.push('');
        }
      }
    } else {
      const entryCallIdent = `_m_fn_${safeTactIdent(entryName, '')}`;
      const entryParamsSig = (entryFn?.params || [])
        .map((p) => `p_${p.slot}_${safeTactIdent(p.name, '')}: ${this.mapType(p.type, p.span)}`)
        .join(', ');
      const entryArgsFwd = (entryFn?.params || [])
        .map((p) => `p_${p.slot}_${safeTactIdent(p.name, '')}`)
        .join(', ');
      const entryRetTact = entryReturnKind === 'void' ? '' : `: ${this.mapType(entryFn!.returnType)}`;

      lines.push('    receive("run") {');
      if (this.hasGlobals && entryFn && (!entryFn.params || entryFn.params.length === 0)) {
        if (entryReturnKind === 'void') {
          lines.push(`        self.${entryCallIdent}();`);
        } else {
          lines.push(`        self._lastResult = self.${entryCallIdent}();`);
        }
      }
      lines.push('    }');
      lines.push('');

      // Entry getter `get fun main(...)`
      if (entryReturnKind === 'void') {
        lines.push(`    get fun main(${entryParamsSig}): Bool {`);
        if (!this.hasGlobals && entryFn) {
          lines.push(`        ${entryCallIdent}(${entryArgsFwd});`);
        }
        lines.push('        return true;');
        lines.push('    }');
      } else {
        lines.push(`    get fun main(${entryParamsSig})${entryRetTact} {`);
        if (this.hasGlobals) {
          if (!entryFn?.params || entryFn.params.length === 0) {
            lines.push('        return self._lastResult;');
          } else {
            lines.push(`        return self.${entryCallIdent}(${entryArgsFwd});`);
          }
        } else {
          lines.push(`        return ${entryCallIdent}(${entryArgsFwd});`);
        }
        lines.push('    }');
      }
    }

    lines.push('}');
    lines.push('');

    const tactCode = lines.join('\n');
    const tactConfigJson = JSON.stringify(
      {
        projects: [
          {
            name: this.module.moduleName.replace(/[^A-Za-z0-9_]/g, '_') || 'manifest_ton',
            path: `./${contractName}.tact`,
            output: './build/ton',
          },
        ],
      },
      null,
      2
    );

    const hasErrors = this.diagnostics.some((d) => d.severity === 'error');
    if (hasErrors) {
      return {
        success: false,
        contractName,
        entryFunctionName: entryName,
        entryReturnKind,
        hasMutableGlobals: this.hasGlobals,
        isCanonicalContract: Boolean(this.contract),
        contractMethods: contractMethodMeta,
        eventMessageMap,
        tactCode: '',
        tactConfigJson: '',
        artifacts: [],
        diagnostics: this.diagnostics,
        compileStatus: 'COMPILE_FAILED',
        validationStatus: 'VALIDATION_FAILED',
        executionStatus: 'EXECUTION_FAILED',
      };
    }

    return {
      success: true,
      contractName,
      entryFunctionName: entryName,
      entryReturnKind,
      hasMutableGlobals: this.hasGlobals,
      isCanonicalContract: Boolean(this.contract),
      contractMethods: contractMethodMeta,
      eventMessageMap,
      tactCode,
      tactConfigJson,
      artifacts: [
        { filename: `build/${contractName}.tact`, mimeType: 'text/plain', isBinary: false, text: tactCode },
        { filename: 'build/tact.config.json', mimeType: 'application/json', isBinary: false, text: tactConfigJson },
      ],
      diagnostics: this.diagnostics,
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
    };
  }
}

export function buildTonTactTarget(module: MIRModule): TonTactBuildResult {
  return new TactLowering(module).compile();
}
