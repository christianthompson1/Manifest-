import { MIRExpr, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import { formatSemanticType, SemanticDiagnostic, SemanticType } from '../semantics/types.ts';

const WASM_I32 = 0x7f;
const WASM_I64 = 0x7e;
const WASM_F64 = 0x7c;
const WASM_VOID_BLOCK = 0x40;

function encodeULEB128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSLEB128BigInt(value: bigint): number[] {
  const out: number[] = [];
  let v = value;
  let more = true;
  while (more) {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0n && !signBit) || (v === -1n && signBit)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function encodeF64LE(value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, true);
  return Array.from(new Uint8Array(buf));
}

function encodeStr(s: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(s));
  return [...encodeULEB128(bytes.length), ...bytes];
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeULEB128(payload.length), ...payload];
}

function mapWasmValType(t: SemanticType): number | null {
  switch (t.kind) {
    case 'i64':
      return WASM_I64;
    case 'f64':
      return WASM_F64;
    case 'bool':
      return WASM_I32;
    default:
      return null;
  }
}

export interface WasmTargetBuildResult {
  success: boolean;
  wasmBytes?: Uint8Array;
  watText?: string;
  validated: boolean;
  diagnostics: SemanticDiagnostic[];
}

function buildCheckedAddI64Body(): number[] {
  // params: a(0: i64), b(1: i64); extra local: res(2: i64)
  return [
    0x01, 0x01, WASM_I64, // 1 local of i64
    0x20, 0x00, // local.get 0
    0x20, 0x01, // local.get 1
    0x7c,       // i64.add
    0x22, 0x02, // local.tee 2 (res)
    0x20, 0x00, // local.get 0 (a)
    0x85,       // i64.xor (res ^ a)
    0x20, 0x02, // local.get 2 (res)
    0x20, 0x01, // local.get 1 (b)
    0x85,       // i64.xor (res ^ b)
    0x83,       // i64.and
    0x42, 0x00, // i64.const 0
    0x53,       // i64.lt_s
    0x04, WASM_VOID_BLOCK, // if overflow
    0x00,       // unreachable
    0x0b,       // end
    0x20, 0x02, // local.get 2
    0x0b,       // end
  ];
}

function buildCheckedSubI64Body(): number[] {
  // params: a(0: i64), b(1: i64); extra local: res(2: i64)
  // overflow iff ((a ^ b) & (res ^ a)) < 0
  return [
    0x01, 0x01, WASM_I64,
    0x20, 0x00, // local.get 0
    0x20, 0x01, // local.get 1
    0x7d,       // i64.sub
    0x22, 0x02, // local.tee 2 (res)
    0x20, 0x00, // local.get 0 (a)
    0x85,       // i64.xor (res ^ a)
    0x20, 0x00, // local.get 0 (a)
    0x20, 0x01, // local.get 1 (b)
    0x85,       // i64.xor (a ^ b)
    0x83,       // i64.and
    0x42, 0x00, // i64.const 0
    0x53,       // i64.lt_s
    0x04, WASM_VOID_BLOCK,
    0x00,       // unreachable
    0x0b,
    0x20, 0x02,
    0x0b,
  ];
}

function buildCheckedMulI64Body(): number[] {
  // params: a(0: i64), b(1: i64); extra local: res(2: i64)
  const i64MinBytes = encodeSLEB128BigInt(-9223372036854775808n);
  const minusOneBytes = encodeSLEB128BigInt(-1n);
  return [
    0x01, 0x01, WASM_I64,
    // if a == 0 || b == 0 -> return 0
    0x20, 0x00, 0x50, 0x04, WASM_VOID_BLOCK, 0x42, 0x00, 0x0f, 0x0b,
    0x20, 0x01, 0x50, 0x04, WASM_VOID_BLOCK, 0x42, 0x00, 0x0f, 0x0b,
    // trap on (i64::MIN * -1) or (-1 * i64::MIN)
    0x20, 0x00, 0x42, ...i64MinBytes, 0x51,
    0x20, 0x01, 0x42, ...minusOneBytes, 0x51,
    0x71, // i32.and
    0x20, 0x01, 0x42, ...i64MinBytes, 0x51,
    0x20, 0x00, 0x42, ...minusOneBytes, 0x51,
    0x71, // i32.and
    0x72, // i32.or
    0x04, WASM_VOID_BLOCK, 0x00, 0x0b,
    // res = a * b; if res / b != a -> unreachable
    0x20, 0x00,
    0x20, 0x01,
    0x7e,       // i64.mul
    0x22, 0x02, // local.tee 2 (res)
    0x20, 0x01, // local.get 1 (b)
    0x7f,       // i64.div_s
    0x20, 0x00, // local.get 0 (a)
    0x52,       // i64.ne
    0x04, WASM_VOID_BLOCK, 0x00, 0x0b,
    0x20, 0x02,
    0x0b,
  ];
}

