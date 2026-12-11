import {
  ContractMIR,
  MIRContractMethod,
  MIRExpr,
  MIRFunction,
  MIRModule,
  MIRStmt,
} from '../ir/typed-ir.ts';
import {
  capabilityCovers,
  capabilityOverlaps,
  HostExecutionContext,
  HostProviderRegistry,
  HostProviderUsageStats,
  HostTypedValue,
} from './host-providers.ts';
import { checkedF64ToI64 } from '../stdlib/num-conv.ts';
import type { SemanticType } from '../semantics/types.ts';

export type SemValue =
  | { kind: 'void' }
  | { kind: 'i64'; value: bigint }
  | { kind: 'f64'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'str'; value: string }
  | { kind: 'array'; items: SemValue[] }
  | { kind: 'map'; entries: Map<string, SemValue> }
  | { kind: 'struct'; structName: string; fields: SemValue[] }
  | { kind: 'enum'; enumName: string; variantName: string; variantTag: number; payload: SemValue[] };

const V_VOID: SemValue = { kind: 'void' };
const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

export interface SemanticEvalOptions {
  grantedCapabilities?: string[];
  maxSteps?: number;
  maxCallDepth?: number;
  virtualFiles?: Record<string, string>;
  networkHandler?: (url: string) => string;
  dbHandler?: (query: string) => string;
  fixedTimestampMs?: number;
}

export interface SemanticEvalResult {
  ok: boolean;
  returnValue: string;
  returnType: string;
  stdout: string[];
  steps: number;
  error?: string;
  virtualFiles: Record<string, string>;
}

class EvalAbort extends Error {
  constructor(message: string) {
    super(message);
  }
}

type FlowSignal =
  | { kind: 'none' }
  | { kind: 'break' }
  | { kind: 'continue' }
  | { kind: 'return'; value: SemValue };

