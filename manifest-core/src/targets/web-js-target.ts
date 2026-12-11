import { MIRExpr, MIRFunction, MIRModule, MIRStmt } from '../ir/typed-ir.ts';
import { capabilityCovers, capabilityOverlaps } from '../runtime/host-providers.ts';
import type { SemanticDiagnostic } from '../semantics/types.ts';
import { SourceMapGenerator } from '../sourcemap/sourcemap.ts';

export interface WebJsBuildResult {
  success: boolean;
  jsCode: string;
  htmlPreview: string;
  sourceMapJson: string;
  diagnostics: SemanticDiagnostic[];
  enforcedCapabilities: {
    allowed: string[];
    denied: string[];
    networkBlocked: boolean;
  };
}

const SUPPORTED_WEBJS_INTRINSICS = new Set<string>([
  'console.print',
  'std::conv::to_str',
  'std::conv::to_f64',
  'std::conv::to_i64',
  'std::math::abs',
  'std::math::abs_f64',
  'std::math::min',
  'std::math::max',
  'std::math::sqrt',
  'std::str::len',
  'std::str::upper',
  'std::str::lower',
  'std::str::trim',
  'std::str::contains',
  'time.now',
  'fs.read_text',
  'fs.write_text',
  'fs.exists',
  'net.get',
  'web.create_element',
  'crypto.hash',
  'std::crypto::sha256',
  'std::crypto::hash',
]);

function assertNever(x: never, label: string): never {
  throw new Error(`Unhandled ${label}: ${JSON.stringify(x)}`);
}

function validateWebJsExpr(expr: MIRExpr, mir: MIRModule, diagnostics: SemanticDiagnostic[]): void {
  switch (expr.kind) {
    case 'ConstInt':
    case 'ConstFloat':
    case 'ConstBool':
    case 'ConstStr':
    case 'ConstVoid':
    case 'LoadLocal':
    case 'LoadGlobal':
      return;
    case 'Unary':
    case 'Cast':
    case 'ArrayLen':
    case 'FieldGet':
    case 'TryPropagate':
      if ('operand' in expr) validateWebJsExpr(expr.operand, mir, diagnostics);
      else if ('target' in expr) validateWebJsExpr(expr.target, mir, diagnostics);
      else if ('object' in expr) validateWebJsExpr(expr.object, mir, diagnostics);
      return;
    case 'ContractStateGet':
      return;
    case 'StateMapGet':
    case 'StateMapContains':
      validateWebJsExpr(expr.key, mir, diagnostics);
      return;
    case 'Binary':
      validateWebJsExpr(expr.left, mir, diagnostics);
      validateWebJsExpr(expr.right, mir, diagnostics);
      return;
    case 'CallFunction':
      for (const a of expr.args) validateWebJsExpr(a, mir, diagnostics);
      return;
    case 'CallIntrinsic': {
      const cap = expr.capability;
      if (cap && cap !== 'pure' && cap !== 'none') {
        if (mir.denies.some((d) => capabilityCovers(d, cap))) {
          diagnostics.push({
            code: 'E_WEBJS_CAPABILITY_DENIED',
            severity: 'error',
            message: `Capability '${cap}' required by '${expr.symbol}' is explicitly denied by module '${mir.moduleName}'.`,
            line: expr.span.line,
            column: expr.span.column,
          });
        } else {
          const implicitConsoleAllowed = cap === 'console' && mir.requires.length === 0;
          const explicitlyRequired = mir.requires.some((r) => capabilityCovers(r, cap));
          if (!implicitConsoleAllowed && !explicitlyRequired) {
            diagnostics.push({
              code: 'E_WEBJS_CAPABILITY_REQUIRED',
              severity: 'error',
              message: `Capability '${cap}' required by '${expr.symbol}' is not declared in module requires.`,
              line: expr.span.line,
              column: expr.span.column,
              hint: `Declare 'requires [${cap}];' (provides does not grant capabilities).`,
            });
          }
        }
      }
      if (!SUPPORTED_WEBJS_INTRINSICS.has(expr.symbol)) {
        diagnostics.push({
          code: 'E_WEBJS_UNSUPPORTED_INTRINSIC',
          severity: 'error',
          message: `Intrinsic '${expr.symbol}' is not supported by the Web/JS backend.`,
          line: expr.span.line,
          column: expr.span.column,
          hint: 'Use a supported stdlib call or target Manifest VM (.mbc).',
        });
      }
      for (const a of expr.args) validateWebJsExpr(a, mir, diagnostics);
      return;
    }
    case 'ArrayNew':
      for (const e of expr.elements) validateWebJsExpr(e, mir, diagnostics);
      return;
    case 'ArrayGet':
      validateWebJsExpr(expr.array, mir, diagnostics);
      validateWebJsExpr(expr.index, mir, diagnostics);
      return;
    case 'ArrayPush':
      validateWebJsExpr(expr.array, mir, diagnostics);
      validateWebJsExpr(expr.value, mir, diagnostics);
      return;
    case 'MapNew':
      for (const ent of expr.entries) {
        validateWebJsExpr(ent.key, mir, diagnostics);
        validateWebJsExpr(ent.value, mir, diagnostics);
      }
      return;
    case 'MapGet':
    case 'MapHas':
      validateWebJsExpr(expr.map, mir, diagnostics);
      validateWebJsExpr(expr.key, mir, diagnostics);
      return;
    case 'MapSet':
      validateWebJsExpr(expr.map, mir, diagnostics);
      validateWebJsExpr(expr.key, mir, diagnostics);
      validateWebJsExpr(expr.value, mir, diagnostics);
      return;
    case 'StructNew':
      for (const f of expr.fields) validateWebJsExpr(f, mir, diagnostics);
      return;
    case 'EnumNew':
      for (const a of expr.args) validateWebJsExpr(a, mir, diagnostics);
      return;
    default:
      assertNever(expr, 'MIRExpr');
  }
}

