/**
 * Manifest Virtual Machine (MVM) - High-Fidelity Bytecode Interpreter
 *
 * Implements:
 * - Deterministic instruction dispatch and fuel consumption
 * - Managed HeapArena with Mark-and-Sweep garbage collection and root tracking
 * - Hard bounds: call-stack depth, operand-stack size, memory allocation limits
 * - Strict 64-bit integer arithmetic overflow and division-by-zero checks
 * - Explicit host capability gates and sandbox policy enforcement
 * - Structured runtime diagnostics with error categories
 */

import {
  DecodedMbcModule,
  MbcOpcode,
} from '../bytecode/mbc-format.ts';
import { decodeMbcContainer, verifyMbcBytes } from '../bytecode/mbc-reader.ts';
import {
  DEFAULT_MAX_HEAP_BYTES,
  GcStatistics,
  MvmHeapArena,
  MvmValue,
  RootProvider,
} from './mvm-heap.ts';
import {
  capabilityCovers,
  capabilityOverlaps,
  HostProviderRegistry,
  HostProviderUsageStats,
  HostTypedValue,
} from '../runtime/host-providers.ts';
import { checkedF64ToI64 } from '../stdlib/num-conv.ts';

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

export interface MvmInterpreterOptions {
  grantedCapabilities?: string[];
  maxSteps?: number;
  maxCallDepth?: number;
  maxStackSlots?: number;
  maxHeapObjects?: number;
  maxHeapBytes?: number;
  entryFunction?: string;
  virtualFiles?: Record<string, string>;
  onConsoleLog?: (line: string) => void;
  networkHandler?: (url: string) => string;
  dbHandler?: (query: string) => string;
  fixedTimestampMs?: number;
  maxHostCallsPerRun?: Record<string, number>;
  maxHostBytesPerRun?: Record<string, number>;
  cancellationToken?: { isCancelled: boolean };
}

export interface MvmInterpreterResult {
  ok: boolean;
  phase: 'decode' | 'verify' | 'runtime';
  returnType: string;
  returnValue: string;
  stdout: string[];
  steps: number;
  heapObjects: number;
  gcStats: GcStatistics;
  error?: string;
  virtualFiles: Record<string, string>;
}

export class MvmRuntimeTrap extends Error {
  constructor(public readonly code: string, message: string, public readonly pc?: number) {
    super(`[${code}] ${message}`);
  }
}

interface CallFrame {
  fnIdx: number;
  fnName: string;
  returnPc: number;
  locals: MvmValue[];
}

function emptyGcStats(maxHeapObjects: number, maxHeapBytes: number): GcStatistics {
  return {
    collections: 0,
    objectsAllocated: 0,
    objectsReclaimed: 0,
    currentLive: 0,
    peakLive: 0,
    maxHeapLimit: maxHeapObjects,
    allocatedBytes: 0,
    peakBytes: 0,
    bytesReclaimed: 0,
    maxHeapBytes,
    gcThresholdObjects: maxHeapObjects === 0 ? 0 : Math.max(1, Math.floor(maxHeapObjects / 2)),
    gcThresholdBytes: maxHeapBytes === 0 ? 0 : Math.max(32, Math.floor(maxHeapBytes / 2)),
  };
}