export function formatSemValue(v: SemValue, active: Set<object> = new Set()): string {
  switch (v.kind) {
    case 'void':
      return 'void';
    case 'i64':
      return v.value.toString();
    case 'f64':
      return Number.isInteger(v.value) ? `${v.value}.0` : String(v.value);
    case 'bool':
      return v.value ? 'true' : 'false';
    case 'str':
      return v.value;
    case 'array': {
      if (active.has(v)) return '<Cycle>';
      active.add(v);
      const formatted = `[${v.items.map((it) => formatSemValue(it, active)).join(', ')}]`;
      active.delete(v);
      return formatted;
    }
    case 'map': {
      if (active.has(v)) return '<Cycle>';
      active.add(v);
      const sorted = Array.from(v.entries.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const formatted = `{${sorted.map(([k, val]) => `${k}: ${formatSemValue(val, active)}`).join(', ')}}`;
      active.delete(v);
      return formatted;
    }
    case 'struct': {
      if (active.has(v)) return '<Cycle>';
      active.add(v);
      const formatted = `${v.structName} { ${v.fields.map((f) => formatSemValue(f, active)).join(', ')} }`;
      active.delete(v);
      return formatted;
    }
    case 'enum': {
      if (active.has(v)) return '<Cycle>';
      active.add(v);
      const formatted =
        v.payload.length === 0
          ? `${v.enumName}::${v.variantName}`
          : `${v.enumName}::${v.variantName}(${v.payload.map((p) => formatSemValue(p, active)).join(', ')})`;
      active.delete(v);
      return formatted;
    }
  }
}

function valuesEqual(a: SemValue, b: SemValue): boolean {
  const worklist: Array<{ left: SemValue; right: SemValue }> = [{ left: a, right: b }];
  const objIds = new WeakMap<object, number>();
  let nextObjId = 1;
  const getId = (obj: object): number => {
    let id = objIds.get(obj);
    if (!id) {
      id = nextObjId++;
      objIds.set(obj, id);
    }
    return id;
  };
  const visitedPairs = new Set<string>();

  while (worklist.length > 0) {
    const { left, right } = worklist.pop()!;
    if (left.kind !== right.kind) return false;

    switch (left.kind) {
      case 'void':
        break;
      case 'i64':
        if (left.value !== (right as typeof left).value) return false;
        break;
      case 'f64':
        if (left.value !== (right as typeof left).value) return false;
        break;
      case 'bool':
        if (left.value !== (right as typeof left).value) return false;
        break;
      case 'str':
        if (left.value !== (right as typeof left).value) return false;
        break;
      case 'array': {
        const rb = right as typeof left;
        if (left === rb) break;
        const pairKey = `${getId(left)}:${getId(rb)}`;
        if (visitedPairs.has(pairKey)) break;
        visitedPairs.add(pairKey);
        if (left.items.length !== rb.items.length) return false;
        for (let i = 0; i < left.items.length; i++) {
          worklist.push({ left: left.items[i], right: rb.items[i] });
        }
        break;
      }
      case 'map': {
        const rb = right as typeof left;
        if (left === rb) break;
        const pairKey = `${getId(left)}:${getId(rb)}`;
        if (visitedPairs.has(pairKey)) break;
        visitedPairs.add(pairKey);
        if (left.entries.size !== rb.entries.size) return false;
        for (const [k, valA] of left.entries.entries()) {
          if (!rb.entries.has(k)) return false;
          worklist.push({ left: valA, right: rb.entries.get(k)! });
        }
        break;
      }
      case 'struct': {
        const rb = right as typeof left;
        if (left === rb) break;
        const pairKey = `${getId(left)}:${getId(rb)}`;
        if (visitedPairs.has(pairKey)) break;
        visitedPairs.add(pairKey);
        if (left.structName !== rb.structName || left.fields.length !== rb.fields.length) {
          return false;
        }
        for (let i = 0; i < left.fields.length; i++) {
          worklist.push({ left: left.fields[i], right: rb.fields[i] });
        }
        break;
      }
      case 'enum': {
        const rb = right as typeof left;
        if (left === rb) break;
        const pairKey = `${getId(left)}:${getId(rb)}`;
        if (visitedPairs.has(pairKey)) break;
        visitedPairs.add(pairKey);
        if (
          left.enumName !== rb.enumName ||
          left.variantTag !== rb.variantTag ||
          left.payload.length !== rb.payload.length
        ) {
          return false;
        }
        for (let i = 0; i < left.payload.length; i++) {
          worklist.push({ left: left.payload[i], right: rb.payload[i] });
        }
        break;
      }
    }
  }
  return true;
}

function checkI64(n: bigint, op: string): bigint {
  if (n < I64_MIN || n > I64_MAX) {
    throw new EvalAbort(`Integer overflow in i64 '${op}'`);
  }
  return n;
}

/**
 * Deterministic TypeScript reference evaluator over Typed Manifest IR (MIRModule).
 * Used as an independent oracle to cross-verify the Rust Manifest Virtual Machine (`mvm`).
 */
export function evaluateMIRModule(
  mir: MIRModule,
  options: SemanticEvalOptions = {}
): SemanticEvalResult {
  const maxSteps = options.maxSteps ?? 500_000;
  const maxCallDepth = options.maxCallDepth ?? 256;
  const granted = new Set(options.grantedCapabilities ?? ['console']);
  const vfs: Record<string, string> = { ...(options.virtualFiles || {}) };
  const stdout: string[] = [];
  let steps = 0;

  const fnMap = new Map<string, MIRFunction>();
  for (const fn of mir.functions) {
    fnMap.set(fn.name, fn);
  }

  const globals: SemValue[] = mir.globals.map(() => V_VOID);
  const globalInitialized: boolean[] = mir.globals.map(() => false);

  const checkCapability = (cap: string, sym: string): void => {
    const checkRes = HostProviderRegistry.getDefault().checkCapabilityAccess(cap, sym, {
      moduleName: mir.moduleName,
      moduleRequires: mir.requires,
      moduleDenies: mir.denies,
      grantedCapabilities: granted,
    });
    if (!checkRes.ok) {
      throw new EvalAbort(checkRes.error);
    }
  };

  const hostUsage: HostProviderUsageStats = {
    callsByProvider: {},
    bytesByProvider: {},
  };
  const hostCtx: HostExecutionContext = {
    moduleName: mir.moduleName,
    moduleRequires: mir.requires,
    moduleProvides: mir.provides,
    moduleDenies: mir.denies,
    grantedCapabilities: granted,
    virtualFiles: vfs,
    stdout,
    networkHandler: options.networkHandler,
    dbHandler: options.dbHandler,
    fixedTimestampMs: options.fixedTimestampMs,
    usage: hostUsage,
  };

  for (const d of mir.denies) {
    if (mir.requires.some((r) => capabilityOverlaps(d, r))) {
      throw new EvalAbort(`Capability conflict: module requires capability denied by '${d}'`);
    }
    if (mir.provides.some((p) => capabilityOverlaps(d, p))) {
      throw new EvalAbort(`Capability conflict: module provides capability denied by '${d}'`);
    }
    if (Array.from(granted).some((g) => capabilityCovers(d, g))) {
      throw new EvalAbort(`Execution denied by module policy for capability '${d}'`);
    }
  }

  const step = (): void => {
    steps++;
    if (steps > maxSteps) {
      throw new EvalAbort(`Execution step limit (${maxSteps}) exceeded`);
    }
  };

  const callFn = (name: string, args: SemValue[], depth: number): SemValue => {
    if (depth > maxCallDepth) {
      throw new EvalAbort(`Call stack depth limit (${maxCallDepth}) exceeded`);
    }
    const fn = fnMap.get(name);
    if (!fn) {
      throw new EvalAbort(`Undefined function '${name}'`);
    }
    const locals: SemValue[] = fn.locals.map(() => V_VOID);
    for (let i = 0; i < args.length; i++) {
      locals[i] = args[i];
    }
    const sig = execBlock(fn.body, locals, depth);
    if (sig.kind === 'return') return sig.value;
    return V_VOID;
  };

  const execBlock = (stmts: MIRStmt[], locals: SemValue[], depth: number): FlowSignal => {
    for (const stmt of stmts) {
      step();
      switch (stmt.kind) {
        case 'StoreLocal':
          locals[stmt.slot] = evalExpr(stmt.value, locals, depth);
          break;
        case 'StoreGlobal':
          globals[stmt.slot] = evalExpr(stmt.value, locals, depth);
          globalInitialized[stmt.slot] = true;
          break;
        case 'ArraySet': {
          const arr = evalExpr(stmt.array, locals, depth);
          const idx = evalExpr(stmt.index, locals, depth);
          const val = evalExpr(stmt.value, locals, depth);
          if (arr.kind !== 'array' || idx.kind !== 'i64') {
            throw new EvalAbort('Type mismatch in ArraySet');
          }
          const n = Number(idx.value);
          if (n < 0 || n >= arr.items.length) {
            throw new EvalAbort(`Array index ${n} out of bounds (length ${arr.items.length})`);
          }
          arr.items[n] = val;
          break;
        }
        case 'MapSetStmt': {
          const map = evalExpr(stmt.map, locals, depth);
          const key = evalExpr(stmt.key, locals, depth);
          const val = evalExpr(stmt.value, locals, depth);
          if (map.kind !== 'map') throw new EvalAbort('Type mismatch in MapSet');
          map.entries.set(formatSemValue(key), val);
          break;
        }
        case 'FieldSet': {
          const obj = evalExpr(stmt.object, locals, depth);
          const val = evalExpr(stmt.value, locals, depth);
          if (obj.kind !== 'struct') throw new EvalAbort('Type mismatch in FieldSet');
          obj.fields[stmt.fieldIndex] = val;
          break;
        }
        case 'ExprStmt':
          evalExpr(stmt.expr, locals, depth);
          break;
        case 'If': {
          const cond = evalExpr(stmt.condition, locals, depth);
          if (cond.kind !== 'bool') throw new EvalAbort('If condition must be bool');
          const sig = execBlock(cond.value ? stmt.thenBranch : stmt.elseBranch, locals, depth);
          if (sig.kind !== 'none') return sig;
          break;
        }
        case 'While': {
          while (true) {
            step();
            const cond = evalExpr(stmt.condition, locals, depth);
            if (cond.kind !== 'bool') throw new EvalAbort('While condition must be bool');
            if (!cond.value) break;
            const sig = execBlock(stmt.body, locals, depth);
            if (sig.kind === 'break') break;
            if (sig.kind === 'return') return sig;
          }
          break;
        }
        case 'Break':
          return { kind: 'break' };
        case 'Continue':
          return { kind: 'continue' };
        case 'Return':
          return {
            kind: 'return',
            value: stmt.value ? evalExpr(stmt.value, locals, depth) : V_VOID,
          };
        case 'ContractStateSet':
        case 'StateMapSet':
        case 'StateMapRemove':
        case 'EmitEvent':
        case 'TokenDeposit':
        case 'TokenTransfer':
          throw new EvalAbort(
            `Contract operation '${stmt.kind}' requires ContractExecutionSession`
          );
        case 'CheckFail': {
          const cond = evalExpr(stmt.condition, locals, depth);
          if (cond.kind !== 'bool') {
            throw new EvalAbort('check condition must evaluate to bool');
          }
          if (!cond.value) {
            const evalArgs = stmt.args.map((a) => formatSemValue(evalExpr(a, locals, depth)));
            throw new EvalAbort(
              `${stmt.errorName}(${evalArgs.join(', ')})`
            );
          }
          break;
        }
        case 'Match': {
          const subj = evalExpr(stmt.subject, locals, depth);
          locals[stmt.tempSlot] = subj;
          for (const arm of stmt.arms) {
            let matched = false;
            if (arm.pattern.kind === 'Wildcard') {
              matched = true;
            } else if (arm.pattern.kind === 'Literal') {
              if (arm.pattern.litKind === 'i64' && subj.kind === 'i64') {
                matched = subj.value === arm.pattern.value;
              } else if (arm.pattern.litKind === 'f64' && subj.kind === 'f64') {
                matched = subj.value === arm.pattern.value;
              } else if (arm.pattern.litKind === 'bool' && subj.kind === 'bool') {
                matched = subj.value === arm.pattern.value;
              } else if (arm.pattern.litKind === 'str' && subj.kind === 'str') {
                matched = subj.value === arm.pattern.value;
              }
            } else if (arm.pattern.kind === 'EnumVariant' && subj.kind === 'enum') {
              if (subj.variantTag === arm.pattern.variantTag) {
                matched = true;
                for (let i = 0; i < arm.pattern.bindingSlots.length; i++) {
                  locals[arm.pattern.bindingSlots[i].slot] = subj.payload[i] || V_VOID;
                }
              }
            }
            if (matched) {
              const sig = execBlock(arm.body, locals, depth);
              if (sig.kind !== 'none') return sig;
              break;
            }
          }
          break;
        }
      }
    }
    return { kind: 'none' };
  };

  const evalExpr = (expr: MIRExpr, locals: SemValue[], depth: number): SemValue => {
    step();
    switch (expr.kind) {
      case 'ConstInt':
        return { kind: 'i64', value: expr.value };
      case 'ConstFloat':
        return { kind: 'f64', value: expr.value };
      case 'ConstBool':
        return { kind: 'bool', value: expr.value };
      case 'ConstStr':
        return { kind: 'str', value: expr.value };
      case 'ConstVoid':
        return V_VOID;
      case 'LoadLocal':
        return locals[expr.slot] || V_VOID;
      case 'LoadGlobal':
        if (!globalInitialized[expr.slot]) {
          throw new EvalAbort(`Read of uninitialized module variable '${expr.name}'`);
        }
        return globals[expr.slot] || V_VOID;
      case 'Unary': {
        const v = evalExpr(expr.operand, locals, depth);
        if (expr.op === '-') {
          if (v.kind === 'i64') return { kind: 'i64', value: checkI64(-v.value, 'neg') };
          if (v.kind === 'f64') return { kind: 'f64', value: -v.value };
        }
        if (expr.op === '!' && v.kind === 'bool') return { kind: 'bool', value: !v.value };
        throw new EvalAbort('Invalid unary operand');
      }
      case 'Cast': {
        const v = evalExpr(expr.operand, locals, depth);
        if (expr.castKind === 'i64_to_f64' && v.kind === 'i64') {
          return { kind: 'f64', value: Number(v.value) };
        }
        if (expr.castKind === 'f64_to_i64' && v.kind === 'f64') {
          try {
            return { kind: 'i64', value: checkedF64ToI64(v.value) };
          } catch (err: any) {
            throw new EvalAbort(err?.message || `Numeric conversion trap (${v.value})`);
          }
        }
        return { kind: 'str', value: formatSemValue(v) };
      }
      case 'Binary': {
        if (expr.op === '&&') {
          const l = evalExpr(expr.left, locals, depth);
          if (l.kind !== 'bool') throw new EvalAbort('Expected bool');
          if (!l.value) return { kind: 'bool', value: false };
          const r = evalExpr(expr.right, locals, depth);
          if (r.kind !== 'bool') throw new EvalAbort('Expected bool');
          return r;
        }
        if (expr.op === '||') {
          const l = evalExpr(expr.left, locals, depth);
          if (l.kind !== 'bool') throw new EvalAbort('Expected bool');
          if (l.value) return { kind: 'bool', value: true };
          const r = evalExpr(expr.right, locals, depth);
          if (r.kind !== 'bool') throw new EvalAbort('Expected bool');
          return r;
        }

        const l = evalExpr(expr.left, locals, depth);
        const r = evalExpr(expr.right, locals, depth);

        if (expr.op === '==') return { kind: 'bool', value: valuesEqual(l, r) };
        if (expr.op === '!=') return { kind: 'bool', value: !valuesEqual(l, r) };

        if (l.kind === 'i64' && r.kind === 'i64') {
          switch (expr.op) {
            case '+':
              return { kind: 'i64', value: checkI64(l.value + r.value, 'add') };
            case '-':
              return { kind: 'i64', value: checkI64(l.value - r.value, 'sub') };
            case '*':
              return { kind: 'i64', value: checkI64(l.value * r.value, 'mul') };
            case '/':
              if (r.value === 0n) throw new EvalAbort('Division by zero');
              return { kind: 'i64', value: checkI64(l.value / r.value, 'div') };
            case '%':
              if (r.value === 0n) throw new EvalAbort('Division by zero');
              return { kind: 'i64', value: checkI64(l.value % r.value, 'rem') };
            case '<':
              return { kind: 'bool', value: l.value < r.value };
            case '<=':
              return { kind: 'bool', value: l.value <= r.value };
            case '>':
              return { kind: 'bool', value: l.value > r.value };
            case '>=':
              return { kind: 'bool', value: l.value >= r.value };
          }
        }
        if (l.kind === 'f64' && r.kind === 'f64') {
          switch (expr.op) {
            case '+':
              return { kind: 'f64', value: l.value + r.value };
            case '-':
              return { kind: 'f64', value: l.value - r.value };
            case '*':
              return { kind: 'f64', value: l.value * r.value };
            case '/':
              if (r.value === 0) throw new EvalAbort('Division by zero');
              return { kind: 'f64', value: l.value / r.value };
            case '<':
              return { kind: 'bool', value: l.value < r.value };
            case '<=':
              return { kind: 'bool', value: l.value <= r.value };
            case '>':
              return { kind: 'bool', value: l.value > r.value };
            case '>=':
              return { kind: 'bool', value: l.value >= r.value };
          }
        }
        if (expr.op === '+' && (l.kind === 'str' || r.kind === 'str')) {
          return { kind: 'str', value: formatSemValue(l) + formatSemValue(r) };
        }
        if (l.kind === 'str' && r.kind === 'str') {
          switch (expr.op) {
            case '<':
              return { kind: 'bool', value: l.value < r.value };
            case '<=':
              return { kind: 'bool', value: l.value <= r.value };
            case '>':
              return { kind: 'bool', value: l.value > r.value };
            case '>=':
              return { kind: 'bool', value: l.value >= r.value };
          }
        }
        throw new EvalAbort(`Unsupported binary operation ${expr.op}`);
      }
      case 'CallFunction': {
        const args = expr.args.map((a) => evalExpr(a, locals, depth));
        return callFn(expr.callee, args, depth + 1);
      }
      case 'CallIntrinsic': {
        checkCapability(expr.capability, expr.symbol);
        const args = expr.args.map((a) => evalExpr(a, locals, depth));
        return evalIntrinsic(expr.symbol, expr.capability, args, hostCtx);
      }
      case 'ArrayNew':
        return { kind: 'array', items: expr.elements.map((e) => evalExpr(e, locals, depth)) };
      case 'ArrayGet': {
        const arr = evalExpr(expr.array, locals, depth);
        const idx = evalExpr(expr.index, locals, depth);
        if (arr.kind !== 'array' || idx.kind !== 'i64') throw new EvalAbort('Invalid ArrayGet');
        const n = Number(idx.value);
        if (n < 0 || n >= arr.items.length) {
          throw new EvalAbort(`Array index ${n} out of bounds (length ${arr.items.length})`);
        }
        return arr.items[n];
      }
      case 'ArrayLen': {
        const t = evalExpr(expr.target, locals, depth);
        if (t.kind === 'array') return { kind: 'i64', value: BigInt(t.items.length) };
        if (t.kind === 'str') return { kind: 'i64', value: BigInt(Array.from(t.value).length) };
        throw new EvalAbort('Invalid ArrayLen target');
      }
      case 'ArrayPush': {
        const arr = evalExpr(expr.array, locals, depth);
        const val = evalExpr(expr.value, locals, depth);
        if (arr.kind !== 'array') throw new EvalAbort('Invalid ArrayPush');
        arr.items.push(val);
        return V_VOID;
      }
      case 'MapNew': {
        const m = new Map<string, SemValue>();
        for (const e of expr.entries) {
          const k = evalExpr(e.key, locals, depth);
          const v = evalExpr(e.value, locals, depth);
          m.set(formatSemValue(k), v);
        }
        return { kind: 'map', entries: m };
      }
      case 'MapGet': {
        const m = evalExpr(expr.map, locals, depth);
        const k = evalExpr(expr.key, locals, depth);
        if (m.kind !== 'map') throw new EvalAbort('Invalid MapGet');
        const keyStr = formatSemValue(k);
        const found = m.entries.get(keyStr);
        if (!found) throw new EvalAbort(`Map key '${keyStr}' not found`);
        return found;
      }
      case 'MapSet': {
        const m = evalExpr(expr.map, locals, depth);
        const k = evalExpr(expr.key, locals, depth);
        const v = evalExpr(expr.value, locals, depth);
        if (m.kind !== 'map') throw new EvalAbort('Invalid MapSet');
        m.entries.set(formatSemValue(k), v);
        return V_VOID;
      }
      case 'MapHas': {
        const m = evalExpr(expr.map, locals, depth);
        const k = evalExpr(expr.key, locals, depth);
        if (m.kind !== 'map') throw new EvalAbort('Invalid MapHas');
        return { kind: 'bool', value: m.entries.has(formatSemValue(k)) };
      }
      case 'StructNew':
        return {
          kind: 'struct',
          structName: expr.structName,
          fields: expr.fields.map((f) => evalExpr(f, locals, depth)),
        };
      case 'FieldGet': {
        const obj = evalExpr(expr.object, locals, depth);
        if (obj.kind !== 'struct') throw new EvalAbort('Invalid FieldGet');
        return obj.fields[expr.fieldIndex] || V_VOID;
      }
      case 'EnumNew':
        return {
          kind: 'enum',
          enumName: expr.enumName,
          variantName: expr.variantName,
          variantTag: expr.variantTag,
          payload: expr.args.map((a) => evalExpr(a, locals, depth)),
        };
      case 'TryPropagate': {
        const v = evalExpr(expr.operand, locals, depth);
        if (v.kind === 'enum' && v.enumName === 'Result') {
          if (v.variantTag === 0) return v.payload[0] || V_VOID;
          throw new EvalAbort(`Uncaught Err(${formatSemValue(v.payload[0] || V_VOID)})`);
        }
        return v;
      }
      case 'ContractStateGet':
      case 'StateMapGet':
      case 'StateMapContains':
        throw new EvalAbort(
          `Contract expression '${expr.kind}' requires ContractExecutionSession`
        );
    }
  };

  try {
    if (fnMap.has('__init__') && mir.entryFunction !== '__init__') {
      callFn('__init__', [], 0);
    }
    const entry = mir.entryFunction || (fnMap.has('main') ? 'main' : undefined);
    if (!entry) {
      return {
        ok: true,
        returnValue: 'void',
        returnType: 'void',
        stdout,
        steps,
        virtualFiles: vfs,
      };
    }
    const ret = callFn(entry, [], 0);
    return {
      ok: true,
      returnValue: formatSemValue(ret),
      returnType: ret.kind,
      stdout,
      steps,
      virtualFiles: vfs,
    };
  } catch (err: any) {
    return {
      ok: false,
      returnValue: 'void',
      returnType: 'void',
      stdout,
      steps,
      error: err?.message || String(err),
      virtualFiles: vfs,
    };
  }
}

function evalIntrinsic(
  symbol: string,
  capability: string,
  args: SemValue[],
  hostCtx: HostExecutionContext
): SemValue {
  switch (symbol) {
    case 'std::conv::to_str':
    case 'to_str':
      return { kind: 'str', value: args[0] ? formatSemValue(args[0]) : '' };
    case 'std::conv::to_f64':
    case 'to_f64':
      if (args[0]?.kind === 'i64') return { kind: 'f64', value: Number(args[0].value) };
      if (args[0]?.kind === 'f64') return { kind: 'f64', value: args[0].value };
      throw new EvalAbort(`${symbol} expects i64 or f64`);
    case 'std::conv::to_i64':
    case 'to_i64':
      if (args[0]?.kind === 'i64') return { kind: 'i64', value: args[0].value };
      if (args[0]?.kind === 'f64') return { kind: 'i64', value: checkedF64ToI64(args[0].value) };
      throw new EvalAbort(`${symbol} expects f64 or i64`);
    case 'std::math::abs':
      if (args[0]?.kind === 'i64') {
        const v = args[0].value;
        return { kind: 'i64', value: checkI64(v < 0n ? -v : v, 'abs') };
      }
      return V_VOID;
    case 'std::math::abs_f64':
      if (args[0]?.kind === 'f64') return { kind: 'f64', value: Math.abs(args[0].value) };
      return V_VOID;
    case 'std::math::min':
      if (args[0]?.kind === 'i64' && args[1]?.kind === 'i64') {
        return { kind: 'i64', value: args[0].value < args[1].value ? args[0].value : args[1].value };
      }
      return V_VOID;
    case 'std::math::max':
      if (args[0]?.kind === 'i64' && args[1]?.kind === 'i64') {
        return { kind: 'i64', value: args[0].value > args[1].value ? args[0].value : args[1].value };
      }
      return V_VOID;
    case 'std::math::sqrt':
      if (args[0]?.kind === 'f64') return { kind: 'f64', value: Math.sqrt(args[0].value) };
      return V_VOID;
    case 'std::str::len':
    case 'str.len':
    case 'len':
      if (args[0]?.kind === 'str') return { kind: 'i64', value: BigInt(Array.from(args[0].value).length) };
      if (args[0]?.kind === 'array') return { kind: 'i64', value: BigInt(args[0].items.length) };
      throw new EvalAbort(`${symbol} expects str or array`);
    case 'std::str::upper':
      if (args[0]?.kind === 'str') return { kind: 'str', value: args[0].value.toUpperCase() };
      return V_VOID;
    case 'std::str::lower':
      if (args[0]?.kind === 'str') return { kind: 'str', value: args[0].value.toLowerCase() };
      return V_VOID;
    case 'std::str::trim':
      if (args[0]?.kind === 'str') return { kind: 'str', value: args[0].value.trim() };
      return V_VOID;
    case 'std::str::contains':
      if (args[0]?.kind === 'str' && args[1]?.kind === 'str') {
        return { kind: 'bool', value: args[0].value.includes(args[1].value) };
      }
      return V_VOID;
    default: {
      if (
        (symbol === 'crypto.hash' ||
          symbol === 'std::crypto::sha256' ||
          symbol === 'std::crypto::hash') &&
        (args.length !== 1 || args[0]?.kind !== 'str')
      ) {
        throw new EvalAbort(`${symbol} expects a single str argument`);
      }

      const typedArgs: HostTypedValue[] = args.map((arg) => {
        if (arg.kind === 'void') return { tag: 'void', value: '' };
        if (arg.kind === 'i64') return { tag: 'i64', value: arg.value.toString() };
        if (arg.kind === 'f64') return { tag: 'f64', value: String(arg.value) };
        if (arg.kind === 'bool') return { tag: 'bool', value: arg.value ? 'true' : 'false' };
        if (arg.kind === 'str') return { tag: 'str', value: arg.value };
        return { tag: 'str', value: formatSemValue(arg) };
      });

      const res = HostProviderRegistry.getDefault().invoke(symbol, capability, typedArgs, hostCtx);
      if (!res.ok) {
        throw new EvalAbort(res.error || `Unsupported intrinsic '${symbol}'`);
      }
      switch (res.tag) {
        case 'void':
          return V_VOID;
        case 'i64':
          return { kind: 'i64', value: BigInt(res.value) };
        case 'f64':
          return { kind: 'f64', value: Number(res.value) };
        case 'bool':
          return { kind: 'bool', value: res.value === 'true' };
        case 'str':
          return { kind: 'str', value: res.value };
      }
    }
  }
}

export class ContractRevertError extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly errorArgs: string[],
    message?: string
  ) {
    super(
      message ||
        (errorArgs.length > 0 ? `${errorCode}(${errorArgs.join(', ')})` : errorCode)
    );
    this.name = 'ContractRevertError';
  }
}