function buildCheckedDivF64Body(): number[] {
  // params: a(0: f64), b(1: f64)
  return [
    0x00, // 0 extra locals
    0x20, 0x01,
    0x44, ...encodeF64LE(0.0),
    0x61, // f64.eq
    0x04, WASM_VOID_BLOCK,
    0x00, // unreachable on f64 div by zero
    0x0b,
    0x20, 0x00,
    0x20, 0x01,
    0xa3, // f64.div
    0x0b,
  ];
}

/**
 * Compiles a Typed Manifest IR (`MIRModule`) directly into a W3C WebAssembly v1.0
 * binary module (`.wasm`) + readable `.wat` text inspection.
 *
 * Enforces checked 64-bit signed integer arithmetic traps (`unreachable` on overflow),
 * float division-by-zero traps (`unreachable`), strict control-flow nesting validation,
 * and rejects unsupported heap constructs/types without silent fallbacks.
 */
export function compileMIRToWasm(mir: MIRModule): WasmTargetBuildResult {
  const diagnostics: SemanticDiagnostic[] = [];

  const fail = (
    message: string,
    line = 1,
    column = 1,
    code = 'E_WASM_UNSUPPORTED_CONSTRUCT'
  ): WasmTargetBuildResult => {
    diagnostics.push({
      code,
      severity: 'error',
      message,
      line,
      column,
      hint: 'Switch target to Manifest VM (.mbc) for full string, array, map, struct, and enum runtime support.',
    });
    return { success: false, validated: false, diagnostics };
  };

  if (mir.contracts && mir.contracts.length > 0) {
    return fail(
      `Contract '${mir.contracts[0].name}' is not supported by the direct standalone WebAssembly target.`,
      mir.contracts[0].span.line,
      mir.contracts[0].span.column,
      'E_WASM_UNSUPPORTED_CONTRACT'
    );
  }
  if (mir.structs.length > 0) {
    return fail(`Direct WebAssembly target does not support heap struct '${mir.structs[0].name}' yet`);
  }
  const userEnums = mir.enums.filter((e) => e.name !== 'Result');
  if (userEnums.length > 0) {
    return fail(`Direct WebAssembly target does not support algebraic enum '${userEnums[0].name}' yet`);
  }

  // Verify capability consistency unconditionally (requires/provides vs denies, hierarchical overlap)
  for (const r of mir.requires) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(r, d)) {
        return fail(`Conflicting capability declaration: '${r}' conflicts with denied '${d}'`, 1, 1, 'E_WASM_CAPABILITY_CONFLICT');
      }
    }
  }
  for (const p of mir.provides) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(p, d)) {
        return fail(`Conflicting capability declaration: provided '${p}' conflicts with denied '${d}'`, 1, 1, 'E_WASM_CAPABILITY_CONFLICT');
      }
    }
  }

  // Imports (0..2):
  const IMPORT_PRINT_I32 = 0;
  const IMPORT_PRINT_F64 = 1;
  const IMPORT_PRINT_I64 = 2;
  const IMPORT_COUNT = 3;

  // Internal checked arithmetic runtime helpers (3..6):
  const FN_CHECKED_ADD_I64 = 3;
  const FN_CHECKED_SUB_I64 = 4;
  const FN_CHECKED_MUL_I64 = 5;
  const FN_CHECKED_DIV_F64 = 6;
  const HELPER_COUNT = 4;

  const USER_FN_BASE = IMPORT_COUNT + HELPER_COUNT;

  const fnIndices = new Map<string, number>();
  mir.functions.forEach((fn, idx) => {
    fnIndices.set(fn.name, USER_FN_BASE + idx);
  });

  // Validate global types strictly (zero fallbacks)
  const globalValTypes: number[] = [];
  for (const g of mir.globals) {
    const wt = mapWasmValType(g.type);
    if (wt === null) {
      return fail(
        `Global '${g.name}' has non-numeric type '${formatSemanticType(g.type)}' unsupported by standalone WASM target`,
        g.span.line,
        g.span.column,
        'E_WASM_UNSUPPORTED_TYPE'
      );
    }
    globalValTypes.push(wt);
  }

  // Type section entries:
  // 0: (i32) -> ()
  // 1: (f64) -> ()
  // 2: (i64) -> ()
  // 3: (i64, i64) -> i64
  // 4: (f64, f64) -> f64
  const TYPE_I64_BINOP = 3;
  const TYPE_F64_BINOP = 4;
  const typeEntries: number[][] = [
    [0x60, 0x01, WASM_I32, 0x00],
    [0x60, 0x01, WASM_F64, 0x00],
    [0x60, 0x01, WASM_I64, 0x00],
    [0x60, 0x02, WASM_I64, WASM_I64, 0x01, WASM_I64],
    [0x60, 0x02, WASM_F64, WASM_F64, 0x01, WASM_F64],
  ];

  // Register helper functions first in func/code sections (indices 3..6)
  const fnTypeIndices: number[] = [
    TYPE_I64_BINOP,
    TYPE_I64_BINOP,
    TYPE_I64_BINOP,
    TYPE_F64_BINOP,
  ];
  const checkedAddBody = buildCheckedAddI64Body();
  const checkedSubBody = buildCheckedSubI64Body();
  const checkedMulBody = buildCheckedMulI64Body();
  const checkedDivF64Body = buildCheckedDivF64Body();
  const fnBodies: number[][] = [
    [...encodeULEB128(checkedAddBody.length), ...checkedAddBody],
    [...encodeULEB128(checkedSubBody.length), ...checkedSubBody],
    [...encodeULEB128(checkedMulBody.length), ...checkedMulBody],
    [...encodeULEB128(checkedDivF64Body.length), ...checkedDivF64Body],
  ];

  const watLines: string[] = [
    `(module ;; Manifest Direct WebAssembly Target (${mir.moduleName})`,
    `  (import "env" "print_i32" (func $print_i32 (param i32)))`,
    `  (import "env" "print_f64" (func $print_f64 (param f64)))`,
    `  (import "env" "print_i64" (func $print_i64 (param i64)))`,
    `  (memory (export "memory") 1)`,
    `  ;; Internal checked arithmetic helpers: $__m_add_i64, $__m_sub_i64, $__m_mul_i64, $__m_div_f64 (trap on overflow/div0)`,
  ];

  mir.globals.forEach((g, idx) => {
    const wt = globalValTypes[idx];
    const tName = wt === WASM_I64 ? 'i64' : wt === WASM_F64 ? 'f64' : 'i32';
    watLines.push(`  (global $${g.name} (mut ${tName}) (${tName}.const 0))`);
  });

  // Pre-resolve all user function signatures so CallFunction return types never guess or fallback
  const fnResolvedReturns = new Map<string, number | 0>();
  const fnParamWasmTypesMap = new Map<string, number[]>();

  for (const fn of mir.functions) {
    const paramTypes: number[] = [];
    for (const p of fn.params) {
      const wt = mapWasmValType(p.type);
      if (wt === null) {
        return fail(
          `Parameter '${p.name}' in '${fn.name}' has type '${formatSemanticType(p.type)}' unsupported by direct WASM target`,
          p.span.line,
          p.span.column,
          'E_WASM_UNSUPPORTED_TYPE'
        );
      }
      paramTypes.push(wt);
    }
    fnParamWasmTypesMap.set(fn.name, paramTypes);

    if (fn.returnType.kind === 'void') {
      fnResolvedReturns.set(fn.name, 0);
    } else if (fn.returnType.kind === 'any') {
      const inferred = inferConcreteReturnFromBody(fn.body);
      if (inferred === 'unsupported') {
        return fail(
          `Inferred return type of '${fn.name}' is unsupported by direct WASM target`,
          fn.span.line,
          fn.span.column,
          'E_WASM_UNSUPPORTED_TYPE'
        );
      }
      fnResolvedReturns.set(fn.name, inferred === null ? 0 : inferred);
    } else {
      const rt = mapWasmValType(fn.returnType);
      if (rt === null) {
        return fail(
          `Return type '${formatSemanticType(fn.returnType)}' of '${fn.name}' is unsupported by direct WASM target`,
          fn.span.line,
          fn.span.column,
          'E_WASM_UNSUPPORTED_TYPE'
        );
      }
      fnResolvedReturns.set(fn.name, rt);
    }
  }

  type BlockFrame = 'other' | 'loop_break' | 'loop_cont';

  for (const fn of mir.functions) {
    const paramWasmTypes = fnParamWasmTypesMap.get(fn.name)!;
    const retValType = fnResolvedReturns.get(fn.name) ?? 0;
    const retWasmTypes: number[] = retValType === 0 ? [] : [retValType];

    const typeIdx = typeEntries.length;
    typeEntries.push([
      0x60,
      ...encodeULEB128(paramWasmTypes.length),
      ...paramWasmTypes,
      ...encodeULEB128(retWasmTypes.length),
      ...retWasmTypes,
    ]);
    fnTypeIndices.push(typeIdx);

    // Local slots >= fn.params.length: NEVER fall back to WASM_I64
    const extraLocals: number[] = [];
    for (let i = fn.params.length; i < fn.locals.length; i++) {
      const loc = fn.locals[i];
      const lt = mapWasmValType(loc.type);
      if (lt === null) {
        return fail(
          `Local '${loc.name}' in '${fn.name}' has non-numeric type '${formatSemanticType(loc.type)}' unsupported by direct WASM target`,
          loc.span.line,
          loc.span.column,
          'E_WASM_UNSUPPORTED_TYPE'
        );
      }
      extraLocals.push(lt);
    }

    const code: number[] = [];
    const blockStack: BlockFrame[] = [];
    let unsupportedErr: { msg: string; line: number; col: number; code: string } | null = null;

    const setErr = (msg: string, line: number, col: number, errCode = 'E_WASM_UNSUPPORTED_CONSTRUCT') => {
      if (!unsupportedErr) {
        unsupportedErr = { msg, line, col, code: errCode };
      }
    };

    const emitExpr = (expr: MIRExpr): number => {
      if (unsupportedErr) return WASM_I64;
      switch (expr.kind) {
        case 'ConstInt':
          code.push(0x42, ...encodeSLEB128BigInt(expr.value)); // i64.const
          return WASM_I64;
        case 'ConstFloat':
          code.push(0x44, ...encodeF64LE(expr.value)); // f64.const
          return WASM_F64;
        case 'ConstBool':
          code.push(0x41, ...encodeSLEB128BigInt(expr.value ? 1n : 0n)); // i32.const
          return WASM_I32;
        case 'ConstVoid':
          return 0;
        case 'LoadLocal': {
          code.push(0x20, ...encodeULEB128(expr.slot)); // local.get
          if (expr.slot < fn.params.length) {
            return paramWasmTypes[expr.slot];
          }
          const extra = extraLocals[expr.slot - fn.params.length];
          if (extra === undefined) {
            setErr(`Local slot ${expr.slot} ('${expr.name}') missing type in WASM target`, expr.span.line, expr.span.column, 'E_WASM_INTERNAL');
            return WASM_I64;
          }
          return extra;
        }
        case 'LoadGlobal': {
          code.push(0x23, ...encodeULEB128(expr.slot)); // global.get
          const gt = globalValTypes[expr.slot];
          if (gt === undefined) {
            setErr(`Global slot ${expr.slot} ('${expr.name}') missing in WASM target`, expr.span.line, expr.span.column, 'E_WASM_INTERNAL');
            return WASM_I64;
          }
          return gt;
        }
        case 'Unary': {
          if (expr.op === '-') {
            if (expr.operand.type.kind === 'f64') {
              emitExpr(expr.operand);
              code.push(0x9a); // f64.neg
              return WASM_F64;
            }
            // Checked i64 negation: 0 - operand via checked sub (traps on -i64::MIN)
            code.push(0x42, 0x00); // i64.const 0
            emitExpr(expr.operand);
            code.push(0x10, ...encodeULEB128(FN_CHECKED_SUB_I64));
            return WASM_I64;
          }
          emitExpr(expr.operand);
          code.push(0x45); // i32.eqz
          return WASM_I32;
        }
        case 'Cast': {
          const ot = emitExpr(expr.operand);
          if (expr.castKind === 'i64_to_f64') {
            if (ot === WASM_I64) code.push(0xb9); // f64.convert_i64_s
            return WASM_F64;
          }
          if (expr.castKind === 'f64_to_i64') {
            if (ot === WASM_F64) code.push(0xb0); // i64.trunc_f64_s (traps natively on NaN/Inf/overflow)
            return WASM_I64;
          }
          setErr(
            `String conversion 'to_str' requires heap strings (use Manifest VM target)`,
            expr.span.line,
            expr.span.column,
            'E_WASM_UNSUPPORTED_TYPE'
          );
          return WASM_I32;
        }
        case 'Binary': {
          if (expr.op === '&&') {
            emitExpr(expr.left);
            code.push(0x04, WASM_I32);
            blockStack.push('other');
            emitExpr(expr.right);
            code.push(0x05, 0x41, 0x00, 0x0b);
            blockStack.pop();
            return WASM_I32;
          }
          if (expr.op === '||') {
            emitExpr(expr.left);
            code.push(0x04, WASM_I32);
            blockStack.push('other');
            code.push(0x41, 0x01, 0x05);
            emitExpr(expr.right);
            code.push(0x0b);
            blockStack.pop();
            return WASM_I32;
          }

          const lt = emitExpr(expr.left);
          const rt = emitExpr(expr.right);
          if (lt === WASM_I64 && rt === WASM_I64) {
            switch (expr.op) {
              case '+':
                code.push(0x10, ...encodeULEB128(FN_CHECKED_ADD_I64));
                return WASM_I64;
              case '-':
                code.push(0x10, ...encodeULEB128(FN_CHECKED_SUB_I64));
                return WASM_I64;
              case '*':
                code.push(0x10, ...encodeULEB128(FN_CHECKED_MUL_I64));
                return WASM_I64;
              case '/':
                code.push(0x7f); // i64.div_s traps natively on /0 and MIN/-1
                return WASM_I64;
              case '%':
                code.push(0x81); // i64.rem_s traps natively on %0
                return WASM_I64;
              case '==':
                code.push(0x51);
                return WASM_I32;
              case '!=':
                code.push(0x52);
                return WASM_I32;
              case '<':
                code.push(0x53);
                return WASM_I32;
              case '<=':
                code.push(0x57);
                return WASM_I32;
              case '>':
                code.push(0x55);
                return WASM_I32;
              case '>=':
                code.push(0x59);
                return WASM_I32;
            }
          } else if (lt === WASM_F64 && rt === WASM_F64) {
            switch (expr.op) {
              case '+':
                code.push(0xa0);
                return WASM_F64;
              case '-':
                code.push(0xa1);
                return WASM_F64;
              case '*':
                code.push(0xa2);
                return WASM_F64;
              case '/':
                code.push(0x10, ...encodeULEB128(FN_CHECKED_DIV_F64));
                return WASM_F64;
              case '==':
                code.push(0x61);
                return WASM_I32;
              case '!=':
                code.push(0x62);
                return WASM_I32;
              case '<':
                code.push(0x63);
                return WASM_I32;
              case '<=':
                code.push(0x65);
                return WASM_I32;
              case '>':
                code.push(0x64);
                return WASM_I32;
              case '>=':
                code.push(0x66);
                return WASM_I32;
            }
          } else if (lt === WASM_I32 && rt === WASM_I32) {
            if (expr.op === '==') {
              code.push(0x46);
              return WASM_I32;
            }
            if (expr.op === '!=') {
              code.push(0x47);
              return WASM_I32;
            }
          }
          setErr(
            `Binary operator '${expr.op}' on operands unsupported in direct WASM target`,
            expr.span.line,
            expr.span.column
          );
          return WASM_I32;
        }
        case 'CallFunction': {
          for (const a of expr.args) emitExpr(a);
          const calleeWasmIdx = fnIndices.get(expr.callee);
          if (calleeWasmIdx === undefined) {
            setErr(`Unknown function '${expr.callee}' in WASM target`, expr.span.line, expr.span.column);
            return WASM_I32;
          }
          code.push(0x10, ...encodeULEB128(calleeWasmIdx));
          return fnResolvedReturns.get(expr.callee) ?? 0;
        }
        case 'CallIntrinsic': {
          if (expr.capability && expr.capability !== 'pure' && expr.capability !== 'none') {
            if (mir.denies.some((d) => capabilityCovers(d, expr.capability))) {
              setErr(`Capability '${expr.capability}' required by '${expr.symbol}' is explicitly denied`, expr.span.line, expr.span.column, 'E_WASM_CAPABILITY_DENIED');
              return 0;
            }
            const implicitConsole = expr.capability === 'console' && mir.requires.length === 0;
            const explicitlyRequired = mir.requires.some((r) => capabilityCovers(r, expr.capability));
            if (!implicitConsole && !explicitlyRequired) {
              setErr(`Intrinsic '${expr.symbol}' requires undeclared capability '${expr.capability}'`, expr.span.line, expr.span.column, 'E_WASM_CAPABILITY_REQUIRED');
              return 0;
            }
          }
          if (expr.symbol === 'console.print') {
            for (const a of expr.args) {
              const at = emitExpr(a);
              if (at === WASM_I64) {
                code.push(0x10, ...encodeULEB128(IMPORT_PRINT_I64));
              } else if (at === WASM_F64) {
                code.push(0x10, ...encodeULEB128(IMPORT_PRINT_F64));
              } else if (at === WASM_I32) {
                code.push(0x10, ...encodeULEB128(IMPORT_PRINT_I32));
              } else {
                setErr(`Cannot print non-numeric argument on direct WASM target`, expr.span.line, expr.span.column);
                return 0;
              }
            }
            return 0;
          }
          if (expr.symbol === 'std::math::sqrt' && expr.args.length === 1) {
            emitExpr(expr.args[0]);
            code.push(0x9f); // f64.sqrt
            return WASM_F64;
          }
          if (expr.symbol === 'std::math::abs_f64' && expr.args.length === 1) {
            emitExpr(expr.args[0]);
            code.push(0x99); // f64.abs
            return WASM_F64;
          }
          if (expr.symbol === 'std::conv::to_f64' && expr.args.length === 1) {
            emitExpr(expr.args[0]);
            code.push(0xb9); // f64.convert_i64_s
            return WASM_F64;
          }
          if (expr.symbol === 'std::conv::to_i64' && expr.args.length === 1) {
            emitExpr(expr.args[0]);
            code.push(0xb0); // i64.trunc_f64_s
            return WASM_I64;
          }
          setErr(
            `Host/stdlib intrinsic '${expr.symbol}' is not supported by direct WASM target (use Manifest VM .mbc or Native target)`,
            expr.span.line,
            expr.span.column,
            'E_WASM_UNSUPPORTED_INTRINSIC'
          );
          return 0;
        }
        default:
          setErr(
            `Construct '${expr.kind}' requires heap/runtime support unsupported in direct WASM target (use Manifest VM .mbc)`,
            expr.span.line,
            expr.span.column
          );
          return 0;
      }
    };

    const emitStmts = (stmts: MIRStmt[]): void => {
      for (const s of stmts) {
        if (unsupportedErr) return;
        switch (s.kind) {
          case 'StoreLocal': {
            emitExpr(s.value);
            code.push(0x21, ...encodeULEB128(s.slot));
            break;
          }
          case 'StoreGlobal': {
            emitExpr(s.value);
            code.push(0x24, ...encodeULEB128(s.slot));
            break;
          }
          case 'ExprStmt': {
            const rt = emitExpr(s.expr);
            if (rt !== 0) {
              code.push(0x1a); // drop
            }
            break;
          }
          case 'If': {
            emitExpr(s.condition);
            code.push(0x04, WASM_VOID_BLOCK);
            blockStack.push('other');
            emitStmts(s.thenBranch);
            if (s.elseBranch.length > 0) {
              code.push(0x05);
              emitStmts(s.elseBranch);
            }
            code.push(0x0b);
            blockStack.pop();
            break;
          }
          case 'While': {
            code.push(0x02, WASM_VOID_BLOCK);
            blockStack.push('loop_break');
            code.push(0x03, WASM_VOID_BLOCK);
            blockStack.push('loop_cont');

            emitExpr(s.condition);
            code.push(0x45); // i32.eqz
            code.push(0x0d, ...encodeULEB128(1)); // br_if 1 ($break)

            emitStmts(s.body);
            code.push(0x0c, ...encodeULEB128(0)); // br 0 ($cont)

            code.push(0x0b);
            blockStack.pop();
            code.push(0x0b);
            blockStack.pop();
            break;
          }
          case 'Break': {
            const depth = findRelativeDepth(blockStack, 'loop_break');
            if (depth < 0) {
              setErr(`'break' statement outside of loop in '${fn.name}'`, s.span.line, s.span.column, 'E_WASM_INVALID_CONTROL_FLOW');
              break;
            }
            code.push(0x0c, ...encodeULEB128(depth));
            break;
          }
          case 'Continue': {
            const depth = findRelativeDepth(blockStack, 'loop_cont');
            if (depth < 0) {
              setErr(`'continue' statement outside of loop in '${fn.name}'`, s.span.line, s.span.column, 'E_WASM_INVALID_CONTROL_FLOW');
              break;
            }
            code.push(0x0c, ...encodeULEB128(depth));
            break;
          }
          case 'Return': {
            if (s.value && retWasmTypes.length > 0) {
              emitExpr(s.value);
            }
            code.push(0x0f);
            break;
          }
          case 'Match': {
            const st = emitExpr(s.subject);
            code.push(0x21, ...encodeULEB128(s.tempSlot));
            code.push(0x02, WASM_VOID_BLOCK);
            blockStack.push('other');
            for (const arm of s.arms) {
              if (arm.pattern.kind === 'Wildcard') {
                emitStmts(arm.body);
                code.push(0x0c, ...encodeULEB128(0));
              } else if (arm.pattern.kind === 'Literal') {
                code.push(0x20, ...encodeULEB128(s.tempSlot));
                if (arm.pattern.litKind === 'i64' && st === WASM_I64) {
                  code.push(0x42, ...encodeSLEB128BigInt(BigInt(arm.pattern.value as any)), 0x51);
                } else if (arm.pattern.litKind === 'bool' && st === WASM_I32) {
                  code.push(0x41, (arm.pattern.value as boolean) ? 1 : 0, 0x46);
                } else {
                  setErr(`Match pattern '${arm.pattern.litKind}' unsupported in direct WASM target`, arm.span.line, arm.span.column);
                  break;
                }
                code.push(0x04, WASM_VOID_BLOCK);
                blockStack.push('other');
                emitStmts(arm.body);
                code.push(0x0c, ...encodeULEB128(1));
                code.push(0x0b);
                blockStack.pop();
              } else {
                setErr(`Enum variant pattern matching requires Manifest VM (.mbc)`, arm.span.line, arm.span.column);
                break;
              }
            }
            code.push(0x0b);
            blockStack.pop();
            break;
          }
          default:
            setErr(
              `Statement '${s.kind}' requires heap runtime support (use Manifest VM .mbc target)`,
              s.span.line,
              s.span.column
            );
            break;
        }
      }
    };

    const initWasmIdx = fnIndices.get('__init__');
    if (fn.isEntry && initWasmIdx !== undefined && fn.name !== '__init__') {
      code.push(0x10, ...encodeULEB128(initWasmIdx));
    }

    emitStmts(fn.body);
    if (unsupportedErr) {
      const errInfo: { msg: string; line: number; col: number; code: string } = unsupportedErr;
      return fail(errInfo.msg, errInfo.line, errInfo.col, errInfo.code);
    }

    if (retWasmTypes.length === 1) {
      if (retWasmTypes[0] === WASM_I64) code.push(0x42, 0x00);
      else if (retWasmTypes[0] === WASM_F64) code.push(0x44, ...encodeF64LE(0));
      else code.push(0x41, 0x00);
    }
    code.push(0x0b);

    const localDecls: number[] = [...encodeULEB128(extraLocals.length)];
    for (const lt of extraLocals) {
      localDecls.push(0x01, lt);
    }

    const fullBody = [...localDecls, ...code];
    fnBodies.push([...encodeULEB128(fullBody.length), ...fullBody]);

    const watParams = paramWasmTypes
      .map((t, idx) => `(param $${fn.params[idx].name} ${t === WASM_I64 ? 'i64' : t === WASM_F64 ? 'f64' : 'i32'})`)
      .join(' ');
    const watResult =
      retWasmTypes.length === 1
        ? ` (result ${retWasmTypes[0] === WASM_I64 ? 'i64' : retWasmTypes[0] === WASM_F64 ? 'f64' : 'i32'})`
        : '';
    watLines.push(
      `  (func $${fn.name}${fn.exported || fn.isEntry ? ` (export "${fn.isEntry && fn.name === '__script__' ? 'main' : fn.name}")` : ''} ${watParams}${watResult} ;; ${code.length} bytes)`
    );
  }
  watLines.push(`)`);

  // Assemble W3C WebAssembly v1.0 Binary
  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Section 1: Type
  const secTypePayload: number[] = [...encodeULEB128(typeEntries.length)];
  for (const te of typeEntries) secTypePayload.push(...te);
  out.push(...encodeSection(1, secTypePayload));

  // Section 2: Import
  const importsList: number[][] = [
    [...encodeStr('env'), ...encodeStr('print_i32'), 0x00, ...encodeULEB128(0)],
    [...encodeStr('env'), ...encodeStr('print_f64'), 0x00, ...encodeULEB128(1)],
    [...encodeStr('env'), ...encodeStr('print_i64'), 0x00, ...encodeULEB128(2)],
  ];
  const secImportPayload: number[] = [...encodeULEB128(importsList.length)];
  for (const imp of importsList) secImportPayload.push(...imp);
  out.push(...encodeSection(2, secImportPayload));

  // Section 3: Function
  const secFuncPayload: number[] = [...encodeULEB128(fnTypeIndices.length)];
  for (const ti of fnTypeIndices) secFuncPayload.push(...encodeULEB128(ti));
  out.push(...encodeSection(3, secFuncPayload));

  // Section 5: Memory (1 page)
  out.push(...encodeSection(5, [0x01, 0x00, 0x01]));

  // Section 6: Global
  if (globalValTypes.length > 0) {
    const secGlobPayload: number[] = [...encodeULEB128(globalValTypes.length)];
    for (const gt of globalValTypes) {
      secGlobPayload.push(gt, 0x01);
      if (gt === WASM_I64) secGlobPayload.push(0x42, 0x00, 0x0b);
      else if (gt === WASM_F64) secGlobPayload.push(0x44, ...encodeF64LE(0), 0x0b);
      else secGlobPayload.push(0x41, 0x00, 0x0b);
    }
    out.push(...encodeSection(6, secGlobPayload));
  }

  // Section 7: Export
  const exportsPayload: number[][] = [[...encodeStr('memory'), 0x02, 0x00]];
  const exportedNames = new Set<string>(['memory']);
  mir.functions.forEach((fn, idx) => {
    const wasmFnIdx = USER_FN_BASE + idx;
    if (fn.isEntry && !exportedNames.has('main')) {
      exportsPayload.push([...encodeStr('main'), 0x00, ...encodeULEB128(wasmFnIdx)]);
      exportedNames.add('main');
    }
    if ((fn.exported || !fn.isSynthetic) && !exportedNames.has(fn.name)) {
      exportsPayload.push([...encodeStr(fn.name), 0x00, ...encodeULEB128(wasmFnIdx)]);
      exportedNames.add(fn.name);
    }
  });
  const secExport: number[] = [...encodeULEB128(exportsPayload.length)];
  for (const ex of exportsPayload) secExport.push(...ex);
  out.push(...encodeSection(7, secExport));

  // Section 10: Code
  const secCodePayload: number[] = [...encodeULEB128(fnBodies.length)];
  for (const fb of fnBodies) secCodePayload.push(...fb);
  out.push(...encodeSection(10, secCodePayload));

  // Custom "name" section (section id = 0) for module & function debug names
  const fnNamesEntries: Array<[number, string]> = [
    [0, 'env.print_i32'],
    [1, 'env.print_f64'],
    [2, 'env.print_i64'],
    [3, '__m_add_i64'],
    [4, '__m_sub_i64'],
    [5, '__m_mul_i64'],
    [6, '__m_div_f64'],
  ];
  mir.functions.forEach((fn, idx) => {
    fnNamesEntries.push([USER_FN_BASE + idx, fn.name]);
  });
  const fnNamesSubPayload: number[] = [...encodeULEB128(fnNamesEntries.length)];
  for (const [idx, nm] of fnNamesEntries) {
    fnNamesSubPayload.push(...encodeULEB128(idx), ...encodeStr(nm));
  }
  const modNameBytes = encodeStr(mir.moduleName);
  const customNamePayload: number[] = [
    ...encodeStr('name'),
    0x00, ...encodeULEB128(modNameBytes.length), ...modNameBytes, // module name subsection
    0x01, ...encodeULEB128(fnNamesSubPayload.length), ...fnNamesSubPayload, // function names subsection
  ];
  out.push(...encodeSection(0, customNamePayload));

  const wasmBytes = new Uint8Array(out);
  const validated = typeof WebAssembly !== 'undefined' ? WebAssembly.validate(wasmBytes as BufferSource) : false;

  if (!validated) {
    diagnostics.push({
      code: 'E_WASM_VALIDATION_FAILED',
      severity: 'error',
      message:
        typeof WebAssembly === 'undefined'
          ? 'WebAssembly runtime is unavailable in this environment to validate .wasm binary'
          : 'Emitted WebAssembly module failed WebAssembly.validate()',
      line: 1,
      column: 1,
    });
    return { success: false, wasmBytes, watText: watLines.join('\n'), validated: false, diagnostics };
  }

  return {
    success: true,
    wasmBytes,
    watText: watLines.join('\n'),
    validated: true,
    diagnostics,
  };
}

function findRelativeDepth(stack: Array<'other' | 'loop_break' | 'loop_cont'>, target: 'loop_break' | 'loop_cont'): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] === target) {
      return stack.length - 1 - i;
    }
  }
  return -1;
}

function inferConcreteReturnFromBody(stmts: MIRStmt[]): number | null | 'unsupported' {
  for (const s of stmts) {
    if (s.kind === 'Return' && s.value) {
      const wt = mapWasmValType(s.value.type);
      return wt === null ? 'unsupported' : wt;
    }
    if (s.kind === 'If') {
      const t = inferConcreteReturnFromBody(s.thenBranch);
      if (t !== null) return t;
      const e = inferConcreteReturnFromBody(s.elseBranch);
      if (e !== null) return e;
    }
  }
  return null;
}