function validateWebJsStmt(stmt: MIRStmt, mir: MIRModule, diagnostics: SemanticDiagnostic[]): void {
  switch (stmt.kind) {
    case 'StoreLocal':
    case 'StoreGlobal':
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'ArraySet':
      validateWebJsExpr(stmt.array, mir, diagnostics);
      validateWebJsExpr(stmt.index, mir, diagnostics);
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'MapSetStmt':
      validateWebJsExpr(stmt.map, mir, diagnostics);
      validateWebJsExpr(stmt.key, mir, diagnostics);
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'FieldSet':
      validateWebJsExpr(stmt.object, mir, diagnostics);
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'ExprStmt':
      validateWebJsExpr(stmt.expr, mir, diagnostics);
      return;
    case 'If':
      validateWebJsExpr(stmt.condition, mir, diagnostics);
      for (const s of stmt.thenBranch) validateWebJsStmt(s, mir, diagnostics);
      for (const s of stmt.elseBranch) validateWebJsStmt(s, mir, diagnostics);
      return;
    case 'While':
      validateWebJsExpr(stmt.condition, mir, diagnostics);
      for (const s of stmt.body) validateWebJsStmt(s, mir, diagnostics);
      return;
    case 'Break':
    case 'Continue':
      return;
    case 'Return':
      if (stmt.value) validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'Match':
      validateWebJsExpr(stmt.subject, mir, diagnostics);
      for (const arm of stmt.arms) {
        for (const s of arm.body) validateWebJsStmt(s, mir, diagnostics);
      }
      return;
    case 'ContractStateSet':
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'StateMapSet':
      validateWebJsExpr(stmt.key, mir, diagnostics);
      validateWebJsExpr(stmt.value, mir, diagnostics);
      return;
    case 'StateMapRemove':
      validateWebJsExpr(stmt.key, mir, diagnostics);
      return;
    case 'EmitEvent':
      for (const a of stmt.args) validateWebJsExpr(a, mir, diagnostics);
      return;
    case 'CheckFail':
      validateWebJsExpr(stmt.condition, mir, diagnostics);
      for (const a of stmt.args) validateWebJsExpr(a, mir, diagnostics);
      return;
    case 'TokenDeposit':
      validateWebJsExpr(stmt.from, mir, diagnostics);
      validateWebJsExpr(stmt.amount, mir, diagnostics);
      return;
    case 'TokenTransfer':
      validateWebJsExpr(stmt.to, mir, diagnostics);
      validateWebJsExpr(stmt.amount, mir, diagnostics);
      return;
    default:
      assertNever(stmt, 'MIRStmt');
  }
}

/**
 * Compiles general-purpose Typed Manifest IR (`MIRModule`) into a capability-restricted
 * ES JavaScript module + SourceMap v3 + sandboxed HTML execution runner.
 */