export interface ContractEventRecord {
  name: string;
  args: Array<{ name: string; value: string }>;
  formatted: string;
}

export interface ContractCallOptions {
  args?: Array<bigint | number | boolean | string | SemValue>;
  signers?: string[];
  sender?: string;
  value?: bigint | number;
  grantedCapabilities?: string[];
  maxSteps?: number;
  maxCallDepth?: number;
}

export interface ContractCallResult {
  ok: boolean;
  reverted: boolean;
  returnValue: string;
  returnType: string;
  errorCode?: string;
  error?: string;
  events: ContractEventRecord[];
  stdout: string[];
  steps: number;
  contractBalance: bigint;
  initialized: boolean;
  stateSnapshot: Record<string, string>;
}

function cloneSemValue(v: SemValue): SemValue {
  switch (v.kind) {
    case 'void':
      return V_VOID;
    case 'i64':
      return { kind: 'i64', value: v.value };
    case 'f64':
      return { kind: 'f64', value: v.value };
    case 'bool':
      return { kind: 'bool', value: v.value };
    case 'str':
      return { kind: 'str', value: v.value };
    case 'array':
      return { kind: 'array', items: v.items.map(cloneSemValue) };
    case 'map': {
      const entries = new Map<string, SemValue>();
      for (const [k, val] of v.entries.entries()) {
        entries.set(k, cloneSemValue(val));
      }
      return { kind: 'map', entries };
    }
    case 'struct':
      return {
        kind: 'struct',
        structName: v.structName,
        fields: v.fields.map(cloneSemValue),
      };
    case 'enum':
      return {
        kind: 'enum',
        enumName: v.enumName,
        variantName: v.variantName,
        variantTag: v.variantTag,
        payload: v.payload.map(cloneSemValue),
      };
  }
}