export class MvmInterpreter {
  public static execute(
    moduleOrBytes: DecodedMbcModule | Uint8Array,
    options: MvmInterpreterOptions = {}
  ): MvmInterpreterResult {
    const granted = new Set(options.grantedCapabilities ?? ['console']);
    const vfs: Record<string, string> = { ...(options.virtualFiles || {}) };
    const stdout: string[] = [];
    const maxSteps = options.maxSteps ?? 2_000_000;
    const maxCallDepth = options.maxCallDepth ?? 512;
    const maxStackSlots = options.maxStackSlots ?? 16_384;
    const maxHeapObjects = options.maxHeapObjects ?? 65_536;
    const maxHeapBytes = options.maxHeapBytes ?? DEFAULT_MAX_HEAP_BYTES;

    let mod: DecodedMbcModule;
    if (moduleOrBytes instanceof Uint8Array) {
      try {
        mod = decodeMbcContainer(moduleOrBytes);
      } catch (err: any) {
        return {
          ok: false,
          phase: 'decode',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_DECODE_FAILED: ${err?.message || String(err)}`,
          virtualFiles: vfs,
        };
      }
      const verif = verifyMbcBytes(moduleOrBytes);
      if (!verif.valid) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_VERIFY_FAILED: ${verif.errors.join('; ')}`,
          virtualFiles: vfs,
        };
      }
    } else {
      mod = moduleOrBytes;
    }

    const hostRegistry = HostProviderRegistry.getDefault();
    const hostUsage: HostProviderUsageStats = {
      callsByProvider: {},
      bytesByProvider: {},
    };

    // Capability policy & import table consistency verification
    for (const d of mod.denies) {
      if (mod.requires.some((r) => capabilityOverlaps(d, r))) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_CAPABILITY_DENIED: Capability '${d}' conflicts with module requires`,
          virtualFiles: vfs,
        };
      }
      if (mod.provides.some((p) => capabilityOverlaps(d, p))) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_CAPABILITY_DENIED: Capability '${d}' conflicts with module provides`,
          virtualFiles: vfs,
        };
      }
      if (Array.from(granted).some((g) => capabilityCovers(d, g))) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_CAPABILITY_DENIED: Execution denied by module policy for capability '${d}'`,
          virtualFiles: vfs,
        };
      }
    }
    for (const imp of mod.imports) {
      const impErr = hostRegistry.validateMbcImport(imp);
      if (impErr) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_VERIFY_FAILED: ${impErr}`,
          virtualFiles: vfs,
        };
      }
    }

    // Locate entry function
    let targetFnIdx: number;
    if (options.entryFunction) {
      const idx = mod.functions.findIndex((f) => f.name === options.entryFunction);
      if (idx < 0) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_MISSING_FN: Entry function '${options.entryFunction}' not found`,
          virtualFiles: vfs,
        };
      }
      targetFnIdx = idx;
    } else if (mod.entryFnIndex !== null && mod.entryFnIndex < mod.functions.length) {
      targetFnIdx = mod.entryFnIndex;
    } else {
      const mainIdx = mod.functions.findIndex((f) => f.name === 'main');
      if (mainIdx < 0) {
        return {
          ok: false,
          phase: 'verify',
          returnType: 'void',
          returnValue: 'void',
          stdout,
          steps: 0,
          heapObjects: 0,
          gcStats: emptyGcStats(maxHeapObjects, maxHeapBytes),
          error: `E_MVM_MISSING_FN: No entry function 'main' found in module`,
          virtualFiles: vfs,
        };
      }
      targetFnIdx = mainIdx;
    }

    // Initialize runtime structures
    const heap = new MvmHeapArena(maxHeapObjects, maxHeapBytes);
    const globals: MvmValue[] = new Array(mod.globalCount).fill({ kind: 'void' });
    const globalInitialized: boolean[] = new Array(mod.globalCount).fill(false);
    const stack: MvmValue[] = [];
    const frames: CallFrame[] = [];
    const tempRoots: MvmValue[] = [];
    let stepsExecuted = 0;

    const rootProvider: RootProvider = {
      getStackRoots: () => stack,
      getGlobalRoots: () => globals,
      getFrameRoots: () => frames.flatMap((f) => f.locals),
      getTempRoots: () => tempRoots,
    };

    const push = (v: MvmValue): void => {
      if (stack.length >= maxStackSlots) {
        throw new MvmRuntimeTrap(
          'E_MVM_RESOURCE_EXHAUSTED',
          `Operand stack overflow (${stack.length}/${maxStackSlots})`
        );
      }
      stack.push(v);
    };

    const pop = (): MvmValue => {
      if (stack.length === 0) {
        throw new MvmRuntimeTrap('E_MVM_STACK_UNDERFLOW', 'Operand stack underflow');
      }
      return stack.pop()!;
    };

    const peek = (): MvmValue => {
      if (stack.length === 0) {
        throw new MvmRuntimeTrap('E_MVM_STACK_UNDERFLOW', 'Operand stack underflow on peek');
      }
      return stack[stack.length - 1];
    };

    const checkI64 = (val: bigint, op: string): bigint => {
      if (val < I64_MIN || val > I64_MAX) {
        throw new MvmRuntimeTrap('E_MVM_OVERFLOW', `64-bit signed integer overflow in '${op}'`);
      }
      return val;
    };

    // Helper to run a function call
    const executeCall = (fnIdx: number, args: MvmValue[]): MvmValue => {
      if (frames.length >= maxCallDepth) {
        throw new MvmRuntimeTrap(
          'E_MVM_CALL_DEPTH_EXCEEDED',
          `Maximum call stack depth of ${maxCallDepth} exceeded (infinite recursion)`
        );
      }

      const fnDesc = mod.functions[fnIdx];
      if (!fnDesc) {
        throw new MvmRuntimeTrap('E_MVM_INVALID_CALL', `Invalid function index ${fnIdx}`);
      }

      const locals: MvmValue[] = new Array(fnDesc.localCount).fill({ kind: 'void' });
      for (let i = 0; i < args.length && i < locals.length; i++) {
        locals[i] = args[i];
      }

      const frame: CallFrame = {
        fnIdx,
        fnName: fnDesc.name,
        returnPc: 0,
        locals,
      };
      frames.push(frame);

      // Precompute offset -> instruction-index map
      const insts = fnDesc.instructions;
      const offsetToIdx = new Map<number, number>();
      insts.forEach((ins, idx) => offsetToIdx.set(ins.offset, idx));

      let pc = 0;

      while (pc < insts.length) {
        if (options.cancellationToken?.isCancelled) {
          throw new MvmRuntimeTrap('E_MVM_CANCELLED', 'Execution cancelled by host');
        }

        stepsExecuted++;
        if (stepsExecuted > maxSteps) {
          throw new MvmRuntimeTrap(
            'E_MVM_FUEL_EXHAUSTED',
            `Instruction fuel exhausted (${stepsExecuted}/${maxSteps} steps)`
          );
        }

        const inst = insts[pc];
        pc++; // Advance default next PC

        switch (inst.opcode) {
          case MbcOpcode.NOP:
            break;

          case MbcOpcode.CONST: {
            const cIdx = inst.operands[0];
            const c = mod.constants[cIdx];
            if (!c) {
              throw new MvmRuntimeTrap('E_MVM_INVALID_BYTECODE', `Constant index ${cIdx} out of bounds`);
            }
            switch (c.kind) {
              case 'i64':
                push({ kind: 'i64', value: c.value });
                break;
              case 'f64':
                push({ kind: 'f64', value: c.value });
                break;
              case 'bool':
                push({ kind: 'bool', value: c.value });
                break;
              case 'str':
                push({ kind: 'str', value: c.value });
                break;
            }
            break;
          }

          case MbcOpcode.PUSH_VOID:
            push({ kind: 'void' });
            break;

          case MbcOpcode.POP:
            pop();
            break;

          case MbcOpcode.DUP:
            push(peek());
            break;

          case MbcOpcode.LOAD_LOCAL: {
            const locIdx = inst.operands[0];
            push(frame.locals[locIdx] ?? { kind: 'void' });
            break;
          }

          case MbcOpcode.STORE_LOCAL: {
            const locIdx = inst.operands[0];
            frame.locals[locIdx] = pop();
            break;
          }

          case MbcOpcode.LOAD_GLOBAL: {
            const gIdx = inst.operands[0];
            if (!globalInitialized[gIdx]) {
              throw new MvmRuntimeTrap(
                'E_MVM_UNINITIALIZED_GLOBAL',
                `Read of uninitialized module global slot ${gIdx}`
              );
            }
            push(globals[gIdx] ?? { kind: 'void' });
            break;
          }

          case MbcOpcode.STORE_GLOBAL: {
            const gIdx = inst.operands[0];
            globals[gIdx] = pop();
            globalInitialized[gIdx] = true;
            break;
          }

          case MbcOpcode.ADD_I64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'i64' || b.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for ADD_I64 must be i64');
            }
            push({ kind: 'i64', value: checkI64(a.value + b.value, 'ADD_I64') });
            break;
          }

          case MbcOpcode.SUB_I64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'i64' || b.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for SUB_I64 must be i64');
            }
            push({ kind: 'i64', value: checkI64(a.value - b.value, 'SUB_I64') });
            break;
          }

          case MbcOpcode.MUL_I64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'i64' || b.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for MUL_I64 must be i64');
            }
            push({ kind: 'i64', value: checkI64(a.value * b.value, 'MUL_I64') });
            break;
          }

          case MbcOpcode.DIV_I64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'i64' || b.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for DIV_I64 must be i64');
            }
            if (b.value === 0n) {
              throw new MvmRuntimeTrap('E_MVM_DIV_ZERO', 'Division by zero in integer arithmetic');
            }
            if (a.value === I64_MIN && b.value === -1n) {
              throw new MvmRuntimeTrap('E_MVM_OVERFLOW', 'Integer overflow in i64::MIN / -1');
            }
            push({ kind: 'i64', value: a.value / b.value });
            break;
          }

          case MbcOpcode.MOD_I64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'i64' || b.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for MOD_I64 must be i64');
            }
            if (b.value === 0n) {
              throw new MvmRuntimeTrap('E_MVM_DIV_ZERO', 'Modulo by zero in integer arithmetic');
            }
            push({ kind: 'i64', value: a.value % b.value });
            break;
          }

          case MbcOpcode.NEG_I64: {
            const a = pop();
            if (a.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operand for NEG_I64 must be i64');
            }
            if (a.value === I64_MIN) {
              throw new MvmRuntimeTrap('E_MVM_OVERFLOW', 'Integer overflow in NEG(i64::MIN)');
            }
            push({ kind: 'i64', value: -a.value });
            break;
          }

          case MbcOpcode.ADD_F64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'f64' || b.kind !== 'f64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for ADD_F64 must be f64');
            }
            push({ kind: 'f64', value: a.value + b.value });
            break;
          }

          case MbcOpcode.SUB_F64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'f64' || b.kind !== 'f64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for SUB_F64 must be f64');
            }
            push({ kind: 'f64', value: a.value - b.value });
            break;
          }

          case MbcOpcode.MUL_F64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'f64' || b.kind !== 'f64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for MUL_F64 must be f64');
            }
            push({ kind: 'f64', value: a.value * b.value });
            break;
          }

          case MbcOpcode.DIV_F64: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'f64' || b.kind !== 'f64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for DIV_F64 must be f64');
            }
            push({ kind: 'f64', value: a.value / b.value });
            break;
          }

          case MbcOpcode.NEG_F64: {
            const a = pop();
            if (a.kind !== 'f64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operand for NEG_F64 must be f64');
            }
            push({ kind: 'f64', value: -a.value });
            break;
          }

          case MbcOpcode.I64_TO_F64: {
            const a = pop();
            if (a.kind !== 'i64') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Expected i64');
            push({ kind: 'f64', value: Number(a.value) });
            break;
          }

          case MbcOpcode.F64_TO_I64: {
            const a = pop();
            if (a.kind !== 'f64') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Expected f64');
            try {
              push({ kind: 'i64', value: checkedF64ToI64(a.value) });
            } catch (err: any) {
              throw new MvmRuntimeTrap(
                'E_MVM_NUMERIC_CONVERSION',
                err?.message || `Cannot convert f64 (${a.value}) to i64`
              );
            }
            break;
          }

          case MbcOpcode.CONCAT_STR: {
            const b = pop();
            const a = pop();
            const strA = a.kind === 'str' ? a.value : heap.formatValue(a);
            const strB = b.kind === 'str' ? b.value : heap.formatValue(b);
            push({ kind: 'str', value: strA + strB });
            break;
          }

          case MbcOpcode.TO_STR: {
            const a = pop();
            push({ kind: 'str', value: a.kind === 'str' ? a.value : heap.formatValue(a) });
            break;
          }

          case MbcOpcode.EQ: {
            const b = pop();
            const a = pop();
            push({ kind: 'bool', value: heap.equals(a, b) });
            break;
          }

          case MbcOpcode.NEQ: {
            const b = pop();
            const a = pop();
            push({ kind: 'bool', value: !heap.equals(a, b) });
            break;
          }

          case MbcOpcode.LT: {
            const b = pop();
            const a = pop();
            if (a.kind === 'i64' && b.kind === 'i64') {
              push({ kind: 'bool', value: a.value < b.value });
            } else if (a.kind === 'f64' && b.kind === 'f64') {
              push({ kind: 'bool', value: a.value < b.value });
            } else if (a.kind === 'str' && b.kind === 'str') {
              push({ kind: 'bool', value: a.value < b.value });
            } else {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Incompatible operands for LT');
            }
            break;
          }

          case MbcOpcode.LTE: {
            const b = pop();
            const a = pop();
            if (a.kind === 'i64' && b.kind === 'i64') {
              push({ kind: 'bool', value: a.value <= b.value });
            } else if (a.kind === 'f64' && b.kind === 'f64') {
              push({ kind: 'bool', value: a.value <= b.value });
            } else if (a.kind === 'str' && b.kind === 'str') {
              push({ kind: 'bool', value: a.value <= b.value });
            } else {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Incompatible operands for LTE');
            }
            break;
          }

          case MbcOpcode.GT: {
            const b = pop();
            const a = pop();
            if (a.kind === 'i64' && b.kind === 'i64') {
              push({ kind: 'bool', value: a.value > b.value });
            } else if (a.kind === 'f64' && b.kind === 'f64') {
              push({ kind: 'bool', value: a.value > b.value });
            } else if (a.kind === 'str' && b.kind === 'str') {
              push({ kind: 'bool', value: a.value > b.value });
            } else {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Incompatible operands for GT');
            }
            break;
          }

          case MbcOpcode.GTE: {
            const b = pop();
            const a = pop();
            if (a.kind === 'i64' && b.kind === 'i64') {
              push({ kind: 'bool', value: a.value >= b.value });
            } else if (a.kind === 'f64' && b.kind === 'f64') {
              push({ kind: 'bool', value: a.value >= b.value });
            } else if (a.kind === 'str' && b.kind === 'str') {
              push({ kind: 'bool', value: a.value >= b.value });
            } else {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Incompatible operands for GTE');
            }
            break;
          }

          case MbcOpcode.NOT: {
            const a = pop();
            if (a.kind !== 'bool') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Expected bool for NOT');
            push({ kind: 'bool', value: !a.value });
            break;
          }

          case MbcOpcode.BOOL_AND: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'bool' || b.kind !== 'bool') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for BOOL_AND must be bool');
            }
            push({ kind: 'bool', value: a.value && b.value });
            break;
          }

          case MbcOpcode.BOOL_OR: {
            const b = pop();
            const a = pop();
            if (a.kind !== 'bool' || b.kind !== 'bool') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Operands for BOOL_OR must be bool');
            }
            push({ kind: 'bool', value: a.value || b.value });
            break;
          }

          case MbcOpcode.JMP: {
            const targetOff = inst.operands[0];
            const nextIdx = offsetToIdx.get(targetOff);
            if (nextIdx === undefined) {
              throw new MvmRuntimeTrap(
                'E_MVM_INVALID_JUMP',
                `Invalid jump target byte offset 0x${targetOff.toString(16)}`
              );
            }
            pc = nextIdx;
            break;
          }

          case MbcOpcode.JMP_IF_FALSE: {
            const cond = pop();
            if (cond.kind !== 'bool') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Conditional jump expects bool operand');
            }
            if (!cond.value) {
              const targetOff = inst.operands[0];
              const nextIdx = offsetToIdx.get(targetOff);
              if (nextIdx === undefined) {
                throw new MvmRuntimeTrap(
                  'E_MVM_INVALID_JUMP',
                  `Invalid jump target byte offset 0x${targetOff.toString(16)}`
                );
              }
              pc = nextIdx;
            }
            break;
          }

          case MbcOpcode.JMP_IF_TRUE: {
            const cond = pop();
            if (cond.kind !== 'bool') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'Conditional jump expects bool operand');
            }
            if (cond.value) {
              const targetOff = inst.operands[0];
              const nextIdx = offsetToIdx.get(targetOff);
              if (nextIdx === undefined) {
                throw new MvmRuntimeTrap(
                  'E_MVM_INVALID_JUMP',
                  `Invalid jump target byte offset 0x${targetOff.toString(16)}`
                );
              }
              pc = nextIdx;
            }
            break;
          }

          case MbcOpcode.CALL: {
            const calleeIdx = inst.operands[0];
            const callee = mod.functions[calleeIdx];
            if (!callee) {
              throw new MvmRuntimeTrap('E_MVM_INVALID_CALL', `Unknown function #${calleeIdx}`);
            }
            const callArgs: MvmValue[] = [];
            for (let i = 0; i < callee.paramCount; i++) {
              callArgs.unshift(pop());
            }
            const ret = executeCall(calleeIdx, callArgs);
            push(ret);
            break;
          }

          case MbcOpcode.HOST_CALL: {
            const impIdx = inst.operands[0];
            const imp = mod.imports[impIdx];
            if (!imp) {
              throw new MvmRuntimeTrap('E_MVM_INVALID_CALL', `Invalid host import #${impIdx}`);
            }

            const hostArgs: MvmValue[] = [];
            for (let i = 0; i < imp.arity; i++) {
              hostArgs.unshift(pop());
            }

            // Pure stdlib intrinsics lowered as HOST_CALL
            if (imp.capability === 'pure') {
              switch (imp.symbol) {
                case 'std::conv::to_str':
                case 'to_str': {
                  const v = hostArgs[0] || { kind: 'void' as const };
                  push({ kind: 'str', value: v.kind === 'str' ? v.value : heap.formatValue(v) });
                  break;
                }
                case 'std::conv::to_f64':
                case 'to_f64': {
                  const v = hostArgs[0];
                  if (v?.kind === 'i64') push({ kind: 'f64', value: Number(v.value) });
                  else if (v?.kind === 'f64') push({ kind: 'f64', value: v.value });
                  else throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects i64 or f64`);
                  break;
                }
                case 'std::conv::to_i64':
                case 'to_i64': {
                  const v = hostArgs[0];
                  if (v?.kind === 'i64') push({ kind: 'i64', value: v.value });
                  else if (v?.kind === 'f64') push({ kind: 'i64', value: checkedF64ToI64(v.value) });
                  else throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects f64 or i64`);
                  break;
                }
                case 'std::math::abs':
                case 'math.abs':
                case 'abs': {
                  const v = hostArgs[0];
                  if (v?.kind === 'i64') {
                    push({ kind: 'i64', value: checkI64(v.value < 0n ? -v.value : v.value, 'abs') });
                  } else if (v?.kind === 'f64') {
                    push({ kind: 'f64', value: Math.abs(v.value) });
                  } else {
                    throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects i64 or f64`);
                  }
                  break;
                }
                case 'std::math::abs_f64':
                case 'abs_f64': {
                  const v = hostArgs[0];
                  if (v?.kind !== 'f64') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects f64`);
                  push({ kind: 'f64', value: Math.abs(v.value) });
                  break;
                }
                case 'std::math::min':
                case 'math.min':
                case 'min': {
                  const a = hostArgs[0];
                  const b = hostArgs[1];
                  if (a?.kind !== 'i64' || b?.kind !== 'i64') {
                    throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects (i64, i64)`);
                  }
                  push({ kind: 'i64', value: a.value < b.value ? a.value : b.value });
                  break;
                }
                case 'std::math::max':
                case 'math.max':
                case 'max': {
                  const a = hostArgs[0];
                  const b = hostArgs[1];
                  if (a?.kind !== 'i64' || b?.kind !== 'i64') {
                    throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects (i64, i64)`);
                  }
                  push({ kind: 'i64', value: a.value > b.value ? a.value : b.value });
                  break;
                }
                case 'std::math::sqrt':
                case 'math.sqrt':
                case 'sqrt': {
                  const v = hostArgs[0];
                  if (v?.kind !== 'f64') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects f64`);
                  push({ kind: 'f64', value: Math.sqrt(v.value) });
                  break;
                }
                case 'std::str::len':
                case 'str.len':
                case 'len': {
                  const v = hostArgs[0];
                  if (v?.kind === 'str') push({ kind: 'i64', value: BigInt(Array.from(v.value).length) });
                  else if (v?.kind === 'array_ref') push({ kind: 'i64', value: BigInt(heap.getArray(v.id).items.length) });
                  else throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects str or array`);
                  break;
                }
                case 'std::str::upper':
                case 'str.upper': {
                  const v = hostArgs[0];
                  if (v?.kind !== 'str') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects str`);
                  push({ kind: 'str', value: v.value.toUpperCase() });
                  break;
                }
                case 'std::str::lower':
                case 'str.lower': {
                  const v = hostArgs[0];
                  if (v?.kind !== 'str') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects str`);
                  push({ kind: 'str', value: v.value.toLowerCase() });
                  break;
                }
                case 'std::str::trim':
                case 'str.trim': {
                  const v = hostArgs[0];
                  if (v?.kind !== 'str') throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects str`);
                  push({ kind: 'str', value: v.value.trim() });
                  break;
                }
                case 'std::str::contains':
                case 'str.contains': {
                  const a = hostArgs[0];
                  const b = hostArgs[1];
                  if (a?.kind !== 'str' || b?.kind !== 'str') {
                    throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', `${imp.symbol} expects (str, str)`);
                  }
                  push({ kind: 'bool', value: a.value.includes(b.value) });
                  break;
                }
                default:
                  throw new MvmRuntimeTrap('E_MVM_HOST_ERROR', `Unsupported pure intrinsic '${imp.symbol}'`);
              }
              break;
            }

            const typedHostArgs: HostTypedValue[] = hostArgs.map((arg) => {
              if (arg.kind === 'void') return { tag: 'void', value: '' };
              if (arg.kind === 'i64') return { tag: 'i64', value: arg.value.toString() };
              if (arg.kind === 'f64') return { tag: 'f64', value: String(arg.value) };
              if (arg.kind === 'bool') return { tag: 'bool', value: arg.value ? 'true' : 'false' };
              if (arg.kind === 'str') return { tag: 'str', value: arg.value };
              return { tag: 'str', value: heap.formatValue(arg) };
            });

            const hostRes = hostRegistry.invoke(imp.symbol, imp.capability, typedHostArgs, {
              moduleName: mod.moduleName,
              moduleRequires: mod.requires,
              moduleProvides: mod.provides,
              moduleDenies: mod.denies,
              grantedCapabilities: granted,
              virtualFiles: vfs,
              stdout,
              onConsoleLog: options.onConsoleLog,
              networkHandler: options.networkHandler,
              dbHandler: options.dbHandler,
              fixedTimestampMs: options.fixedTimestampMs,
              usage: hostUsage,
              maxCallsOverride: options.maxHostCallsPerRun,
              maxBytesOverride: options.maxHostBytesPerRun,
            });

            if (!hostRes.ok) {
              throw new MvmRuntimeTrap(
                hostRes.errorCode || 'E_MVM_HOST_ERROR',
                hostRes.error || `Host call '${imp.symbol}' failed`
              );
            }

            switch (hostRes.tag) {
              case 'void':
                push({ kind: 'void' });
                break;
              case 'i64':
                push({ kind: 'i64', value: BigInt(hostRes.value) });
                break;
              case 'f64':
                push({ kind: 'f64', value: Number(hostRes.value) });
                break;
              case 'bool':
                push({ kind: 'bool', value: hostRes.value === 'true' });
                break;
              case 'str':
                push({ kind: 'str', value: hostRes.value });
                break;
            }
            break;
          }

          case MbcOpcode.RET: {
            const ret = pop();
            frames.pop();
            return ret;
          }

          case MbcOpcode.RET_VOID: {
            frames.pop();
            return { kind: 'void' };
          }

          case MbcOpcode.HALT: {
            frames.pop();
            return { kind: 'void' };
          }

          case MbcOpcode.TRAP: {
            throw new MvmRuntimeTrap('E_MVM_USER_TRAP', 'Explicit trap instruction encountered');
          }

          case MbcOpcode.ARRAY_NEW: {
            const count = inst.operands[0];
            const items: MvmValue[] = [];
            for (let i = 0; i < count; i++) {
              items.unshift(pop());
            }
            tempRoots.push(...items);
            try {
              const id = heap.alloc({ kind: 'array', items }, rootProvider);
              push({ kind: 'array_ref', id });
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.ARRAY_GET: {
            const idxVal = pop();
            const arrVal = pop();
            if (arrVal.kind !== 'array_ref' || idxVal.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ARRAY_GET expects array_ref and i64 index');
            }
            const arr = heap.getArray(arrVal.id);
            const idx = Number(idxVal.value);
            if (idx < 0 || idx >= arr.items.length) {
              throw new MvmRuntimeTrap(
                'E_MVM_OUT_OF_BOUNDS',
                `Array index ${idx} out of bounds (length ${arr.items.length})`
              );
            }
            push(arr.items[idx]);
            break;
          }

          case MbcOpcode.ARRAY_SET: {
            const val = pop();
            const idxVal = pop();
            const arrVal = pop();
            if (arrVal.kind !== 'array_ref' || idxVal.kind !== 'i64') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ARRAY_SET expects array_ref and i64 index');
            }
            const idx = Number(idxVal.value);
            tempRoots.push(arrVal, val);
            try {
              heap.arraySet(arrVal.id, idx, val, rootProvider);
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.ARRAY_LEN: {
            const arrVal = pop();
            if (arrVal.kind === 'array_ref') {
              const arr = heap.getArray(arrVal.id);
              push({ kind: 'i64', value: BigInt(arr.items.length) });
            } else if (arrVal.kind === 'bytes_ref') {
              const b = heap.getBytes(arrVal.id);
              push({ kind: 'i64', value: BigInt(b.buffer.length) });
            } else if (arrVal.kind === 'str') {
              push({ kind: 'i64', value: BigInt(arrVal.value.length) });
            } else {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ARRAY_LEN expects array, bytes, or string');
            }
            break;
          }

          case MbcOpcode.ARRAY_PUSH: {
            const val = pop();
            const arrVal = pop();
            if (arrVal.kind !== 'array_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ARRAY_PUSH expects array_ref');
            }
            tempRoots.push(arrVal, val);
            try {
              heap.arrayPush(arrVal.id, val, rootProvider);
            } finally {
              tempRoots.length = 0;
            }
            push({ kind: 'void' });
            break;
          }

          case MbcOpcode.MAP_NEW: {
            const pairCount = inst.operands[0];
            const entries = new Map<string, MvmValue>();
            const poppedPairs: Array<{ k: MvmValue; v: MvmValue }> = [];
            for (let i = 0; i < pairCount; i++) {
              const v = pop();
              const k = pop();
              poppedPairs.push({ k, v });
              tempRoots.push(k, v);
            }
            try {
              for (const pair of poppedPairs) {
                const keyStr = pair.k.kind === 'str' ? pair.k.value : heap.formatValue(pair.k);
                entries.set(keyStr, pair.v);
              }
              const id = heap.alloc({ kind: 'map', entries }, rootProvider);
              push({ kind: 'map_ref', id });
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.MAP_GET: {
            const keyVal = pop();
            const mapVal = pop();
            if (mapVal.kind !== 'map_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'MAP_GET expects map_ref');
            }
            const m = heap.getMap(mapVal.id);
            const keyStr = keyVal.kind === 'str' ? keyVal.value : heap.formatValue(keyVal);
            if (!m.entries.has(keyStr)) {
              throw new MvmRuntimeTrap('E_MVM_KEY_NOT_FOUND', `Map key '${keyStr}' not found`);
            }
            push(m.entries.get(keyStr)!);
            break;
          }

          case MbcOpcode.MAP_SET: {
            const val = pop();
            const keyVal = pop();
            const mapVal = pop();
            if (mapVal.kind !== 'map_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'MAP_SET expects map_ref');
            }
            tempRoots.push(mapVal, keyVal, val);
            try {
              const keyStr = keyVal.kind === 'str' ? keyVal.value : heap.formatValue(keyVal);
              heap.mapSet(mapVal.id, keyStr, val, rootProvider);
            } finally {
              tempRoots.length = 0;
            }
            push({ kind: 'void' });
            break;
          }

          case MbcOpcode.MAP_HAS: {
            const keyVal = pop();
            const mapVal = pop();
            if (mapVal.kind !== 'map_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'MAP_HAS expects map_ref');
            }
            const m = heap.getMap(mapVal.id);
            const keyStr = keyVal.kind === 'str' ? keyVal.value : heap.formatValue(keyVal);
            push({ kind: 'bool', value: m.entries.has(keyStr) });
            break;
          }

          case MbcOpcode.STRUCT_NEW: {
            const structIdx = inst.operands[0];
            const stDesc = mod.structs[structIdx];
            if (!stDesc) {
              throw new MvmRuntimeTrap('E_MVM_INVALID_BYTECODE', `Unknown struct index #${structIdx}`);
            }
            const fields: MvmValue[] = [];
            for (let i = 0; i < stDesc.fields.length; i++) {
              fields.unshift(pop());
            }
            tempRoots.push(...fields);
            try {
              const id = heap.alloc(
                {
                  kind: 'struct',
                  structIdx,
                  name: stDesc.name,
                  fields,
                },
                rootProvider
              );
              push({ kind: 'struct_ref', id });
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.FIELD_GET: {
            const fieldIdx = inst.operands[0];
            const target = pop();
            if (target.kind !== 'struct_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'FIELD_GET expects struct_ref');
            }
            const st = heap.getStruct(target.id);
            if (fieldIdx >= st.fields.length) {
              throw new MvmRuntimeTrap(
                'E_MVM_OUT_OF_BOUNDS',
                `Field index ${fieldIdx} out of bounds on struct '${st.name}'`
              );
            }
            push(st.fields[fieldIdx]);
            break;
          }

          case MbcOpcode.FIELD_SET: {
            const fieldIdx = inst.operands[0];
            const val = pop();
            const target = pop();
            if (target.kind !== 'struct_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'FIELD_SET expects struct_ref');
            }
            tempRoots.push(target, val);
            try {
              heap.fieldSet(target.id, fieldIdx, val, rootProvider);
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.ENUM_NEW: {
            const enumIdx = inst.operands[0];
            const variantIdx = inst.operands[1];
            const enDesc = mod.enums[enumIdx];
            const vrDesc = enDesc?.variants[variantIdx];
            if (!enDesc || !vrDesc) {
              throw new MvmRuntimeTrap('E_MVM_INVALID_BYTECODE', 'Invalid enum/variant index');
            }
            const payload: MvmValue[] = [];
            for (let i = 0; i < vrDesc.arity; i++) {
              payload.unshift(pop());
            }
            tempRoots.push(...payload);
            try {
              const id = heap.alloc(
                {
                  kind: 'enum',
                  enumIdx,
                  variantIdx,
                  variantName: `${enDesc.name}::${vrDesc.name}`,
                  payload,
                },
                rootProvider
              );
              push({ kind: 'enum_ref', id });
            } finally {
              tempRoots.length = 0;
            }
            break;
          }

          case MbcOpcode.ENUM_TAG: {
            const target = pop();
            if (target.kind !== 'enum_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ENUM_TAG expects enum_ref');
            }
            const en = heap.getEnum(target.id);
            push({ kind: 'i64', value: BigInt(en.variantIdx) });
            break;
          }

          case MbcOpcode.ENUM_PAYLOAD: {
            const payloadIdx = inst.operands[0];
            const target = pop();
            if (target.kind !== 'enum_ref') {
              throw new MvmRuntimeTrap('E_MVM_TYPE_ERROR', 'ENUM_PAYLOAD expects enum_ref');
            }
            const en = heap.getEnum(target.id);
            if (payloadIdx >= en.payload.length) {
              throw new MvmRuntimeTrap('E_MVM_OUT_OF_BOUNDS', `Enum payload index ${payloadIdx} out of bounds`);
            }
            push(en.payload[payloadIdx]);
            break;
          }

          default:
            throw new MvmRuntimeTrap(
              'E_MVM_INVALID_OPCODE',
              `Unknown or unsupported opcode 0x${(inst.opcode as any).toString(16)}`
            );
        }
      }

      frames.pop();
      return { kind: 'void' };
    };

    // Execute __init__ first if present
    const initIdx = mod.functions.findIndex((f) => f.name === '__init__');
    try {
      if (initIdx >= 0 && initIdx !== targetFnIdx) {
        executeCall(initIdx, []);
      }
      const finalRet = executeCall(targetFnIdx, []);
      return {
        ok: true,
        phase: 'runtime',
        returnType: finalRet.kind,
        returnValue: heap.formatValue(finalRet),
        stdout,
        steps: stepsExecuted,
        heapObjects: heap.getLiveCount(),
        gcStats: heap.getStats(),
        virtualFiles: vfs,
      };
    } catch (err: any) {
      return {
        ok: false,
        phase: 'runtime',
        returnType: 'void',
        returnValue: 'void',
        stdout,
        steps: stepsExecuted,
        heapObjects: heap.getLiveCount(),
        gcStats: heap.getStats(),
        error: err?.message || String(err),
        virtualFiles: vfs,
      };
    }
  }
}