export function compileMIRToWebJS(mir: MIRModule): WebJsBuildResult {
  const diagnostics: SemanticDiagnostic[] = [];
  if (mir.contracts && mir.contracts.length > 0) {
    diagnostics.push({
      code: 'E_WEBJS_UNSUPPORTED_CONTRACT',
      severity: 'error',
      message: `Contract '${mir.contracts[0].name}' cannot be compiled to general-purpose JavaScript/Web target.`,
      line: mir.contracts[0].span.line,
      column: mir.contracts[0].span.column,
      hint: 'Compile stateful contracts with MVM (.mbc), Solana (SBF), EVM Solidity, Move, or TON Tact.',
    });
  }
  for (const r of mir.requires) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(r, d)) {
        diagnostics.push({
          code: 'E_WEBJS_CAPABILITY_CONFLICT',
          severity: 'error',
          message: `Capability '${r}' required by module '${mir.moduleName}' conflicts with denies '${d}'.`,
          line: 1,
          column: 1,
        });
      }
    }
  }
  for (const p of mir.provides) {
    for (const d of mir.denies) {
      if (capabilityOverlaps(p, d)) {
        diagnostics.push({
          code: 'E_WEBJS_CAPABILITY_CONFLICT',
          severity: 'error',
          message: `Capability '${p}' provided by module '${mir.moduleName}' conflicts with denies '${d}'.`,
          line: 1,
          column: 1,
        });
      }
    }
  }
  for (const g of mir.globals) validateWebJsExpr(g.init, mir, diagnostics);
  for (const fn of mir.functions) {
    for (const s of fn.body) validateWebJsStmt(s, mir, diagnostics);
  }

  const networkAllowed =
    mir.requires.some((r) => capabilityOverlaps(r, 'net')) &&
    !mir.denies.some((d) => capabilityOverlaps(d, 'net'));

  const sourceMapGen = new SourceMapGenerator('dist/app.js');
  const lines: string[] = [];

  if (diagnostics.some((d) => d.severity === 'error')) {
    return {
      success: false,
      jsCode: '',
      htmlPreview: '',
      sourceMapJson: JSON.stringify(sourceMapGen.toJSON(), null, 2),
      diagnostics,
      enforcedCapabilities: {
        allowed: mir.requires,
        denied: mir.denies,
        networkBlocked: !networkAllowed,
      },
    };
  }

  lines.push(`// Generated by Manifest v1.0 Web/JS Compiler`);
  lines.push(`// Module: ${mir.moduleName} | Requires: [${mir.requires.join(', ')}] | Provides (metadata): [${mir.provides.join(', ')}] | Denies: [${mir.denies.join(', ')}]`);
  lines.push(`const __M_I64_MIN = -9223372036854775808n;`);
  lines.push(`const __M_I64_MAX = 9223372036854775807n;`);
  lines.push(`const __M_REQUIRES = new Set(${JSON.stringify(mir.requires)});`);
  lines.push(`const __M_PROVIDES = Object.freeze(${JSON.stringify(mir.provides)});`);
  lines.push(`const __M_DENIES = new Set(${JSON.stringify(mir.denies)});`);
  lines.push(`const __m_vfs = new Map();`);
  lines.push(`const __m_stdout = [];`);
  lines.push(``);

  if (!networkAllowed) {
    lines.push(`// Capability Guard: 'net' is not granted for this module`);
    lines.push(`const fetch = () => { throw new Error("CapabilityDenied: 'net' capability is not granted for module '${mir.moduleName}'"); };`);
    lines.push(`const XMLHttpRequest = function() { throw new Error("CapabilityDenied: 'net' capability is not granted"); };`);
    lines.push(`const WebSocket = function() { throw new Error("CapabilityDenied: 'net' capability is not granted"); };`);
    lines.push(``);
  }

  lines.push(`function __m_require_cap(cap, op) {`);
  lines.push(`  if (cap === 'pure' || cap === 'none') return;`);
  lines.push(`  for (const d of __M_DENIES) {`);
  lines.push(`    if (cap === d || cap.startsWith(d + '.')) throw new Error("CapabilityDenied: '" + cap + "' is explicitly denied (" + op + ")");`);
  lines.push(`  }`);
  lines.push(`  if (cap === 'console' && __M_REQUIRES.size === 0) return;`);
  lines.push(`  let ok = false;`);
  lines.push(`  for (const r of __M_REQUIRES) {`);
  lines.push(`    if (cap === r || cap.startsWith(r + '.')) { ok = true; break; }`);
  lines.push(`  }`);
  lines.push(`  if (!ok) throw new Error("CapabilityDenied: '" + cap + "' is not declared in module requires (" + op + ")");`);
  lines.push(`}`);
  lines.push(`function __m_validate_vfs_path(p) {`);
  lines.push(`  const s = String(p);`);
  lines.push(`  if (!s || s.indexOf('\\0') !== -1 || s.startsWith('/') || s.startsWith('\\\\') || /^[A-Za-z]:/.test(s) || s.split(/[\\\\/]+/).includes('..')) {`);
  lines.push(`    throw new Error("SecurityError: path traversal or absolute path blocked: " + s);`);
  lines.push(`  }`);
  lines.push(`  return s;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`function __m_i64(v, op) {`);
  lines.push(`  if (v < __M_I64_MIN || v > __M_I64_MAX) throw new Error("IntegerOverflow: checked i64 overflow in " + op);`);
  lines.push(`  return v;`);
  lines.push(`}`);
  lines.push(`function __m_div_i64(a, b) {`);
  lines.push(`  if (b === 0n) throw new Error("DivisionByZero: integer division by zero");`);
  lines.push(`  return __m_i64(a / b, 'div');`);
  lines.push(`}`);
  lines.push(`function __m_mod_i64(a, b) {`);
  lines.push(`  if (b === 0n) throw new Error("DivisionByZero: integer remainder by zero");`);
  lines.push(`  return __m_i64(a % b, 'rem');`);
  lines.push(`}`);
  lines.push(`function __m_div_f64(a, b) {`);
  lines.push(`  if (b === 0) throw new Error("DivisionByZero: float division by zero");`);
  lines.push(`  return a / b;`);
  lines.push(`}`);
  lines.push(`function __m_f64_to_i64(n) {`);
  lines.push(`  if (!Number.isFinite(n)) throw new Error("NumericConversionTrap: non-finite f64 (" + n + ") to i64");`);
  lines.push(`  const t = Math.trunc(n);`);
  lines.push(`  if (t < -9223372036854775808.0 || t >= 9223372036854775808.0) throw new Error("NumericConversionTrap: f64 (" + n + ") out of i64 range");`);
  lines.push(`  return t === 0 ? 0n : BigInt(t);`);
  lines.push(`}`);
  lines.push(`function __m_arr_get(arr, idx) {`);
  lines.push(`  if (!Array.isArray(arr)) throw new TypeError("ArrayGet expected an Array");`);
  lines.push(`  const i = typeof idx === 'bigint' ? Number(idx) : idx;`);
  lines.push(`  if (!Number.isInteger(i) || i < 0 || i >= arr.length) {`);
  lines.push(`    throw new RangeError("ArrayOutOfBounds: index " + String(idx) + " out of range 0.." + arr.length);`);
  lines.push(`  }`);
  lines.push(`  return arr[i];`);
  lines.push(`}`);
  lines.push(`function __m_arr_set(arr, idx, val) {`);
  lines.push(`  if (!Array.isArray(arr)) throw new TypeError("ArraySet expected an Array");`);
  lines.push(`  const i = typeof idx === 'bigint' ? Number(idx) : idx;`);
  lines.push(`  if (!Number.isInteger(i) || i < 0 || i >= arr.length) {`);
  lines.push(`    throw new RangeError("ArrayOutOfBounds: index " + String(idx) + " out of range 0.." + arr.length);`);
  lines.push(`  }`);
  lines.push(`  arr[i] = val;`);
  lines.push(`}`);
  lines.push(`function __m_map_get(map, key) {`);
  lines.push(`  const k = __m_fmt(key);`);
  lines.push(`  if (!map.has(k)) throw new Error("KeyNotFound: key '" + k + "' not found in Map");`);
  lines.push(`  return map.get(k);`);
  lines.push(`}`);
  lines.push(`function __m_eq(a, b) {`);
  lines.push(`  const stack = [[a, b]];`);
  lines.push(`  const ids = new WeakMap();`);
  lines.push(`  let nextId = 1;`);
  lines.push(`  const idOf = (o) => { let id = ids.get(o); if (!id) { id = nextId++; ids.set(o, id); } return id; };`);
  lines.push(`  const visited = new Set();`);
  lines.push(`  while (stack.length > 0) {`);
  lines.push(`    const pair = stack.pop();`);
  lines.push(`    const x = pair[0], y = pair[1];`);
  lines.push(`    if (x === y) continue;`);
  lines.push(`    if (typeof x !== typeof y || x === null || y === null || typeof x !== 'object') return false;`);
  lines.push(`    const pk = idOf(x) + ':' + idOf(y);`);
  lines.push(`    if (visited.has(pk)) continue;`);
  lines.push(`    visited.add(pk);`);
  lines.push(`    if (Array.isArray(x)) {`);
  lines.push(`      if (!Array.isArray(y) || x.length !== y.length) return false;`);
  lines.push(`      for (let i = 0; i < x.length; i++) stack.push([x[i], y[i]]);`);
  lines.push(`    } else if (x instanceof Map) {`);
  lines.push(`      if (!(y instanceof Map) || x.size !== y.size) return false;`);
  lines.push(`      for (const [k, v] of x.entries()) {`);
  lines.push(`        if (!y.has(k)) return false;`);
  lines.push(`        stack.push([v, y.get(k)]);`);
  lines.push(`      }`);
  lines.push(`    } else if (x.__struct) {`);
  lines.push(`      if (!y.__struct || x.__struct !== y.__struct || x.fields.length !== y.fields.length) return false;`);
  lines.push(`      for (let i = 0; i < x.fields.length; i++) stack.push([x.fields[i], y.fields[i]]);`);
  lines.push(`    } else if (x.__enum) {`);
  lines.push(`      if (!y.__enum || x.__enum !== y.__enum || x.tag !== y.tag || x.payload.length !== y.payload.length) return false;`);
  lines.push(`      for (let i = 0; i < x.payload.length; i++) stack.push([x.payload[i], y.payload[i]]);`);
  lines.push(`    } else { return false; }`);
  lines.push(`  }`);
  lines.push(`  return true;`);
  lines.push(`}`);
  lines.push(`const __M_SHA256_K = new Uint32Array([`);
  lines.push(`  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,`);
  lines.push(`  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,`);
  lines.push(`  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,`);
  lines.push(`  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,`);
  lines.push(`  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,`);
  lines.push(`  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,`);
  lines.push(`  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,`);
  lines.push(`  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2`);
  lines.push(`]);`);
  lines.push(`function __m_sha256(str) {`);
  lines.push(`  if (typeof str !== 'string') throw new TypeError('SHA-256 expects a str argument');`);
  lines.push(`  const bytes = new TextEncoder().encode(str);`);
  lines.push(`  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);`);
  lines.push(`  const bitLen = bytes.length * 8;`);
  lines.push(`  const padLen = (bytes.length + 9 + 63) & ~63;`);
  lines.push(`  const msg = new Uint8Array(padLen); msg.set(bytes); msg[bytes.length] = 0x80;`);
  lines.push(`  const dv = new DataView(msg.buffer);`);
  lines.push(`  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);`);
  lines.push(`  dv.setUint32(padLen - 4, bitLen >>> 0, false);`);
  lines.push(`  const W = new Uint32Array(64);`);
  lines.push(`  const rotr = (x, n) => (x >>> n) | (x << (32 - n));`);
  lines.push(`  for (let off = 0; off < padLen; off += 64) {`);
  lines.push(`    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);`);
  lines.push(`    for (let i = 16; i < 64; i++) W[i] = (W[i-16] + (rotr(W[i-15],7)^rotr(W[i-15],18)^(W[i-15]>>>3)) + W[i-7] + (rotr(W[i-2],17)^rotr(W[i-2],19)^(W[i-2]>>>10))) >>> 0;`);
  lines.push(`    let [a, b, c, d, e, f, g, h] = H;`);
  lines.push(`    for (let i = 0; i < 64; i++) {`);
  lines.push(`      const t1 = (h + (rotr(e,6)^rotr(e,11)^rotr(e,25)) + ((e&f)^(~e&g)) + __M_SHA256_K[i] + W[i]) >>> 0;`);
  lines.push(`      const t2 = ((rotr(a,2)^rotr(a,13)^rotr(a,22)) + ((a&b)^(a&c)^(b&c))) >>> 0;`);
  lines.push(`      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;`);
  lines.push(`    }`);
  lines.push(`    H[0]=(H[0]+a)>>>0; H[1]=(H[1]+b)>>>0; H[2]=(H[2]+c)>>>0; H[3]=(H[3]+d)>>>0;`);
  lines.push(`    H[4]=(H[4]+e)>>>0; H[5]=(H[5]+f)>>>0; H[6]=(H[6]+g)>>>0; H[7]=(H[7]+h)>>>0;`);
  lines.push(`  }`);
  lines.push(`  return Array.from(H).map((x) => x.toString(16).padStart(8, '0')).join('');`);
  lines.push(`}`);
  lines.push(`function __m_fmt(v, active) {`);
  lines.push(`  if (v === undefined || v === null) return 'void';`);
  lines.push(`  if (typeof v === 'bigint') return v.toString();`);
  lines.push(`  if (typeof v === 'number') return Number.isInteger(v) ? v + '.0' : String(v);`);
  lines.push(`  if (typeof v === 'boolean') return v ? 'true' : 'false';`);
  lines.push(`  if (typeof v === 'string') return v;`);
  lines.push(`  const seen = active || new Set();`);
  lines.push(`  if (typeof v === 'object') { if (seen.has(v)) return '<Cycle>'; seen.add(v); }`);
  lines.push(`  try {`);
  lines.push(`    if (Array.isArray(v)) return '[' + v.map((x) => __m_fmt(x, seen)).join(', ') + ']';`);
  lines.push(`    if (v instanceof Map) {`);
  lines.push(`      const entries = Array.from(v.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));`);
  lines.push(`      return '{' + entries.map(([k, val]) => k + ': ' + __m_fmt(val, seen)).join(', ') + '}';`);
  lines.push(`    }`);
  lines.push(`    if (v && v.__enum) {`);
  lines.push(`      return v.payload.length === 0 ? v.__enum + '::' + v.variant : v.__enum + '::' + v.variant + '(' + v.payload.map((x) => __m_fmt(x, seen)).join(', ') + ')';`);
  lines.push(`    }`);
  lines.push(`    if (v && v.__struct) {`);
  lines.push(`      return v.__struct + ' { ' + v.fields.map((x) => __m_fmt(x, seen)).join(', ') + ' }';`);
  lines.push(`    }`);
  lines.push(`    return String(v);`);
  lines.push(`  } finally { if (typeof v === 'object') seen.delete(v); }`);
  lines.push(`}`);
  lines.push(`function __m_intrinsic(sym, cap, args) {`);
  lines.push(`  __m_require_cap(cap, sym);`);
  lines.push(`  switch (sym) {`);
  lines.push(`    case 'console.print': {`);
  lines.push(`      const line = args.map((x) => __m_fmt(x)).join(' ');`);
  lines.push(`      __m_stdout.push(line);`);
  lines.push(`      console.log(line);`);
  lines.push(`      return undefined;`);
  lines.push(`    }`);
  lines.push(`    case 'std::conv::to_str': return __m_fmt(args[0]);`);
  lines.push(`    case 'std::conv::to_f64': return Number(args[0]);`);
  lines.push(`    case 'std::conv::to_i64': return __m_f64_to_i64(args[0]);`);
  lines.push(`    case 'std::math::abs': return __m_i64(args[0] < 0n ? -args[0] : args[0], 'abs');`);
  lines.push(`    case 'std::math::abs_f64': return Math.abs(args[0]);`);
  lines.push(`    case 'std::math::min': return args[0] < args[1] ? args[0] : args[1];`);
  lines.push(`    case 'std::math::max': return args[0] > args[1] ? args[0] : args[1];`);
  lines.push(`    case 'std::math::sqrt': return Math.sqrt(args[0]);`);
  lines.push(`    case 'std::str::len': return BigInt(Array.from(String(args[0])).length);`);
  lines.push(`    case 'std::str::upper': return String(args[0]).toUpperCase();`);
  lines.push(`    case 'std::str::lower': return String(args[0]).toLowerCase();`);
  lines.push(`    case 'std::str::trim': return String(args[0]).trim();`);
  lines.push(`    case 'std::str::contains': return String(args[0]).includes(String(args[1]));`);
  lines.push(`    case 'time.now': return BigInt(Date.now());`);
  lines.push(`    case 'fs.read_text': {`);
  lines.push(`      const p = __m_validate_vfs_path(args[0]);`);
  lines.push(`      if (!__m_vfs.has(p)) throw new Error("File not found in virtual workspace: " + p);`);
  lines.push(`      return __m_vfs.get(p);`);
  lines.push(`    }`);
  lines.push(`    case 'fs.write_text': { __m_vfs.set(__m_validate_vfs_path(args[0]), __m_fmt(args[1])); return true; }`);
  lines.push(`    case 'fs.exists': return __m_vfs.has(__m_validate_vfs_path(args[0]));`);
  lines.push(`    case 'net.get':`);
  lines.push(`      throw new Error("UnsupportedRuntimeOperation: synchronous net.get is not available in Web-JS without an async host adapter (requested URL: " + String(args[0]) + ")");`);
  lines.push(`    case 'web.create_element': return '<' + escapeHtmlStr(args[0]) + '>' + escapeHtmlStr(args[1]) + '</' + escapeHtmlStr(args[0]) + '>';`);
  lines.push(`    case 'crypto.hash':`);
  lines.push(`    case 'std::crypto::sha256':`);
  lines.push(`    case 'std::crypto::hash': return __m_sha256(args[0]);`);
  lines.push(`    default: throw new Error("UnsupportedIntrinsic: '" + sym + "' is not supported by the Web/JS runtime");`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(`function escapeHtmlStr(v) { return String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }`);
  lines.push(``);

  lines.push(`const __M_UNINIT = Symbol('uninitialized_global');`);
  lines.push(`function __m_load_global(val, name) {`);
  lines.push(`  if (val === __M_UNINIT) throw new Error("UninitializedGlobalError: Read of uninitialized module variable '" + name + "'");`);
  lines.push(`  return val;`);
  lines.push(`}`);
  lines.push(``);

  for (const g of mir.globals) {
    lines.push(`let __g_${g.slot} = __M_UNINIT; // ${g.name}`);
  }

  for (const fn of mir.functions) {
    emitJsFunction(fn, lines, sourceMapGen);
  }

  const entryCall = mir.entryFunction ? `__fn_${sanitizeIdent(mir.entryFunction)}()` : 'undefined';
  const initCall =
    mir.functions.some((f) => f.name === '__init__') && mir.entryFunction !== '__init__'
      ? `__fn___init__();\n  `
      : '';

  lines.push(`export function __runManifestModule() {`);
  lines.push(`  __m_stdout.length = 0;`);
  for (const g of mir.globals) {
    lines.push(`  __g_${g.slot} = __M_UNINIT;`);
  }
  lines.push(`  ${initCall}const result = ${entryCall};`);
  lines.push(`  return { returnValue: __m_fmt(result), stdout: [...__m_stdout] };`);
  lines.push(`}`);

  const jsCode = lines.join('\n');
  const escapedCode = jsCode
    .replace(/^export function __runManifestModule/m, 'function __runManifestModule')
    .replace(/<\/script>/gi, '<\\/script>');

  const htmlPreview = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(mir.moduleName)} — Manifest Web Target</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; background: #181818; color: #e4e4e7; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    .header { display: flex; align-items: baseline; justify-content: space-between; border-bottom: 1px solid #2d2d2d; padding-bottom: 12px; margin-bottom: 16px; }
    .title { font-size: 15px; font-weight: 600; color: #f4f4f5; }
    .meta { font-size: 12px; color: #a1a1aa; font-family: ui-monospace, monospace; }
    .section-label { font-size: 12px; color: #a1a1aa; margin-bottom: 8px; }
    #manifest-root { margin-bottom: 16px; padding: 14px; background: #1f1f1f; border: 1px solid #2d2d2d; border-radius: 6px; display: none; }
    #manifest-root.active { display: block; }
    pre { margin: 0 0 16px 0; padding: 14px; background: #1f1f1f; border: 1px solid #2d2d2d; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
    .ret { color: #38bdf8; }
    .err { color: #f87171; border-color: #7f1d1d; background: #261717; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">${escapeHtml(mir.moduleName)}</div>
    <div class="meta">Target: JavaScript / Web · Capabilities: ${escapeHtml(mir.requires.join(', ') || 'pure')}${!networkAllowed ? ' · Network Sandboxed' : ''}</div>
  </div>
  <div id="manifest-root"></div>
  <div class="section-label">Standard Output</div>
  <pre id="stdout">(no console output)</pre>
  <div class="section-label">Return Value</div>
  <pre id="retval" class="ret">void</pre>
  <script>
    function __m_sanitize_dom(rawHtml) {
      return String(rawHtml)
        .replace(/<\\s*(script|iframe|object|embed|meta|base)\\b[^>]*>[\\s\\S]*?<\\/\\s*\\1\\s*>/gi, '')
        .replace(/<\\s*(script|iframe|object|embed|meta|base)\\b[^>]*\\/?>/gi, '')
        .replace(/\\s+on[a-z]+\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)/gi, '')
        .replace(/\\b(href|src|action)\\s*=\\s*(["'])\\s*(?:javascript|vbscript):[\\s\\S]*?\\2/gi, '$1=$2#$2');
    }
    function __m_try_mount_dom(text) {
      if (typeof text !== 'string') return false;
      const idx = text.indexOf('<!--MANIFEST_DOM:');
      if (idx === -1) return false;
      const endIdx = text.indexOf('-->', idx + 17);
      if (endIdx === -1) return false;
      const bodyHtml = text.slice(endIdx + 3);
      const root = document.getElementById('manifest-root');
      if (!root) return false;
      const safe = __m_sanitize_dom(bodyHtml);
      const doc = new DOMParser().parseFromString(safe, 'text/html');
      const frag = document.createDocumentFragment();
      while (doc.body.firstChild) frag.appendChild(doc.body.firstChild);
      root.replaceChildren(frag);
      root.classList.add('active');
      return true;
    }
    window.addEventListener('error', (e) => {
      window.parent.postMessage({ __manifestBridge: true, type: 'preview-console', level: 'error', payload: String(e.message) }, '*');
    });
    try {
      ${escapedCode}
      const res = __runManifestModule();
      const domCandidate = res.stdout.find((s) => typeof s === 'string' && s.includes('<!--MANIFEST_DOM:')) || res.returnValue;
      __m_try_mount_dom(domCandidate);
      document.getElementById('stdout').textContent = res.stdout.length ? res.stdout.join('\\n') : '(no console output)';
      document.getElementById('retval').textContent = res.returnValue;
      window.parent.postMessage({ __manifestBridge: true, type: 'manifest-state', payload: { returnValue: res.returnValue, stdoutLines: res.stdout.length, target: 'web-js' } }, '*');
    } catch (err) {
      const outEl = document.getElementById('retval');
      outEl.className = 'err';
      outEl.textContent = err && err.message ? err.message : String(err);
      window.parent.postMessage({ __manifestBridge: true, type: 'preview-console', level: 'error', payload: err && err.message ? err.message : String(err) }, '*');
    }
  </script>
</body>
</html>`;

  return {
    success: true,
    jsCode,
    htmlPreview,
    sourceMapJson: JSON.stringify(sourceMapGen.toJSON(), null, 2),
    diagnostics,
    enforcedCapabilities: {
      allowed: mir.requires,
      denied: mir.denies,
      networkBlocked: !networkAllowed,
    },
  };
}

function sanitizeIdent(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, '_');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function emitJsFunction(fn: MIRFunction, out: string[], sourceMap: SourceMapGenerator): void {
  const params = fn.params.map((p) => `__l_${p.slot}`).join(', ');
  sourceMap.addMapping({
    generatedLine: out.length + 1,
    generatedColumn: 0,
    sourceLine: fn.span.line,
    sourceColumn: fn.span.column,
    name: fn.name,
  });
  out.push(`function __fn_${sanitizeIdent(fn.name)}(${params}) {`);
  for (let i = fn.params.length; i < fn.locals.length; i++) {
    out.push(`  let __l_${i} = undefined;`);
  }
  for (const s of fn.body) {
    emitJsStmt(s, '  ', out, sourceMap);
  }
  out.push(`}`);
}

function emitJsStmt(stmt: MIRStmt, indent: string, out: string[], sourceMap: SourceMapGenerator): void {
  sourceMap.addMapping({
    generatedLine: out.length + 1,
    generatedColumn: indent.length,
    sourceLine: stmt.span.line,
    sourceColumn: stmt.span.column,
  });
  switch (stmt.kind) {
    case 'StoreLocal':
      out.push(`${indent}__l_${stmt.slot} = ${emitJsExpr(stmt.value)};`);
      break;
    case 'StoreGlobal':
      out.push(`${indent}__g_${stmt.slot} = ${emitJsExpr(stmt.value)};`);
      break;
    case 'ArraySet':
      out.push(`${indent}__m_arr_set(${emitJsExpr(stmt.array)}, ${emitJsExpr(stmt.index)}, ${emitJsExpr(stmt.value)});`);
      break;
    case 'MapSetStmt':
      out.push(`${indent}${emitJsExpr(stmt.map)}.set(__m_fmt(${emitJsExpr(stmt.key)}), ${emitJsExpr(stmt.value)});`);
      break;
    case 'FieldSet':
      out.push(`${indent}${emitJsExpr(stmt.object)}.fields[${stmt.fieldIndex}] = ${emitJsExpr(stmt.value)};`);
      break;
    case 'ExprStmt':
      out.push(`${indent}${emitJsExpr(stmt.expr)};`);
      break;
    case 'If':
      out.push(`${indent}if (${emitJsExpr(stmt.condition)}) {`);
      for (const s of stmt.thenBranch) emitJsStmt(s, indent + '  ', out, sourceMap);
      if (stmt.elseBranch.length > 0) {
        out.push(`${indent}} else {`);
        for (const s of stmt.elseBranch) emitJsStmt(s, indent + '  ', out, sourceMap);
      }
      out.push(`${indent}}`);
      break;
    case 'While':
      out.push(`${indent}while (${emitJsExpr(stmt.condition)}) {`);
      for (const s of stmt.body) emitJsStmt(s, indent + '  ', out, sourceMap);
      out.push(`${indent}}`);
      break;
    case 'Break':
      out.push(`${indent}break;`);
      break;
    case 'Continue':
      out.push(`${indent}continue;`);
      break;
    case 'Return':
      out.push(`${indent}return ${stmt.value ? emitJsExpr(stmt.value) : 'undefined'};`);
      break;
    case 'Match': {
      out.push(`${indent}__l_${stmt.tempSlot} = ${emitJsExpr(stmt.subject)};`);
      stmt.arms.forEach((arm, idx) => {
        const prefix = idx === 0 ? 'if' : 'else if';
        if (arm.pattern.kind === 'Wildcard') {
          out.push(`${indent}${idx === 0 ? '{' : 'else {'}`);
        } else if (arm.pattern.kind === 'Literal') {
          const lit =
            arm.pattern.litKind === 'i64'
              ? `${arm.pattern.value}n`
              : JSON.stringify(arm.pattern.value);
          out.push(`${indent}${prefix} (__l_${stmt.tempSlot} === ${lit}) {`);
        } else {
          out.push(`${indent}${prefix} (__l_${stmt.tempSlot} && __l_${stmt.tempSlot}.tag === ${arm.pattern.variantTag}) {`);
          arm.pattern.bindingSlots.forEach((b, bIdx) => {
            out.push(`${indent}  __l_${b.slot} = __l_${stmt.tempSlot}.payload[${bIdx}];`);
          });
        }
        for (const s of arm.body) emitJsStmt(s, indent + '  ', out, sourceMap);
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
      throw new Error(`Contract statement '${stmt.kind}' is unsupported on web-js target`);
    default:
      assertNever(stmt, 'MIRStmt');
  }
}

function emitJsExpr(expr: MIRExpr): string {
  switch (expr.kind) {
    case 'ConstInt':
      return `${expr.value}n`;
    case 'ConstFloat':
      return Number.isInteger(expr.value) ? `${expr.value}.0` : String(expr.value);
    case 'ConstBool':
      return expr.value ? 'true' : 'false';
    case 'ConstStr':
      return JSON.stringify(expr.value);
    case 'ConstVoid':
      return 'undefined';
    case 'LoadLocal':
      return `__l_${expr.slot}`;
    case 'LoadGlobal':
      return `__m_load_global(__g_${expr.slot}, ${JSON.stringify(expr.name)})`;
    case 'Unary':
      if (expr.op === '-' && expr.operand.type.kind === 'i64') {
        return `__m_i64(-(${emitJsExpr(expr.operand)}), 'neg')`;
      }
      return `(${expr.op}(${emitJsExpr(expr.operand)}))`;
    case 'Cast':
      if (expr.castKind === 'i64_to_f64') return `Number(${emitJsExpr(expr.operand)})`;
      if (expr.castKind === 'f64_to_i64') return `__m_f64_to_i64(${emitJsExpr(expr.operand)})`;
      return `__m_fmt(${emitJsExpr(expr.operand)})`;
    case 'Binary': {
      const l = emitJsExpr(expr.left);
      const r = emitJsExpr(expr.right);
      const isStr =
        expr.op === '+' &&
        (expr.type.kind === 'str' || expr.left.type.kind === 'str' || expr.right.type.kind === 'str');
      if (isStr) return `(__m_fmt(${l}) + __m_fmt(${r}))`;
      if (expr.left.type.kind === 'i64' && expr.right.type.kind === 'i64') {
        if (expr.op === '+') return `__m_i64((${l}) + (${r}), 'add')`;
        if (expr.op === '-') return `__m_i64((${l}) - (${r}), 'sub')`;
        if (expr.op === '*') return `__m_i64((${l}) * (${r}), 'mul')`;
        if (expr.op === '/') return `__m_div_i64(${l}, ${r})`;
        if (expr.op === '%') return `__m_mod_i64(${l}, ${r})`;
      }
      if (expr.left.type.kind === 'f64' && expr.op === '/') {
        return `__m_div_f64(${l}, ${r})`;
      }
      if (expr.op === '==') return `__m_eq(${l}, ${r})`;
      if (expr.op === '!=') return `(!__m_eq(${l}, ${r}))`;
      return `(${l} ${expr.op} ${r})`;
    }
    case 'CallFunction':
      return `__fn_${sanitizeIdent(expr.callee)}(${expr.args.map(emitJsExpr).join(', ')})`;
    case 'CallIntrinsic':
      return `__m_intrinsic(${JSON.stringify(expr.symbol)}, ${JSON.stringify(expr.capability)}, [${expr.args.map(emitJsExpr).join(', ')}])`;
    case 'ArrayNew':
      return `[${expr.elements.map(emitJsExpr).join(', ')}]`;
    case 'ArrayGet':
      return `__m_arr_get(${emitJsExpr(expr.array)}, ${emitJsExpr(expr.index)})`;
    case 'ArrayLen':
      return `BigInt(Array.isArray(${emitJsExpr(expr.target)}) ? ${emitJsExpr(expr.target)}.length : Array.from(String(${emitJsExpr(expr.target)})).length)`;
    case 'ArrayPush':
      return ` void (${emitJsExpr(expr.array)}.push(${emitJsExpr(expr.value)}))`;
    case 'MapNew':
      return `new Map([${expr.entries.map((e) => `[__m_fmt(${emitJsExpr(e.key)}), ${emitJsExpr(e.value)}]`).join(', ')}])`;
    case 'MapGet':
      return `__m_map_get(${emitJsExpr(expr.map)}, ${emitJsExpr(expr.key)})`;
    case 'MapSet':
      return ` void (${emitJsExpr(expr.map)}.set(__m_fmt(${emitJsExpr(expr.key)}), ${emitJsExpr(expr.value)}))`;
    case 'MapHas':
      return `${emitJsExpr(expr.map)}.has(__m_fmt(${emitJsExpr(expr.key)}))`;
    case 'StructNew':
      return `({ __struct: ${JSON.stringify(expr.structName)}, fields: [${expr.fields.map(emitJsExpr).join(', ')}] })`;
    case 'FieldGet':
      return `${emitJsExpr(expr.object)}.fields[${expr.fieldIndex}]`;
    case 'EnumNew':
      return `({ __enum: ${JSON.stringify(expr.enumName)}, variant: ${JSON.stringify(expr.variantName)}, tag: ${expr.variantTag}, payload: [${expr.args.map(emitJsExpr).join(', ')}] })`;
    case 'TryPropagate':
      return `((__r) => { if (__r && __r.tag === 1) throw new Error(__m_fmt(__r)); return __r ? __r.payload[0] : __r; })(${emitJsExpr(expr.operand)})`;
    case 'ContractStateGet':
    case 'StateMapGet':
    case 'StateMapContains':
      throw new Error(`Contract expression '${expr.kind}' is unsupported on web-js target`);
    default:
      assertNever(expr, 'MIRExpr');
  }
}