function defaultSemValue(t: SemanticType, mir: MIRModule): SemValue {
  switch (t.kind) {
    case 'i64':
      return { kind: 'i64', value: 0n };
    case 'f64':
      return { kind: 'f64', value: 0 };
    case 'bool':
      return { kind: 'bool', value: false };
    case 'str':
    case 'address':
    case 'signer':
      return { kind: 'str', value: '' };
    case 'array':
      return { kind: 'array', items: [] };
    case 'map':
    case 'state_map':
      return { kind: 'map', entries: new Map() };
    case 'struct': {
      const def = mir.structs.find((s) => s.name === t.name);
      return {
        kind: 'struct',
        structName: t.name,
        fields: def ? def.fields.map((f) => defaultSemValue(f.type, mir)) : [],
      };
    }
    default:
      return V_VOID;
  }
}

function jsArgToSemValue(
  raw: bigint | number | boolean | string | SemValue,
  expectedType?: SemanticType
): SemValue {
  if (typeof raw === 'object' && raw !== null && 'kind' in raw) {
    return raw;
  }
  if (typeof raw === 'bigint') return { kind: 'i64', value: raw };
  if (typeof raw === 'number') {
    if (expectedType?.kind === 'f64') return { kind: 'f64', value: raw };
    return { kind: 'i64', value: BigInt(Math.trunc(raw)) };
  }
  if (typeof raw === 'boolean') return { kind: 'bool', value: raw };
  return { kind: 'str', value: String(raw) };
}

