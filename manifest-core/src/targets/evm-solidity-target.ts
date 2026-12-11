import { BinaryOp } from '../core/ast-v2.ts';
import { ContractMIR, MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';
import { CompilerTargetArtifact } from './target-registry.ts';
import { CompileStatus, ExecutionStatus, ValidationStatus } from './target-contract.ts';

export interface EvmSolidityBuildResult {
  success: boolean;
  contractName: string;
  entryFunctionName: string;
  entryReturnKind: SemanticType['kind'];
  solidityCode: string;
  artifacts: CompilerTargetArtifact[];
  diagnostics: SemanticDiagnostic[];
  compileStatus: CompileStatus;
  validationStatus: ValidationStatus;
  executionStatus: ExecutionStatus;
}

const SOLIDITY_RESERVED = new Set<string>([
  'address', 'after', 'alias', 'apply', 'auto', 'bool', 'break', 'bytes', 'calldata',
  'case', 'catch', 'constant', 'constructor', 'continue', 'contract', 'copyof', 'days',
  'default', 'define', 'delete', 'do', 'else', 'emit', 'enum', 'ether', 'event',
  'external', 'fallback', 'false', 'final', 'fixed', 'for', 'from', 'function', 'gwei',
  'hex', 'if', 'implements', 'import', 'in', 'indexed', 'inline', 'int', 'int64',
  'interface', 'internal', 'is', 'let', 'library', 'macro', 'mapping', 'match',
  'memory', 'minutes', 'modifier', 'msg', 'mutable', 'new', 'now', 'null', 'of',
  'override', 'partial', 'payable', 'pragma', 'private', 'promise', 'public', 'pure',
  'receive', 'reference', 'relocatable', 'return', 'returns', 'revert', 'require',
  'seconds', 'self', 'sender', 'sizeof', 'static', 'storage', 'string', 'struct',
  'super', 'supports', 'switch', 'this', 'throw', 'true', 'try', 'tx', 'type',
  'typedef', 'typeof', 'ufixed', 'uint', 'uint64', 'uint256', 'unchecked', 'unicode',
  'using', 'value', 'var', 'view', 'virtual', 'weeks', 'wei', 'while', 'years',
]);

function safeIdent(raw: string, prefix = '_m_'): string {
  let clean = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean || /^[0-9]/.test(clean)) clean = `${prefix}${clean}`;
  if (SOLIDITY_RESERVED.has(clean)) clean = `${prefix}${clean}`;
  return clean;
}

function toContractName(moduleName: string): string {
  const cleaned = moduleName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  const candidate = cleaned || 'ManifestContract';
  return /^[0-9]/.test(candidate) ? `M${candidate}` : candidate;
}

function isReferenceType(t: SemanticType): boolean {
  return t.kind === 'str' || t.kind === 'array' || t.kind === 'struct';
}

class SolidityLowering {
  private readonly diagnostics: SemanticDiagnostic[] = [];
  private readonly module: MIRModule;
  private readonly contract: ContractMIR | null;
  private readonly arrayPushHelpers = new Map<string, string>();
  private needsI64ToStr = false;
  private needsBoolToStr = false;
  private needsAddrToStr = false;
  private needsBytes32ToHex = false;
  private needsStrEq = false;
  private needsAbsI64 = false;
  private needsMinI64 = false;
  private needsMaxI64 = false;

  constructor(module: MIRModule) {
    this.module = module;
    this.contract = module.contracts && module.contracts.length > 0 ? module.contracts[0] : null;
  }

  private diag(code: string, message: string, line = 1, column = 1) {
    this.diagnostics.push({ code, severity: 'error', message, line, column });
  }