/**
 * Stateful multi-transaction execution session for unified Stage 12 contracts.
 * Enforces persistent state, init-once semantics, cryptographic signer binding,
 * payable token deposits/transfers, checked arithmetic, capability policies, and
 * atomic rollback on `check ... else fail` or runtime trap.
 */
export class ContractExecutionSession {
  public readonly mir: MIRModule;
  public readonly contract: ContractMIR;
  private readonly fnMap = new Map<string, MIRFunction>();
  private readonly methodMap = new Map<string, MIRContractMethod>();
  private readonly globals: SemValue[];
  private readonly globalInitialized: boolean[];
  private stateFields = new Map<string, SemValue>();
  private readonly stateFieldTypes = new Map<string, SemanticType>();
  private initialized: boolean;
  private readonly hasInitMethod: boolean;
  private contractBalance = 0n;
  private recipientBalances = new Map<string, bigint>();
  private events: ContractEventRecord[] = [];
  private vfs: Record<string, string>;
  private defaultGranted: string[];

  constructor(
    mir: MIRModule,
    contractName?: string,
    options: { grantedCapabilities?: string[]; virtualFiles?: Record<string, string> } = {}
  ) {
    this.mir = mir;
    const found = contractName
      ? (mir.contracts || []).find((c) => c.name === contractName)
      : (mir.contracts || [])[0];
    if (!found) {
      throw new Error(
        contractName
          ? `Contract '${contractName}' not found in module '${mir.moduleName}'.`
          : `Module '${mir.moduleName}' does not declare any contract.`
      );
    }
    this.contract = found;
    this.vfs = { ...(options.virtualFiles || {}) };
    this.defaultGranted = options.grantedCapabilities ?? [
      'console',
      'crypto',
      'state',
      'token',
      'event',
    ];

    for (const fn of mir.functions) {
      this.fnMap.set(fn.name, fn);
    }
    for (const m of found.methods) {
      this.methodMap.set(m.name, m);
    }

    this.globals = mir.globals.map(() => V_VOID);
    this.globalInitialized = mir.globals.map(() => false);
    this.hasInitMethod = found.methods.some((m) => m.role === 'init');
    this.initialized = !this.hasInitMethod;

    for (const sf of found.stateFields) {
      this.stateFieldTypes.set(sf.name, sf.type);
      this.stateFields.set(sf.name, defaultSemValue(sf.type, mir));
    }

    // Initialize module constants/globals if `__init__` exists
    if (this.fnMap.has('__init__')) {
      for (const g of mir.globals) {
        if (g.init.kind === 'ConstInt') {
          this.globals[g.slot] = { kind: 'i64', value: g.init.value };
          this.globalInitialized[g.slot] = true;
        } else if (g.init.kind === 'ConstBool') {
          this.globals[g.slot] = { kind: 'bool', value: g.init.value };
          this.globalInitialized[g.slot] = true;
        } else if (g.init.kind === 'ConstStr') {
          this.globals[g.slot] = { kind: 'str', value: g.init.value };
          this.globalInitialized[g.slot] = true;
        }
      }
    }
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public getContractBalance(): bigint {
    return this.contractBalance;
  }

  public getRecipientBalance(address: string): bigint {
    return this.recipientBalances.get(address) ?? 0n;
  }

  public getStateField(name: string): string | undefined {
    const v = this.stateFields.get(name);
    return v ? formatSemValue(v) : undefined;
  }

  public getStateMapEntry(mapName: string, key: string): string | undefined {
    const v = this.stateFields.get(mapName);
    if (!v || v.kind !== 'map') return undefined;
    const entry = v.entries.get(key);
    return entry ? formatSemValue(entry) : undefined;
  }

  public getStateSnapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.stateFields.entries()) {
      out[k] = formatSemValue(v);
    }
    return out;
  }

  public getEvents(): ContractEventRecord[] {
    return this.events.slice();
  }

  public callMethod(
    methodName: string,
    options: ContractCallOptions = {}
  ): ContractCallResult {
    const method = this.methodMap.get(methodName);
    const maxSteps = options.maxSteps ?? 500_000;
    const maxCallDepth = options.maxCallDepth ?? 256;
    const granted = new Set(options.grantedCapabilities ?? this.defaultGranted);
    const stdout: string[] = [];
    let steps = 0;

    if (!method) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_UNKNOWN_METHOD',
        error: `Contract '${this.contract.name}' has no method '${methodName}'.`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    if (method.role === 'helper') {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_PRIVATE_HELPER_CALL',
        error: `Cannot call internal contract helper '${methodName}' externally.`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    if (method.role === 'init' && this.initialized) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_ALREADY_INITIALIZED',
        error: `Contract '${this.contract.name}' is already initialized.`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    if (method.role !== 'init' && method.role !== 'view' && !this.initialized) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_CONTRACT_NOT_INITIALIZED',
        error: `Contract '${this.contract.name}' must be initialized before calling '${methodName}'.`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    const attachedValue =
      typeof options.value === 'bigint'
        ? options.value
        : BigInt(Math.trunc(options.value ?? 0));
    if (attachedValue < 0n) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_NEGATIVE_ATTACHED_VALUE',
        error: 'Attached transaction value cannot be negative.',
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }
    if (attachedValue > 0n && !method.isPayable) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_NOT_PAYABLE',
        error: `Method '${methodName}' is not marked 'payable' and cannot accept attached funds (${attachedValue}).`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    const rawArgs = options.args ?? [];
    if (rawArgs.length !== method.params.length) {
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode: 'E_ARG_COUNT_MISMATCH',
        error: `Method '${methodName}' expects ${method.params.length} argument(s), got ${rawArgs.length}.`,
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }

    const typedArgs = rawArgs.map((arg, idx) =>
      jsArgToSemValue(arg, method.params[idx]?.type)
    );

    const authenticatedSigners = new Set<string>(options.signers ?? []);
    if (options.sender) authenticatedSigners.add(options.sender);

    for (const signerParamName of method.signerParams) {
      const pIdx = method.params.findIndex((p) => p.name === signerParamName);
      const passed = pIdx >= 0 ? typedArgs[pIdx] : undefined;
      const addrStr = passed && passed.kind === 'str' ? passed.value : '';
      if (!addrStr || !authenticatedSigners.has(addrStr)) {
        return {
          ok: false,
          reverted: true,
          returnValue: 'void',
          returnType: 'void',
          errorCode: 'E_MISSING_SIGNER',
          error: `Missing authenticated signer authorization for parameter '${signerParamName}' (${addrStr || 'empty'}).`,
          events: [],
          stdout,
          steps,
          contractBalance: this.contractBalance,
          initialized: this.initialized,
          stateSnapshot: this.getStateSnapshot(),
        };
      }
    }

    // Take atomic snapshot before execution
    const snapState = new Map<string, SemValue>();
    for (const [k, v] of this.stateFields.entries()) {
      snapState.set(k, cloneSemValue(v));
    }
    const snapContractBalance = this.contractBalance;
    const snapRecipients = new Map(this.recipientBalances);
    const snapEventsLen = this.events.length;
    const snapInitialized = this.initialized;
    const snapVfs = { ...this.vfs };
    const snapGlobals = this.globals.map(cloneSemValue);
    const snapGlobalInit = [...this.globalInitialized];

    const restoreSnapshot = () => {
      this.stateFields = snapState;
      this.contractBalance = snapContractBalance;
      this.recipientBalances = snapRecipients;
      this.events.length = snapEventsLen;
      this.initialized = snapInitialized;
      this.vfs = snapVfs;
      for (let i = 0; i < snapGlobals.length; i++) {
        this.globals[i] = snapGlobals[i];
        this.globalInitialized[i] = snapGlobalInit[i];
      }
    };

    try {
      // Check module denies & policy invariants
      for (const d of this.mir.denies) {
        if (this.mir.requires.some((r) => capabilityOverlaps(d, r))) {
          throw new ContractRevertError(
            'E_CAPABILITY_DENIED',
            [],
            `Capability conflict: module requires capability denied by '${d}'`
          );
        }
        if (this.mir.provides.some((p) => capabilityOverlaps(d, p))) {
          throw new ContractRevertError(
            'E_CAPABILITY_DENIED',
            [],
            `Capability conflict: module provides capability denied by '${d}'`
          );
        }
        if (Array.from(granted).some((g) => capabilityCovers(d, g))) {
          throw new ContractRevertError(
            'E_CAPABILITY_DENIED',
            [],
            `Execution denied by module policy for capability '${d}'`
          );
        }
      }

      const checkCap = (cap: string, sym: string): void => {
        const res = HostProviderRegistry.getDefault().checkCapabilityAccess(cap, sym, {
          moduleName: this.mir.moduleName,
          moduleRequires: this.mir.requires,
          moduleDenies: this.mir.denies,
          grantedCapabilities: granted,
        });
        if (!res.ok) {
          throw new ContractRevertError('E_CAPABILITY_DENIED', [], res.error);
        }
      };

      const hostCtx: HostExecutionContext = {
        moduleName: this.mir.moduleName,
        moduleRequires: this.mir.requires,
        moduleProvides: this.mir.provides,
        moduleDenies: this.mir.denies,
        grantedCapabilities: granted,
        virtualFiles: this.vfs,
        stdout,
        usage: { callsByProvider: {}, bytesByProvider: {} },
      };

      let remainingAttached = attachedValue;
      const isReadOnly = method.role === 'view';
      const txEvents: ContractEventRecord[] = [];

      const step = (): void => {
        steps++;
        if (steps > maxSteps) {
          throw new ContractRevertError(
            'E_FUEL_EXHAUSTED',
            [],
            `Execution step limit (${maxSteps}) exceeded`
          );
        }
      };

      const assertWritable = (op: string): void => {
        if (isReadOnly) {
          throw new ContractRevertError(
            'E_VIEW_MUTATION',
            [],
            `View method '${methodName}' cannot perform '${op}'.`
          );
        }
      };

      const callFn = (calleeName: string, fnArgs: SemValue[], depth: number): SemValue => {
        if (depth > maxCallDepth) {
          throw new ContractRevertError(
            'E_CALL_DEPTH_EXCEEDED',
            [],
            `Call stack depth limit (${maxCallDepth}) exceeded`
          );
        }
        const mTarget = this.methodMap.get(calleeName);
        if (mTarget) {
          const locals: SemValue[] = mTarget.locals.map(() => V_VOID);
          for (let i = 0; i < fnArgs.length; i++) locals[i] = fnArgs[i];
          const sig = execBlock(mTarget.body, locals, depth);
          return sig.kind === 'return' ? sig.value : V_VOID;
        }
        const fTarget = this.fnMap.get(calleeName);
        if (fTarget) {
          const locals: SemValue[] = fTarget.locals.map(() => V_VOID);
          for (let i = 0; i < fnArgs.length; i++) locals[i] = fnArgs[i];
          const sig = execBlock(fTarget.body, locals, depth);
          return sig.kind === 'return' ? sig.value : V_VOID;
        }
        throw new ContractRevertError(
          'E_UNDEFINED_FUNCTION',
          [],
          `Undefined function or method '${calleeName}'`
        );
      };

      const execBlock = (stmts: MIRStmt[], locals: SemValue[], depth: number): FlowSignal => {
        for (const stmt of stmts) {
          step();
          switch (stmt.kind) {
            case 'StoreLocal':
              locals[stmt.slot] = evalExpr(stmt.value, locals, depth);
              break;
            case 'StoreGlobal':
              assertWritable('StoreGlobal');
              this.globals[stmt.slot] = evalExpr(stmt.value, locals, depth);
              this.globalInitialized[stmt.slot] = true;
              break;
            case 'ArraySet': {
              const arr = evalExpr(stmt.array, locals, depth);
              const idx = evalExpr(stmt.index, locals, depth);
              const val = evalExpr(stmt.value, locals, depth);
              if (arr.kind !== 'array' || idx.kind !== 'i64') {
                throw new EvalAbort('Type mismatch in ArraySet');
              }
              const n = Number(idx.value);
              if (n < 0 || n >= arr.items.length) {
                throw new EvalAbort(`Array index ${n} out of bounds (length ${arr.items.length})`);
              }
              arr.items[n] = val;
              break;
            }
            case 'MapSetStmt': {
              const map = evalExpr(stmt.map, locals, depth);
              const key = evalExpr(stmt.key, locals, depth);
              const val = evalExpr(stmt.value, locals, depth);
              if (map.kind !== 'map') throw new EvalAbort('Type mismatch in MapSet');
              map.entries.set(formatSemValue(key), val);
              break;
            }
            case 'FieldSet': {
              const obj = evalExpr(stmt.object, locals, depth);
              const val = evalExpr(stmt.value, locals, depth);
              if (obj.kind !== 'struct') throw new EvalAbort('Type mismatch in FieldSet');
              obj.fields[stmt.fieldIndex] = val;
              break;
            }
            case 'ContractStateSet': {
              assertWritable(`self.${stmt.fieldName} = ...`);
              checkCap('state', `self.${stmt.fieldName}`);
              const val = evalExpr(stmt.value, locals, depth);
              this.stateFields.set(stmt.fieldName, val);
              break;
            }
            case 'StateMapSet': {
              assertWritable(`self.${stmt.fieldName}.set`);
              checkCap('state', `StateMap.set`);
              const keyVal = evalExpr(stmt.key, locals, depth);
              const val = evalExpr(stmt.value, locals, depth);
              let mapVal = this.stateFields.get(stmt.fieldName);
              if (!mapVal || mapVal.kind !== 'map') {
                mapVal = { kind: 'map', entries: new Map() };
                this.stateFields.set(stmt.fieldName, mapVal);
              }
              mapVal.entries.set(formatSemValue(keyVal), val);
              break;
            }
            case 'StateMapRemove': {
              assertWritable(`self.${stmt.fieldName}.remove`);
              checkCap('state', `StateMap.remove`);
              const keyVal = evalExpr(stmt.key, locals, depth);
              const mapVal = this.stateFields.get(stmt.fieldName);
              if (mapVal && mapVal.kind === 'map') {
                mapVal.entries.delete(formatSemValue(keyVal));
              }
              break;
            }
            case 'EmitEvent': {
              assertWritable(`emit ${stmt.eventName}`);
              checkCap('event', `emit ${stmt.eventName}`);
              const evDef = this.contract.events.find((e) => e.name === stmt.eventName);
              const evalArgs = stmt.args.map((a) => evalExpr(a, locals, depth));
              const recArgs = evalArgs.map((v, idx) => ({
                name: evDef?.fields[idx]?.name ?? `arg${idx}`,
                value: formatSemValue(v),
              }));
              const formatted = `${stmt.eventName}(${recArgs.map((a) => `${a.name}=${a.value}`).join(', ')})`;
              const rec: ContractEventRecord = {
                name: stmt.eventName,
                args: recArgs,
                formatted,
              };
              this.events.push(rec);
              txEvents.push(rec);
              break;
            }
            case 'CheckFail': {
              const cond = evalExpr(stmt.condition, locals, depth);
              if (cond.kind !== 'bool') {
                throw new ContractRevertError('E_CHECK_CONDITION_TYPE', [], 'check condition must be bool');
              }
              if (!cond.value) {
                const errArgs = stmt.args.map((a) => formatSemValue(evalExpr(a, locals, depth)));
                throw new ContractRevertError(stmt.errorName, errArgs);
              }
              break;
            }
            case 'TokenDeposit': {
              assertWritable('token.deposit');
              checkCap('token', 'token.deposit');
              evalExpr(stmt.from, locals, depth);
              const amtVal = evalExpr(stmt.amount, locals, depth);
              if (amtVal.kind !== 'i64' || amtVal.value < 0n) {
                throw new ContractRevertError('E_INVALID_TOKEN_AMOUNT', [], 'token.deposit amount must be non-negative i64');
              }
              if (remainingAttached < amtVal.value) {
                throw new ContractRevertError(
                  'E_INSUFFICIENT_ATTACHED_VALUE',
                  [],
                  `token.deposit(${amtVal.value}) exceeds remaining attached value (${remainingAttached})`
                );
              }
              remainingAttached -= amtVal.value;
              this.contractBalance = checkI64(this.contractBalance + amtVal.value, 'token.deposit');
              break;
            }
            case 'TokenTransfer': {
              assertWritable('token.transfer');
              checkCap('token', 'token.transfer');
              const toVal = evalExpr(stmt.to, locals, depth);
              const amtVal = evalExpr(stmt.amount, locals, depth);
              if (amtVal.kind !== 'i64' || amtVal.value < 0n) {
                throw new ContractRevertError('E_INVALID_TOKEN_AMOUNT', [], 'token.transfer amount must be non-negative i64');
              }
              if (this.contractBalance < amtVal.value) {
                throw new ContractRevertError(
                  'E_INSUFFICIENT_CONTRACT_BALANCE',
                  [],
                  `token.transfer(${amtVal.value}) exceeds contract vault balance (${this.contractBalance})`
                );
              }
              const toAddr = formatSemValue(toVal);
              this.contractBalance -= amtVal.value;
              const prevRecip = this.recipientBalances.get(toAddr) ?? 0n;
              this.recipientBalances.set(toAddr, checkI64(prevRecip + amtVal.value, 'token.transfer'));
              break;
            }
            case 'ExprStmt':
              evalExpr(stmt.expr, locals, depth);
              break;
            case 'If': {
              const cond = evalExpr(stmt.condition, locals, depth);
              if (cond.kind !== 'bool') throw new EvalAbort('If condition must be bool');
              const sig = execBlock(cond.value ? stmt.thenBranch : stmt.elseBranch, locals, depth);
              if (sig.kind !== 'none') return sig;
              break;
            }
            case 'While': {
              while (true) {
                step();
                const cond = evalExpr(stmt.condition, locals, depth);
                if (cond.kind !== 'bool') throw new EvalAbort('While condition must be bool');
                if (!cond.value) break;
                const sig = execBlock(stmt.body, locals, depth);
                if (sig.kind === 'break') break;
                if (sig.kind === 'return') return sig;
              }
              break;
            }
            case 'Break':
              return { kind: 'break' };
            case 'Continue':
              return { kind: 'continue' };
            case 'Return':
              return {
                kind: 'return',
                value: stmt.value ? evalExpr(stmt.value, locals, depth) : V_VOID,
              };
            case 'Match': {
              const subj = evalExpr(stmt.subject, locals, depth);
              locals[stmt.tempSlot] = subj;
              for (const arm of stmt.arms) {
                let matched = false;
                if (arm.pattern.kind === 'Wildcard') {
                  matched = true;
                } else if (arm.pattern.kind === 'Literal') {
                  if (arm.pattern.litKind === 'i64' && subj.kind === 'i64') {
                    matched = subj.value === arm.pattern.value;
                  } else if (arm.pattern.litKind === 'f64' && subj.kind === 'f64') {
                    matched = subj.value === arm.pattern.value;
                  } else if (arm.pattern.litKind === 'bool' && subj.kind === 'bool') {
                    matched = subj.value === arm.pattern.value;
                  } else if (arm.pattern.litKind === 'str' && subj.kind === 'str') {
                    matched = subj.value === arm.pattern.value;
                  }
                } else if (arm.pattern.kind === 'EnumVariant' && subj.kind === 'enum') {
                  if (subj.variantTag === arm.pattern.variantTag) {
                    matched = true;
                    for (let i = 0; i < arm.pattern.bindingSlots.length; i++) {
                      locals[arm.pattern.bindingSlots[i].slot] = subj.payload[i] || V_VOID;
                    }
                  }
                }
                if (matched) {
                  const sig = execBlock(arm.body, locals, depth);
                  if (sig.kind !== 'none') return sig;
                  break;
                }
              }
              break;
            }
          }
        }
        return { kind: 'none' };
      };

      const evalExpr = (expr: MIRExpr, locals: SemValue[], depth: number): SemValue => {
        step();
        switch (expr.kind) {
          case 'ConstInt':
            return { kind: 'i64', value: expr.value };
          case 'ConstFloat':
            return { kind: 'f64', value: expr.value };
          case 'ConstBool':
            return { kind: 'bool', value: expr.value };
          case 'ConstStr':
            return { kind: 'str', value: expr.value };
          case 'ConstVoid':
            return V_VOID;
          case 'LoadLocal':
            return locals[expr.slot] || V_VOID;
          case 'LoadGlobal':
            if (!this.globalInitialized[expr.slot]) {
              throw new EvalAbort(`Read of uninitialized module variable '${expr.name}'`);
            }
            return this.globals[expr.slot] || V_VOID;
          case 'ContractStateGet': {
            const v = this.stateFields.get(expr.fieldName);
            if (v !== undefined) return v;
            const sfType = this.stateFieldTypes.get(expr.fieldName);
            return sfType ? defaultSemValue(sfType, this.mir) : V_VOID;
          }
          case 'StateMapGet': {
            const k = evalExpr(expr.key, locals, depth);
            const mapVal = this.stateFields.get(expr.fieldName);
            const sfType = this.stateFieldTypes.get(expr.fieldName);
            const valType = sfType?.kind === 'state_map' ? sfType.value : expr.type;
            if (!mapVal || mapVal.kind !== 'map') {
              return defaultSemValue(valType, this.mir);
            }
            return mapVal.entries.get(formatSemValue(k)) ?? defaultSemValue(valType, this.mir);
          }
          case 'StateMapContains': {
            const k = evalExpr(expr.key, locals, depth);
            const mapVal = this.stateFields.get(expr.fieldName);
            if (!mapVal || mapVal.kind !== 'map') {
              return { kind: 'bool', value: false };
            }
            return { kind: 'bool', value: mapVal.entries.has(formatSemValue(k)) };
          }
          case 'Unary': {
            const v = evalExpr(expr.operand, locals, depth);
            if (expr.op === '-') {
              if (v.kind === 'i64') return { kind: 'i64', value: checkI64(-v.value, 'neg') };
              if (v.kind === 'f64') return { kind: 'f64', value: -v.value };
            }
            if (expr.op === '!' && v.kind === 'bool') return { kind: 'bool', value: !v.value };
            throw new EvalAbort('Invalid unary operand');
          }
          case 'Cast': {
            const v = evalExpr(expr.operand, locals, depth);
            if (expr.castKind === 'i64_to_f64' && v.kind === 'i64') {
              return { kind: 'f64', value: Number(v.value) };
            }
            if (expr.castKind === 'f64_to_i64' && v.kind === 'f64') {
              return { kind: 'i64', value: checkedF64ToI64(v.value) };
            }
            return { kind: 'str', value: formatSemValue(v) };
          }
          case 'Binary': {
            if (expr.op === '&&') {
              const l = evalExpr(expr.left, locals, depth);
              if (l.kind !== 'bool') throw new EvalAbort('Expected bool');
              if (!l.value) return { kind: 'bool', value: false };
              const r = evalExpr(expr.right, locals, depth);
              if (r.kind !== 'bool') throw new EvalAbort('Expected bool');
              return r;
            }
            if (expr.op === '||') {
              const l = evalExpr(expr.left, locals, depth);
              if (l.kind !== 'bool') throw new EvalAbort('Expected bool');
              if (l.value) return { kind: 'bool', value: true };
              const r = evalExpr(expr.right, locals, depth);
              if (r.kind !== 'bool') throw new EvalAbort('Expected bool');
              return r;
            }
            const l = evalExpr(expr.left, locals, depth);
            const r = evalExpr(expr.right, locals, depth);
            if (expr.op === '==') return { kind: 'bool', value: valuesEqual(l, r) };
            if (expr.op === '!=') return { kind: 'bool', value: !valuesEqual(l, r) };
            if (l.kind === 'i64' && r.kind === 'i64') {
              switch (expr.op) {
                case '+':
                  return { kind: 'i64', value: checkI64(l.value + r.value, 'add') };
                case '-':
                  return { kind: 'i64', value: checkI64(l.value - r.value, 'sub') };
                case '*':
                  return { kind: 'i64', value: checkI64(l.value * r.value, 'mul') };
                case '/':
                  if (r.value === 0n) throw new EvalAbort('Division by zero');
                  return { kind: 'i64', value: checkI64(l.value / r.value, 'div') };
                case '%':
                  if (r.value === 0n) throw new EvalAbort('Division by zero');
                  return { kind: 'i64', value: checkI64(l.value % r.value, 'rem') };
                case '<':
                  return { kind: 'bool', value: l.value < r.value };
                case '<=':
                  return { kind: 'bool', value: l.value <= r.value };
                case '>':
                  return { kind: 'bool', value: l.value > r.value };
                case '>=':
                  return { kind: 'bool', value: l.value >= r.value };
              }
            }
            if (l.kind === 'f64' && r.kind === 'f64') {
              switch (expr.op) {
                case '+':
                  return { kind: 'f64', value: l.value + r.value };
                case '-':
                  return { kind: 'f64', value: l.value - r.value };
                case '*':
                  return { kind: 'f64', value: l.value * r.value };
                case '/':
                  if (r.value === 0) throw new EvalAbort('Division by zero');
                  return { kind: 'f64', value: l.value / r.value };
                case '<':
                  return { kind: 'bool', value: l.value < r.value };
                case '<=':
                  return { kind: 'bool', value: l.value <= r.value };
                case '>':
                  return { kind: 'bool', value: l.value > r.value };
                case '>=':
                  return { kind: 'bool', value: l.value >= r.value };
              }
            }
            if (expr.op === '+' && (l.kind === 'str' || r.kind === 'str')) {
              return { kind: 'str', value: formatSemValue(l) + formatSemValue(r) };
            }
            if (l.kind === 'str' && r.kind === 'str') {
              switch (expr.op) {
                case '<':
                  return { kind: 'bool', value: l.value < r.value };
                case '<=':
                  return { kind: 'bool', value: l.value <= r.value };
                case '>':
                  return { kind: 'bool', value: l.value > r.value };
                case '>=':
                  return { kind: 'bool', value: l.value >= r.value };
              }
            }
            throw new EvalAbort(`Unsupported binary operation ${expr.op}`);
          }
          case 'CallFunction': {
            const args = expr.args.map((a) => evalExpr(a, locals, depth));
            return callFn(expr.callee, args, depth + 1);
          }
          case 'CallIntrinsic': {
            checkCap(expr.capability, expr.symbol);
            const args = expr.args.map((a) => evalExpr(a, locals, depth));
            return evalIntrinsic(expr.symbol, expr.capability, args, hostCtx);
          }
          case 'ArrayNew':
            return { kind: 'array', items: expr.elements.map((e) => evalExpr(e, locals, depth)) };
          case 'ArrayGet': {
            const arr = evalExpr(expr.array, locals, depth);
            const idx = evalExpr(expr.index, locals, depth);
            if (arr.kind !== 'array' || idx.kind !== 'i64') throw new EvalAbort('Invalid ArrayGet');
            const n = Number(idx.value);
            if (n < 0 || n >= arr.items.length) {
              throw new EvalAbort(`Array index ${n} out of bounds (length ${arr.items.length})`);
            }
            return arr.items[n];
          }
          case 'ArrayLen': {
            const t = evalExpr(expr.target, locals, depth);
            if (t.kind === 'array') return { kind: 'i64', value: BigInt(t.items.length) };
            if (t.kind === 'str') return { kind: 'i64', value: BigInt(Array.from(t.value).length) };
            throw new EvalAbort('Invalid ArrayLen target');
          }
          case 'ArrayPush': {
            const arr = evalExpr(expr.array, locals, depth);
            const val = evalExpr(expr.value, locals, depth);
            if (arr.kind !== 'array') throw new EvalAbort('Invalid ArrayPush');
            arr.items.push(val);
            return V_VOID;
          }
          case 'MapNew': {
            const m = new Map<string, SemValue>();
            for (const e of expr.entries) {
              const k = evalExpr(e.key, locals, depth);
              const v = evalExpr(e.value, locals, depth);
              m.set(formatSemValue(k), v);
            }
            return { kind: 'map', entries: m };
          }
          case 'MapGet': {
            const m = evalExpr(expr.map, locals, depth);
            const k = evalExpr(expr.key, locals, depth);
            if (m.kind !== 'map') throw new EvalAbort('Invalid MapGet');
            const keyStr = formatSemValue(k);
            const found = m.entries.get(keyStr);
            if (!found) throw new EvalAbort(`Map key '${keyStr}' not found`);
            return found;
          }
          case 'MapSet': {
            const m = evalExpr(expr.map, locals, depth);
            const k = evalExpr(expr.key, locals, depth);
            const v = evalExpr(expr.value, locals, depth);
            if (m.kind !== 'map') throw new EvalAbort('Invalid MapSet');
            m.entries.set(formatSemValue(k), v);
            return V_VOID;
          }
          case 'MapHas': {
            const m = evalExpr(expr.map, locals, depth);
            const k = evalExpr(expr.key, locals, depth);
            if (m.kind !== 'map') throw new EvalAbort('Invalid MapHas');
            return { kind: 'bool', value: m.entries.has(formatSemValue(k)) };
          }
          case 'StructNew':
            return {
              kind: 'struct',
              structName: expr.structName,
              fields: expr.fields.map((f) => evalExpr(f, locals, depth)),
            };
          case 'FieldGet': {
            const obj = evalExpr(expr.object, locals, depth);
            if (obj.kind !== 'struct') throw new EvalAbort('Invalid FieldGet');
            return obj.fields[expr.fieldIndex] || V_VOID;
          }
          case 'EnumNew':
            return {
              kind: 'enum',
              enumName: expr.enumName,
              variantName: expr.variantName,
              variantTag: expr.variantTag,
              payload: expr.args.map((a) => evalExpr(a, locals, depth)),
            };
          case 'TryPropagate': {
            const v = evalExpr(expr.operand, locals, depth);
            if (v.kind === 'enum' && v.enumName === 'Result') {
              if (v.variantTag === 0) return v.payload[0] || V_VOID;
              throw new EvalAbort(`Uncaught Err(${formatSemValue(v.payload[0] || V_VOID)})`);
            }
            return v;
          }
        }
      };

      const retVal = callFn(methodName, typedArgs, 0);
      if (method.role === 'init') {
        this.initialized = true;
      }

      return {
        ok: true,
        reverted: false,
        returnValue: formatSemValue(retVal),
        returnType: retVal.kind,
        events: txEvents,
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    } catch (err: any) {
      restoreSnapshot();
      const errorCode =
        err instanceof ContractRevertError ? err.errorCode : 'E_MVM_RUNTIME_TRAP';
      return {
        ok: false,
        reverted: true,
        returnValue: 'void',
        returnType: 'void',
        errorCode,
        error: err?.message || String(err),
        events: [],
        stdout,
        steps,
        contractBalance: this.contractBalance,
        initialized: this.initialized,
        stateSnapshot: this.getStateSnapshot(),
      };
    }
  }
}