  private mapType(t: SemanticType, forParamOrReturn: boolean, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return 'int64';
      case 'bool':
        return 'bool';
      case 'address':
      case 'signer':
        return 'address';
      case 'str':
        return forParamOrReturn ? 'string memory' : 'string';
      case 'array': {
        const inner = this.mapType(t.element, false, span);
        const arrBase = `${inner}[]`;
        return forParamOrReturn ? `${arrBase} memory` : arrBase;
      }
      case 'struct': {
        const stName = safeIdent(t.name, 'S_');
        return forParamOrReturn ? `${stName} memory` : stName;
      }
      case 'enum': {
        const def = this.module.enums.find((e) => e.name === t.name);
        if (def && def.variants.every((v) => v.payloadTypes.length === 0)) {
          return safeIdent(t.name, 'E_');
        }
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          `EVM Solidity target does not support tagged enum '${t.name}' with payloads.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'int64';
      }
      case 'f64':
        this.diag(
          'E_EVM_UNSUPPORTED_FLOAT',
          'EVM Solidity does not have native IEEE-754 floating-point (f64) semantics.',
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'int64';
      case 'void':
        return 'void';
      default:
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          `EVM Solidity target does not support type '${formatSemanticType(t)}'.`,
          span?.line ?? 1,
          span?.column ?? 1
        );
        return 'int64';
    }
  }

  private mapLocalDeclType(t: SemanticType, span?: { line: number; column: number }): string {
    if (isReferenceType(t)) {
      return `${this.mapType(t, false, span)} memory`;
    }
    return this.mapType(t, false, span);
  }

  private defaultValue(t: SemanticType, span?: { line: number; column: number }): string {
    switch (t.kind) {
      case 'i64':
        return 'int64(0)';
      case 'bool':
        return 'false';
      case 'address':
      case 'signer':
        return 'address(0)';
      case 'str':
        return '""';
      case 'array':
        return `new ${this.mapType(t.element, false, span)}[](0)`;
      case 'struct': {
        const def = this.module.structs.find((s) => s.name === t.name);
        if (!def) return `${safeIdent(t.name, 'S_')}()`;
        return `${safeIdent(t.name, 'S_')}(${def.fields.map((f) => this.defaultValue(f.type, span)).join(', ')})`;
      }
      case 'enum':
        return `${safeIdent(t.name, 'E_')}(0)`;
      default:
        return '0';
    }
  }

  private getArrayPushHelper(elemType: SemanticType): string {
    const baseElem = this.mapType(elemType, false);
    const key = baseElem.replace(/[^A-Za-z0-9_]/g, '_');
    const fnName = `_m_arr_push_${key}`;
    if (!this.arrayPushHelpers.has(fnName)) {
      const memSuffix = isReferenceType(elemType) ? ' memory' : '';
      const code = [
        `    function ${fnName}(${baseElem}[] memory arr, ${baseElem}${memSuffix} val) internal pure returns (${baseElem}[] memory) {`,
        `        ${baseElem}[] memory out = new ${baseElem}[](arr.length + 1);`,
        `        for (uint256 i = 0; i < arr.length; i++) {`,
        `            out[i] = arr[i];`,
        `        }`,
        `        out[arr.length] = val;`,
        `        return out;`,
        `    }`,
      ].join('\n');
      this.arrayPushHelpers.set(fnName, code);
    }
    return fnName;
  }

  private lowerExpr(expr: MIRExpr, fn: MIRFunction): string {
    switch (expr.kind) {
      case 'ConstInt': {
        const val = BigInt(expr.value);
        return `int64(${val.toString()})`;
      }
      case 'ConstFloat':
        this.diag(
          'E_EVM_UNSUPPORTED_FLOAT',
          'EVM Solidity target does not support f64 floating-point literals.',
          expr.span.line,
          expr.span.column
        );
        return 'int64(0)';
      case 'ConstBool':
        return expr.value ? 'true' : 'false';
      case 'ConstStr':
        return JSON.stringify(expr.value);
      case 'ConstVoid':
        return '';
      case 'LoadLocal': {
        const local = fn.locals[expr.slot];
        return `_l_${expr.slot}_${safeIdent(local?.name ?? expr.name, '')}`;
      }
      case 'LoadGlobal': {
        const glob = this.module.globals.find((g) => g.slot === expr.slot);
        return `_g_${expr.slot}_${safeIdent(glob?.name ?? expr.name, '')}`;
      }
      case 'Unary': {
        const inner = this.lowerExpr(expr.operand, fn);
        if (expr.op === '-') {
          if (expr.type.kind !== 'i64') {
            this.diag(
              'E_EVM_UNSUPPORTED_FLOAT',
              'EVM Solidity unary negation requires i64 operand.',
              expr.span.line,
              expr.span.column
            );
          }
          return `(-(${inner}))`;
        }
        return `(!(${inner}))`;
      }
      case 'Binary': {
        if (expr.type.kind === 'f64' || expr.left.type.kind === 'f64' || expr.right.type.kind === 'f64') {
          this.diag(
            'E_EVM_UNSUPPORTED_FLOAT',
            'EVM Solidity does not support floating-point operations.',
            expr.span.line,
            expr.span.column
          );
          return 'int64(0)';
        }
        const lhs = this.lowerExpr(expr.left, fn);
        const rhs = this.lowerExpr(expr.right, fn);
        if (expr.left.type.kind === 'str' || expr.right.type.kind === 'str') {
          if (expr.op === '+') {
            return `string.concat(${lhs}, ${rhs})`;
          }
          if (expr.op === '==') {
            this.needsStrEq = true;
            return `_m_str_eq(${lhs}, ${rhs})`;
          }
          if (expr.op === '!=') {
            this.needsStrEq = true;
            return `!_m_str_eq(${lhs}, ${rhs})`;
          }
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
        const inner = this.lowerExpr(expr.operand, fn);
        if (expr.castKind === 'to_str') {
          if (expr.operand.type.kind === 'i64') {
            this.needsI64ToStr = true;
            return `_m_i64_to_str(${inner})`;
          }
          if (expr.operand.type.kind === 'bool') {
            this.needsBoolToStr = true;
            return `_m_bool_to_str(${inner})`;
          }
          if (expr.operand.type.kind === 'address' || expr.operand.type.kind === 'signer') {
            this.needsAddrToStr = true;
            return `_m_addr_to_str(${inner})`;
          }
          if (expr.operand.type.kind === 'str') {
            return inner;
          }
          this.diag(
            'E_EVM_UNSUPPORTED_CAST',
            `Cannot convert type '${formatSemanticType(expr.operand.type)}' to string in Solidity.`,
            expr.span.line,
            expr.span.column
          );
          return '""';
        }
        this.diag(
          'E_EVM_UNSUPPORTED_FLOAT',
          `Numeric float cast '${expr.castKind}' is not supported in EVM Solidity.`,
          expr.span.line,
          expr.span.column
        );
        return 'int64(0)';
      }
      case 'CallFunction': {
        const args = expr.args.map((a) => this.lowerExpr(a, fn)).join(', ');
        return `${safeIdent(expr.callee, 'fn_')}(${args})`;
      }
      case 'CallIntrinsic': {
        return this.lowerIntrinsic(expr, fn);
      }
      case 'ArrayNew': {
        if (expr.type.kind !== 'array') return 'new int64[](0)';
        const baseElem = this.mapType(expr.type.element, false, expr.span);
        if (expr.elements.length === 0) {
          return `new ${baseElem}[](0)`;
        }
        // Build inline via helper if needed or Solidity dynamic array copy?
        // In Solidity, `[a, b]` produces static `T[2] memory`, not `T[] memory`!
        // We wrap static arrays only cleanly by generating an internal array literal helper!
        const helperName = this.ensureArrayLiteralHelper(expr.type.element, expr.elements.length);
        const elems = expr.elements.map((e) => this.lowerExpr(e, fn)).join(', ');
        return `${helperName}(${elems})`;
      }
      case 'ArrayGet': {
        const arr = this.lowerExpr(expr.array, fn);
        const idx = this.lowerExpr(expr.index, fn);
        return `(${arr})[uint256(int256(${idx}))]`;
      }
      case 'ArrayLen': {
        const target = this.lowerExpr(expr.target, fn);
        if (expr.target.type.kind === 'str') {
          return `int64(uint64(bytes(${target}).length))`;
        }
        return `int64(uint64((${target}).length))`;
      }
      case 'ArrayPush': {
        if (expr.array.type.kind !== 'array') return 'int64(0)';
        const helper = this.getArrayPushHelper(expr.array.type.element);
        const arr = this.lowerExpr(expr.array, fn);
        const val = this.lowerExpr(expr.value, fn);
        return `${helper}(${arr}, ${val})`;
      }
      case 'StructNew': {
        const stName = safeIdent(expr.structName, 'S_');
        const fields = expr.fields.map((f) => this.lowerExpr(f, fn)).join(', ');
        return `${stName}(${fields})`;
      }
      case 'FieldGet': {
        const obj = this.lowerExpr(expr.object, fn);
        return `(${obj}).${safeIdent(expr.fieldName, 'f_')}`;
      }
      case 'EnumNew': {
        const def = this.module.enums.find((e) => e.name === expr.enumName);
        if (!def || !def.variants.every((v) => v.payloadTypes.length === 0)) {
          this.diag(
            'E_EVM_UNSUPPORTED_TYPE',
            `EVM Solidity does not support enum '${expr.enumName}' with payloads.`,
            expr.span.line,
            expr.span.column
          );
          return 'int64(0)';
        }
        return `${safeIdent(expr.enumName, 'E_')}.${safeIdent(expr.variantName, 'V_')}`;
      }
      case 'MapNew':
      case 'MapGet':
      case 'MapSet':
      case 'MapHas':
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          `EVM Solidity target does not support dynamic Map expressions (${expr.kind}).`,
          expr.span.line,
          expr.span.column
        );
        return 'int64(0)';
      case 'TryPropagate':
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          'EVM Solidity target does not support Result/TryPropagate (?) expressions.',
          expr.span.line,
          expr.span.column
        );
        return 'int64(0)';
      case 'ContractStateGet':
        return `_state_${safeIdent(expr.fieldName, '')}`;
      case 'StateMapGet':
        return `_sm_${safeIdent(expr.fieldName, '')}[${this.lowerExpr(expr.key, fn)}]`;
      case 'StateMapContains':
        return `_sm_has_${safeIdent(expr.fieldName, '')}[${this.lowerExpr(expr.key, fn)}]`;
    }
  }

  private readonly arrayLiteralHelpers = new Map<string, string>();
  private ensureArrayLiteralHelper(elemType: SemanticType, len: number): string {
    const baseElem = this.mapType(elemType, false);
    const key = `${baseElem.replace(/[^A-Za-z0-9_]/g, '_')}_${len}`;
    const fnName = `_m_arr_lit_${key}`;
    if (!this.arrayLiteralHelpers.has(fnName)) {
      const paramType = isReferenceType(elemType) ? `${baseElem} memory` : baseElem;
      const params = Array.from({ length: len }, (_, idx) => `${paramType} e${idx}`).join(', ');
      const assigns = Array.from({ length: len }, (_, idx) => `        out[${idx}] = e${idx};`).join('\n');
      const code = [
        `    function ${fnName}(${params}) internal pure returns (${baseElem}[] memory) {`,
        `        ${baseElem}[] memory out = new ${baseElem}[](${len});`,
        assigns,
        `        return out;`,
        `    }`,
      ].join('\n');
      this.arrayLiteralHelpers.set(fnName, code);
    }
    return fnName;
  }

  private lowerIntrinsic(expr: Extract<MIRExpr, { kind: 'CallIntrinsic' }>, fn: MIRFunction): string {
    const cap = expr.capability;
    if (cap && cap !== 'pure' && cap !== 'none') {
      if (this.module.denies.some((d) => capabilityCovers(d, cap))) {
        this.diag(
          'E_EVM_CAPABILITY_DENIED',
          `Capability '${cap}' required by intrinsic '${expr.symbol}' is explicitly denied by module '${this.module.moduleName}'.`,
          expr.span.line,
          expr.span.column
        );
      } else {
        const implicitConsole = cap === 'console' && this.module.requires.length === 0;
        const explicitlyRequired = this.module.requires.some((r) => capabilityCovers(r, cap));
        if (!implicitConsole && !explicitlyRequired) {
          this.diag(
            'E_EVM_CAPABILITY_REQUIRED',
            `Capability '${cap}' required by intrinsic '${expr.symbol}' is not declared in module requires '${this.module.moduleName}'.`,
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
        const arg0 = expr.args[0];
        let strExpr = args[0] ?? '""';
        if (arg0?.type.kind === 'i64') {
          this.needsI64ToStr = true;
          strExpr = `_m_i64_to_str(${strExpr})`;
        } else if (arg0?.type.kind === 'bool') {
          this.needsBoolToStr = true;
          strExpr = `_m_bool_to_str(${strExpr})`;
        }
        return `__EMIT_LOG__(${strExpr})`;
      }
      case 'std::str::len':
        return `int64(uint64(bytes(${args[0] ?? '""'}).length))`;
      case 'std::str::concat':
        return `string.concat(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case 'std::str::eq':
        this.needsStrEq = true;
        return `_m_str_eq(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case 'std::math::abs':
        this.needsAbsI64 = true;
        return `_m_abs_i64(${args[0] ?? 'int64(0)'})`;
      case 'std::math::min':
        this.needsMinI64 = true;
        return `_m_min_i64(${args[0] ?? 'int64(0)'}, ${args[1] ?? 'int64(0)'})`;
      case 'std::math::max':
        this.needsMaxI64 = true;
        return `_m_max_i64(${args[0] ?? 'int64(0)'}, ${args[1] ?? 'int64(0)'})`;
      case 'std::conv::to_str': {
        const arg0 = expr.args[0];
        if (arg0?.type.kind === 'i64') {
          this.needsI64ToStr = true;
          return `_m_i64_to_str(${args[0] ?? 'int64(0)'})`;
        }
        if (arg0?.type.kind === 'bool') {
          this.needsBoolToStr = true;
          return `_m_bool_to_str(${args[0] ?? 'false'})`;
        }
        if (arg0?.type.kind === 'address' || arg0?.type.kind === 'signer') {
          this.needsAddrToStr = true;
          return `_m_addr_to_str(${args[0] ?? 'address(0)'})`;
        }
        if (arg0?.type.kind === 'str') {
          return args[0] ?? '""';
        }
        this.diag(
          'E_EVM_UNSUPPORTED_CAST',
          `Cannot convert type '${arg0 ? formatSemanticType(arg0.type) : 'unknown'}' to string in Solidity.`,
          expr.span.line,
          expr.span.column
        );
        return '""';
      }
      case 'std::conv::int_to_str':
        this.needsI64ToStr = true;
        return `_m_i64_to_str(${args[0] ?? 'int64(0)'})`;
      case 'std::conv::bool_to_str':
        this.needsBoolToStr = true;
        return `_m_bool_to_str(${args[0] ?? 'false'})`;
      case 'crypto.hash':
      case 'std::crypto::hash':
      case 'std::crypto::sha256':
        this.needsBytes32ToHex = true;
        return `_m_bytes32_to_hex(sha256(bytes(${args[0] ?? '""'})))`;
      default:
        this.diag(
          'E_EVM_UNSUPPORTED_INTRINSIC',
          `Intrinsic '${expr.symbol}' (capability '${cap}') cannot be compiled to EVM Solidity.`,
          expr.span.line,
          expr.span.column
        );
        return 'int64(0)';
    }
  }

  private lowerStmt(
    stmt: MIRStmt,
    fn: MIRFunction,
    indent: string,
    loopDepth: number,
    out: string[],
    markInitializedOnReturn = false,
    methodIsPayable = false
  ): void {
    switch (stmt.kind) {
      case 'StoreLocal': {
        const local = fn.locals[stmt.slot];
        const varName = `_l_${stmt.slot}_${safeIdent(local?.name ?? stmt.name, '')}`;
        const rhs = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}${varName} = ${rhs};`);
        return;
      }
      case 'StoreGlobal': {
        const glob = this.module.globals.find((g) => g.slot === stmt.slot);
        const varName = `_g_${stmt.slot}_${safeIdent(glob?.name ?? stmt.name, '')}`;
        const rhs = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}${varName} = ${rhs};`);
        return;
      }
      case 'ArraySet': {
        const arr = this.lowerExpr(stmt.array, fn);
        const idx = this.lowerExpr(stmt.index, fn);
        const val = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}require(${idx} >= 0 && uint256(int256(${idx})) < (${arr}).length, "IndexOutOfBounds");`);
        out.push(`${indent}(${arr})[uint256(int256(${idx}))] = ${val};`);
        return;
      }
      case 'FieldSet': {
        const obj = this.lowerExpr(stmt.object, fn);
        const val = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}(${obj}).${safeIdent(stmt.fieldName, 'f_')} = ${val};`);
        return;
      }
      case 'MapSetStmt':
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          'EVM Solidity target does not support MapSetStmt.',
          stmt.span.line,
          stmt.span.column
        );
        return;
      case 'ExprStmt': {
        const val = stmt.expr.kind === 'CallIntrinsic'
          ? this.lowerIntrinsic(stmt.expr, fn)
          : this.lowerExpr(stmt.expr, fn);
        if (val.startsWith('__EMIT_LOG__(')) {
          const inner = val.slice('__EMIT_LOG__('.length, -1);
          out.push(`${indent}emit ManifestLog(${inner});`);
          return;
        }
        if (val) {
          out.push(`${indent}${val};`);
        }
        return;
      }
      case 'If': {
        const cond = this.lowerExpr(stmt.condition, fn);
        out.push(`${indent}if (${cond}) {`);
        for (const s of stmt.thenBranch) this.lowerStmt(s, fn, indent + '    ', loopDepth, out, markInitializedOnReturn, methodIsPayable);
        if (stmt.elseBranch.length > 0) {
          out.push(`${indent}} else {`);
          for (const s of stmt.elseBranch) this.lowerStmt(s, fn, indent + '    ', loopDepth, out, markInitializedOnReturn, methodIsPayable);
        }
        out.push(`${indent}}`);
        return;
      }
      case 'While': {
        const cond = this.lowerExpr(stmt.condition, fn);
        out.push(`${indent}while (${cond}) {`);
        for (const s of stmt.body) this.lowerStmt(s, fn, indent + '    ', loopDepth + 1, out, markInitializedOnReturn, methodIsPayable);
        out.push(`${indent}}`);
        return;
      }
      case 'Break':
        if (loopDepth <= 0) {
          this.diag('E_EVM_INVALID_CONTROL_FLOW', '`break` outside loop.', stmt.span.line, stmt.span.column);
          return;
        }
        out.push(`${indent}break;`);
        return;
      case 'Continue':
        if (loopDepth <= 0) {
          this.diag('E_EVM_INVALID_CONTROL_FLOW', '`continue` outside loop.', stmt.span.line, stmt.span.column);
          return;
        }
        out.push(`${indent}continue;`);
        return;
      case 'Return': {
        if (markInitializedOnReturn) {
          out.push(`${indent}_initialized = true;`);
        }
        if (!stmt.value || stmt.value.kind === 'ConstVoid') {
          out.push(`${indent}return;`);
        } else {
          const val = this.lowerExpr(stmt.value, fn);
          out.push(`${indent}return ${val};`);
        }
        return;
      }
      case 'ContractStateSet': {
        const val = this.lowerExpr(stmt.value, fn);
        out.push(`${indent}_state_${safeIdent(stmt.fieldName, '')} = ${val};`);
        return;
      }
      case 'StateMapSet': {
        const key = this.lowerExpr(stmt.key, fn);
        const val = this.lowerExpr(stmt.value, fn);
        const ident = safeIdent(stmt.fieldName, '');
        out.push(`${indent}_sm_${ident}[${key}] = ${val};`);
        out.push(`${indent}_sm_has_${ident}[${key}] = true;`);
        return;
      }
      case 'StateMapRemove': {
        const key = this.lowerExpr(stmt.key, fn);
        const ident = safeIdent(stmt.fieldName, '');
        out.push(`${indent}delete _sm_${ident}[${key}];`);
        out.push(`${indent}delete _sm_has_${ident}[${key}];`);
        return;
      }
      case 'EmitEvent': {
        const args = stmt.args.map((a) => this.lowerExpr(a, fn)).join(', ');
        out.push(`${indent}emit ${safeIdent(stmt.eventName, 'Ev_')}(${args});`);
        return;
      }
      case 'CheckFail': {
        const cond = this.lowerExpr(stmt.condition, fn);
        const args = stmt.args.map((a) => this.lowerExpr(a, fn)).join(', ');
        out.push(`${indent}if (!(${cond})) revert ${safeIdent(stmt.errorName, 'Err_')}(${args});`);
        return;
      }
      case 'TokenDeposit': {
        if (!methodIsPayable) {
          this.diag('E_NOT_PAYABLE', 'token.deposit requires a payable entry method in EVM Solidity.', stmt.span.line, stmt.span.column);
          return;
        }
        const fromExpr = this.lowerExpr(stmt.from, fn);
        const amtExpr = this.lowerExpr(stmt.amount, fn);
        out.push(`${indent}{`);
        out.push(`${indent}    int64 __depAmt = ${amtExpr};`);
        out.push(`${indent}    require(msg.sender == (${fromExpr}), "UnauthorizedSigner");`);
        out.push(`${indent}    require(__depAmt >= 0 && uint256(int256(__depAmt)) <= msg.value, "InsufficientDeposit");`);
        out.push(`${indent}}`);
        return;
      }
      case 'TokenTransfer': {
        const toExpr = this.lowerExpr(stmt.to, fn);
        const amtExpr = this.lowerExpr(stmt.amount, fn);
        out.push(`${indent}{`);
        out.push(`${indent}    int64 __txAmt = ${amtExpr};`);
        out.push(`${indent}    require(__txAmt >= 0 && address(this).balance >= uint256(int256(__txAmt)), "InsufficientContractBalance");`);
        out.push(`${indent}    (bool __ok, ) = payable(${toExpr}).call{value: uint256(int256(__txAmt))}("");`);
        out.push(`${indent}    require(__ok, "TokenTransferFailed");`);
        out.push(`${indent}}`);
        return;
      }
      case 'Match': {
        const tmpVar = `_l_${stmt.tempSlot}_${safeIdent(fn.locals[stmt.tempSlot]?.name ?? 'match_tmp', '')}`;
        const subj = this.lowerExpr(stmt.subject, fn);
        out.push(`${indent}${tmpVar} = ${subj};`);
        let first = true;
        for (const arm of stmt.arms) {
          const pat = arm.pattern;
          if (pat.kind === 'EnumVariant') {
            const def = this.module.enums.find((e) => e.name === pat.enumName);
            if (!def || !def.variants.every((v) => v.payloadTypes.length === 0)) {
              this.diag(
                'E_EVM_UNSUPPORTED_TYPE',
                `EVM Solidity match on enum '${pat.enumName}' with payloads is not supported.`,
                arm.span.line,
                arm.span.column
              );
              continue;
            }
            const patExpr = `${safeIdent(pat.enumName, 'E_')}.${safeIdent(pat.variantName, 'V_')}`;
            out.push(`${indent}${first ? 'if' : '} else if'} (${tmpVar} == ${patExpr}) {`);
            first = false;
            for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', loopDepth, out, markInitializedOnReturn, methodIsPayable);
          } else if (pat.kind === 'Wildcard') {
            if (first) {
              out.push(`${indent}{`);
            } else {
              out.push(`${indent}} else {`);
            }
            first = false;
            for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', loopDepth, out, markInitializedOnReturn, methodIsPayable);
            out.push(`${indent}}`);
            return;
          } else {
            let cond: string;
            if (pat.litKind === 'str') {
              this.needsStrEq = true;
              cond = `_m_str_eq(${tmpVar}, ${JSON.stringify(String(pat.value))})`;
            } else if (pat.litKind === 'i64') {
              cond = `${tmpVar} == int64(${BigInt(pat.value as any).toString()})`;
            } else if (pat.litKind === 'bool') {
              cond = `${tmpVar} == ${pat.value ? 'true' : 'false'}`;
            } else {
              this.diag('E_EVM_UNSUPPORTED_FLOAT', 'EVM match does not support f64 literals.', arm.span.line, arm.span.column);
              cond = 'false';
            }
            out.push(`${indent}${first ? 'if' : '} else if'} (${cond}) {`);
            first = false;
            for (const s of arm.body) this.lowerStmt(s, fn, indent + '    ', loopDepth, out, markInitializedOnReturn, methodIsPayable);
          }
        }
        if (!first) {
          out.push(`${indent}}`);
        }
        return;
      }
    }
  }

  public compile(): EvmSolidityBuildResult {
    for (const r of this.module.requires) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(r, d)) {
          this.diag(
            'E_EVM_CAPABILITY_CONFLICT',
            `Capability '${r}' required by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    for (const p of this.module.provides) {
      for (const d of this.module.denies) {
        if (capabilityOverlaps(p, d)) {
          this.diag(
            'E_EVM_CAPABILITY_CONFLICT',
            `Capability '${p}' provided by module '${this.module.moduleName}' conflicts with denied '${d}'.`
          );
        }
      }
    }
    if (this.module.contracts.length > 1) {
      this.diag(
        'E_EVM_MULTIPLE_CONTRACTS',
        `EVM Solidity module lowering currently supports one canonical contract per module (found ${this.module.contracts.length}).`
      );
    }

    const contractName = this.contract ? safeIdent(this.contract.name, 'C_') : toContractName(this.module.moduleName);
    const entryName = this.contract
      ? this.contract.methods.find((m) => m.role === 'init' || m.role === 'entry')?.name || this.module.entryFunction || 'main'
      : this.module.entryFunction || 'main';
    const entryFn = this.contract
      ? this.contract.methods.find((m) => m.name === entryName)
      : this.module.functions.find((f) => f.name === entryName);
    const entryReturnKind: SemanticType['kind'] = entryFn?.returnType.kind ?? 'void';

    const lines: string[] = [];
    lines.push('// SPDX-License-Identifier: MIT');
    lines.push(`// Generated by Manifest Compiler v1.0 (target: evm-solidity)`);
    lines.push(`// Module: ${this.module.moduleName}`);
    lines.push('pragma solidity ^0.8.20;');
    lines.push('');
    lines.push(`contract ${contractName} {`);
    lines.push('    event ManifestLog(string message);');

    // Contract custom errors & events
    if (this.contract) {
      for (const err of this.contract.errors) {
        const fieldsSig = err.fields
          .map((f) => `${this.mapType(f.type, false, err.span)} ${safeIdent(f.name, 'f_')}`)
          .join(', ');
        lines.push(`    error ${safeIdent(err.name, 'Err_')}(${fieldsSig});`);
      }
      for (const ev of this.contract.events) {
        const fieldsSig = ev.fields
          .map((f) => `${this.mapType(f.type, false, ev.span)} ${safeIdent(f.name, 'f_')}`)
          .join(', ');
        lines.push(`    event ${safeIdent(ev.name, 'Ev_')}(${fieldsSig});`);
      }
    }

    // Struct definitions
    for (const st of this.module.structs) {
      lines.push('');
      lines.push(`    struct ${safeIdent(st.name, 'S_')} {`);
      for (const f of st.fields) {
        const ft = this.mapType(f.type, false);
        lines.push(`        ${ft} ${safeIdent(f.name, 'f_')};`);
      }
      lines.push('    }');
    }

    // Enum definitions (fieldless)
    for (const en of this.module.enums) {
      if (en.name === 'Result') continue;
      if (!en.variants.every((v) => v.payloadTypes.length === 0)) {
        this.diag(
          'E_EVM_UNSUPPORTED_TYPE',
          `EVM Solidity target does not support tagged enum '${en.name}' with payload fields.`
        );
        continue;
      }
      lines.push('');
      lines.push(`    enum ${safeIdent(en.name, 'E_')} { ${en.variants.map((v) => safeIdent(v.name, 'V_')).join(', ')} }`);
    }

    // State globals
    if (this.module.globals.length > 0) {
      lines.push('');
      for (const g of this.module.globals) {
        const gt = this.mapType(g.type, false, g.span);
        const vis = g.exported ? 'public' : 'internal';
        lines.push(`    ${gt} ${vis} _g_${g.slot}_${safeIdent(g.name, '')};`);
      }
    }

    // Canonical contract state fields & lifecycle
    const hasContractInit = Boolean(this.contract?.methods.some((m) => m.role === 'init'));
    if (this.contract) {
      lines.push('');
      lines.push(`    bool private _initialized = ${hasContractInit ? 'false' : 'true'};`);
      for (const sf of this.contract.stateFields) {
        const ident = safeIdent(sf.name, '');
        if (sf.type.kind === 'state_map') {
          if (
            sf.type.key.kind !== 'i64' &&
            sf.type.key.kind !== 'bool' &&
            sf.type.key.kind !== 'str' &&
            sf.type.key.kind !== 'address' &&
            sf.type.key.kind !== 'signer'
          ) {
            this.diag(
              'E_EVM_UNSUPPORTED_TYPE',
              `StateMap '${sf.name}' key type '${formatSemanticType(sf.type.key)}' is not supported as a Solidity mapping key.`,
              sf.span.line,
              sf.span.column
            );
            continue;
          }
          const kSol = this.mapType(sf.type.key, false, sf.span);
          const vSol = this.mapType(sf.type.value, false, sf.span);
          lines.push(`    mapping(${kSol} => ${vSol}) private _sm_${ident};`);
          lines.push(`    mapping(${kSol} => bool) private _sm_has_${ident};`);
        } else {
          const fSol = this.mapType(sf.type, false, sf.span);
          lines.push(`    ${fSol} private _state_${ident};`);
        }
      }
    }

    // Constructor calling __init__ or applying state field default initializers
    const hasInit = this.module.functions.some((f) => f.name === '__init__');
    const stateInits = (this.contract?.stateFields || []).filter((sf) => sf.type.kind !== 'state_map' && sf.defaultInit);
    if (hasInit || stateInits.length > 0) {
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
      lines.push('');
      lines.push('    constructor() {');
      if (hasInit) {
        lines.push(`        ${safeIdent('__init__', 'fn_')}();`);
      }
      for (const sf of stateInits) {
        const exprSql = this.lowerExpr(sf.defaultInit!, dummyFn);
        lines.push(`        _state_${safeIdent(sf.name, '')} = ${exprSql};`);
      }
      lines.push('    }');
    }

    // Module Functions
    const functionBlocks: string[] = [];
    for (const fn of this.module.functions) {
      const solFnName = fn.name === entryName ? entryName : safeIdent(fn.name, 'fn_');
      const paramsSig = fn.params
        .map((p) => `${this.mapType(p.type, true, p.span)} _l_${p.slot}_${safeIdent(p.name, '')}`)
        .join(', ');
      const retStr =
        fn.returnType.kind === 'void'
          ? ''
          : ` returns (${this.mapType(fn.returnType, true, fn.span)})`;
      const visibility = fn.name === '__init__' ? 'internal' : fn.exported || fn.name === entryName ? 'public' : 'internal';

      const fnLines: string[] = [];
      fnLines.push('');
      fnLines.push(`    function ${solFnName}(${paramsSig}) ${visibility}${retStr} {`);

      // Declare non-param locals upfront to match slot numbering cleanly across scopes
      const paramSlots = new Set(fn.params.map((p) => p.slot));
      for (const loc of fn.locals) {
        if (paramSlots.has(loc.slot)) continue;
        const declType = this.mapLocalDeclType(loc.type, loc.span);
        const defVal = this.defaultValue(loc.type, loc.span);
        fnLines.push(`        ${declType} _l_${loc.slot}_${safeIdent(loc.name, '')} = ${defVal};`);
      }

      for (const s of fn.body) {
        this.lowerStmt(s, fn, '        ', 0, fnLines);
      }

      fnLines.push('    }');
      functionBlocks.push(...fnLines);
    }

    // Canonical Contract Methods
    if (this.contract) {
      for (const m of this.contract.methods) {
        if (m.signerParams.length > 1) {
          this.diag(
            'E_EVM_MULTIPLE_SIGNERS',
            `Method '${m.name}' declares ${m.signerParams.length} Signer parameters (${m.signerParams.join(', ')}); EVM Solidity supports a single msg.sender signer per transaction.`,
            m.span.line,
            m.span.column
          );
        }

        const solFnName = safeIdent(m.name, 'fn_');
        const paramsSig = m.params
          .map((p) => `${this.mapType(p.type, true, p.span)} _l_${p.slot}_${safeIdent(p.name, '')}`)
          .join(', ');
        const retStr =
          m.returnType.kind === 'void'
            ? ''
            : ` returns (${this.mapType(m.returnType, true, m.span)})`;
        const visMod =
          m.role === 'helper'
            ? 'internal'
            : m.role === 'view'
            ? 'public view'
            : m.isPayable
            ? 'public payable'
            : 'public';

        const fnLines: string[] = [];
        fnLines.push('');
        fnLines.push(`    function ${solFnName}(${paramsSig}) ${visMod}${retStr} {`);

        if (m.role === 'init') {
          fnLines.push(`        require(!_initialized, "AlreadyInitialized");`);
        } else if (m.role === 'entry' && hasContractInit) {
          fnLines.push(`        require(_initialized, "ContractNotInitialized");`);
        }

        for (const spName of m.signerParams) {
          const spParam = m.params.find((p) => p.name === spName);
          if (spParam) {
            fnLines.push(`        require(msg.sender == _l_${spParam.slot}_${safeIdent(spParam.name, '')}, "UnauthorizedSigner");`);
          }
        }

        const paramSlots = new Set(m.params.map((p) => p.slot));
        for (const loc of m.locals) {
          if (paramSlots.has(loc.slot)) continue;
          const declType = this.mapLocalDeclType(loc.type, loc.span);
          const defVal = this.defaultValue(loc.type, loc.span);
          fnLines.push(`        ${declType} _l_${loc.slot}_${safeIdent(loc.name, '')} = ${defVal};`);
        }

        const isInit = m.role === 'init';
        for (const s of m.body) {
          this.lowerStmt(s, m, '        ', 0, fnLines, isInit, m.isPayable);
        }
        if (isInit) {
          fnLines.push(`        _initialized = true;`);
        }

        fnLines.push('    }');
        functionBlocks.push(...fnLines);
      }
    }

    // Helpers
    const helperLines: string[] = [];
    if (this.arrayLiteralHelpers.size > 0) {
      helperLines.push('');
      for (const h of this.arrayLiteralHelpers.values()) helperLines.push(h);
    }
    if (this.arrayPushHelpers.size > 0) {
      helperLines.push('');
      for (const h of this.arrayPushHelpers.values()) helperLines.push(h);
    }
    if (this.needsStrEq) {
      helperLines.push(
        '',
        '    function _m_str_eq(string memory a, string memory b) internal pure returns (bool) {',
        '        return keccak256(bytes(a)) == keccak256(bytes(b));',
        '    }'
      );
    }
    if (this.needsAbsI64) {
      helperLines.push(
        '',
        '    function _m_abs_i64(int64 x) internal pure returns (int64) {',
        '        return x < 0 ? -x : x;',
        '    }'
      );
    }
    if (this.needsMinI64) {
      helperLines.push(
        '',
        '    function _m_min_i64(int64 a, int64 b) internal pure returns (int64) {',
        '        return a < b ? a : b;',
        '    }'
      );
    }
    if (this.needsMaxI64) {
      helperLines.push(
        '',
        '    function _m_max_i64(int64 a, int64 b) internal pure returns (int64) {',
        '        return a > b ? a : b;',
        '    }'
      );
    }
    if (this.needsBoolToStr) {
      helperLines.push(
        '',
        '    function _m_bool_to_str(bool b) internal pure returns (string memory) {',
        '        return b ? "true" : "false";',
        '    }'
      );
    }
    if (this.needsAddrToStr) {
      helperLines.push(
        '',
        '    function _m_addr_to_str(address a) internal pure returns (string memory) {',
        '        bytes memory hexChars = "0123456789abcdef";',
        '        bytes20 b = bytes20(a);',
        '        bytes memory out = new bytes(42);',
        '        out[0] = "0"; out[1] = "x";',
        '        for (uint256 i = 0; i < 20; i++) {',
        '            uint8 v = uint8(b[i]);',
        '            out[2 + i * 2] = hexChars[v >> 4];',
        '            out[2 + i * 2 + 1] = hexChars[v & 0x0f];',
        '        }',
        '        return string(out);',
        '    }'
      );
    }
    if (this.needsI64ToStr) {
      helperLines.push(
        '',
        '    function _m_i64_to_str(int64 v) internal pure returns (string memory) {',
        '        if (v == 0) return "0";',
        '        bool neg = v < 0;',
        '        uint256 absVal = neg ? uint256(-int256(v)) : uint256(uint64(v));',
        '        uint256 tmp = absVal;',
        '        uint256 digits = 0;',
        '        while (tmp != 0) {',
        '            digits++;',
        '            tmp /= 10;',
        '        }',
        '        bytes memory buf = new bytes(neg ? digits + 1 : digits);',
        '        if (neg) buf[0] = "-";',
        '        while (absVal != 0) {',
        '            digits--;',
        '            buf[neg ? digits + 1 : digits] = bytes1(uint8(48 + (absVal % 10)));',
        '            absVal /= 10;',
        '        }',
        '        return string(buf);',
        '    }'
      );
    }
    if (this.needsBytes32ToHex) {
      helperLines.push(
        '',
        '    function _m_bytes32_to_hex(bytes32 digest) internal pure returns (string memory) {',
        '        bytes memory hexChars = "0123456789abcdef";',
        '        bytes memory out = new bytes(64);',
        '        for (uint256 i = 0; i < 32; i++) {',
        '            uint8 b = uint8(digest[i]);',
        '            out[i * 2] = hexChars[b >> 4];',
        '            out[i * 2 + 1] = hexChars[b & 0x0f];',
        '        }',
        '        return string(out);',
        '    }'
      );
    }

    lines.push(...functionBlocks, ...helperLines, '}', '');
    const solidityCode = lines.join('\n');
    const hasErrors = this.diagnostics.some((d) => d.severity === 'error');

    if (hasErrors) {
      return {
        success: false,
        contractName,
        entryFunctionName: entryName,
        entryReturnKind,
        solidityCode: '',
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
      solidityCode,
      artifacts: [
        {
          filename: `build/${contractName}.sol`,
          mimeType: 'text/plain',
          isBinary: false,
          text: solidityCode,
        },
      ],
      diagnostics: this.diagnostics,
      compileStatus: 'PARTIALLY_SUPPORTED',
      validationStatus: 'VALIDATION_FAILED',
      executionStatus: 'EXECUTION_NOT_AVAILABLE',
    };
  }
}

export function buildEvmSolidityTarget(module: MIRModule): EvmSolidityBuildResult {
  return new SolidityLowering(module).compile();
}
