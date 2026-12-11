import { formatMIRModule, MIRModule } from '../ir/typed-ir.ts';
import { buildTypedIR } from '../ir/typed-ir-builder.ts';
import { optimizeMIR } from '../ir/ir-optimizer.ts';
import { compileMIRToMbc } from '../bytecode/mbc-compiler.ts';
import { disassembleMbcBytes } from '../bytecode/mbc-reader.ts';
import { analyzeCapabilitiesAndEffects } from '../semantics/capability-analyzer.ts';
import { resolveModuleGraph } from '../semantics/module-resolver.ts';
import { TypeChecker } from '../semantics/type-checker.ts';
import { formatSemanticType, SemanticDiagnostic } from '../semantics/types.ts';
import { SemanticModule } from '../core/ast-v2.ts';
import { detectSyntaxProfile, SyntaxProfile } from '../core/profile.ts';
import type {
  RustAstSummary,
  RustCheckResult,
  RustCompileResult,
  RustEngineCompileOptions,
} from './rust-engine.ts';

/**
 * Strips comments and string literals so keyword detection does not misfire on literals/comments.
 */
function stripStringsAndComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '#') {
      // Beginner comment lines (`# ...`)
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += ' "" ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function sourceChunkHasContractSyntax(raw: string): boolean {
  const clean = stripStringsAndComments(raw);
  // Do NOT hijack legacy Solana domain extension (`PROGRAM Name ... END`)
  if (/^\s*(?:REQUIRES\b[^\n]*\n\s*)*PROGRAM\s+[A-Za-z_]/m.test(clean)) {
    return false;
  }
  if (/(?:^|[^\w])(?:export\s+|EXPORT\s+)?(?:contract|CONTRACT)\s+[A-Za-z_]/.test(clean)) {
    return true;
  }
  if (/\b(?:StateMap|STATE_MAP)\s*</.test(clean)) {
    return true;
  }
  if (/\bSigner\s*</.test(clean)) {
    return true;
  }
  if (/\btoken\.(?:deposit|transfer)\s*\(/.test(clean)) {
    return true;
  }
  if (/\b(?:check|CHECK)\b[\s\S]{0,400}\b(?:else\s+fail|ELSE\s+FAIL)\b/.test(clean)) {
    return true;
  }
  if (/(?:[:\->,<]\s*|ARRAY\s+OF\s+)Address\b/.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Returns true if the source (or any workspace file) uses Stage 12 canonical unified contract
 * constructs or contract primitives (`contract`/`CONTRACT`, `StateMap`, `Signer<Address>`,
 * `token.deposit`/`token.transfer`, `check ... else fail`, `Address`).
 */
export function containsCanonicalContractSyntax(
  source: string,
  files?: Record<string, string>
): boolean {
  if (sourceChunkHasContractSyntax(source)) return true;
  if (files) {
    for (const content of Object.values(files)) {
      if (typeof content === 'string' && sourceChunkHasContractSyntax(content)) {
        return true;
      }
    }
  }
  return false;
}

function buildAstSummary(mod: SemanticModule, tc: TypeChecker | null): RustAstSummary {
  const functions: RustAstSummary['functions'] = mod.functions.map((f) => ({
    name: f.name,
    exported: f.exported,
    params: f.params.map((p) => ({
      name: p.name,
      typeStr: p.type.kind === 'NamedType' ? p.type.name : p.type.kind,
    })),
    returnTypeStr: f.returnType.kind === 'NamedType' ? f.returnType.name : f.returnType.kind,
    effects: [...f.effects],
    line: f.span.line,
  }));

  for (const c of mod.contracts || []) {
    for (const m of c.methods) {
      functions.push({
        name: `${c.name}.${m.name}`,
        exported: m.role !== 'helper',
        params: m.params.map((p) => ({
          name: p.name,
          typeStr: `${p.isSigner ? 'Signer<' : ''}${p.type.kind === 'NamedType' ? p.type.name : p.type.kind}${p.isSigner ? '>' : ''}`,
        })),
        returnTypeStr: m.returnType.kind === 'NamedType' ? m.returnType.name : m.returnType.kind,
        effects: [...m.effects],
        line: m.span.line,
      });
    }
  }

  const structs: RustAstSummary['structs'] = mod.structs.map((s) => ({
    name: s.name,
    exported: s.exported,
    fields: s.fields.map((fl) => ({
      name: fl.name,
      typeStr: fl.type.kind === 'NamedType' ? fl.type.name : fl.type.kind,
    })),
    line: s.span.line,
  }));

  for (const c of mod.contracts || []) {
    structs.push({
      name: c.name,
      exported: c.exported,
      fields: c.stateFields.map((sf) => ({
        name: sf.name,
        typeStr:
          sf.type.kind === 'StateMapType'
            ? 'StateMap'
            : sf.type.kind === 'NamedType'
              ? sf.type.name
              : sf.type.kind,
      })),
      line: c.span.line,
    });
  }

  return {
    moduleName: mod.moduleName || 'main',
    profile: mod.profile,
    functions,
    structs,
    enums: mod.enums.map((e) => ({
      name: e.name,
      exported: e.exported,
      variants: e.variants.map((v) => v.name),
      line: e.span.line,
    })),
    constants: mod.constants.map((c) => ({
      name: c.name,
      typeStr: c.typeAnnotation.kind === 'NamedType' ? c.typeAnnotation.name : c.typeAnnotation.kind,
      line: c.span.line,
    })),
    globals: mod.globals.map((g) => ({
      name: g.name,
      mutable: g.mutable,
      typeStr: g.typeAnnotation.kind === 'NamedType' ? g.typeAnnotation.name : g.typeAnnotation.kind,
      line: g.span.line,
    })),
  };
}

function buildContractDisassemblySection(mir: MIRModule, baseDisasm: string): string {
  if (!mir.contracts || mir.contracts.length === 0) return baseDisasm;
  const lines = [baseDisasm.trimEnd(), ''];
  for (const c of mir.contracts) {
    lines.push(`.contract ${c.name} (stateFields=${c.stateFields.length}, errors=${c.errors.length}, events=${c.events.length}, methods=${c.methods.length})`);
    for (const sf of c.stateFields) {
      lines.push(`  .state ${sf.name}#${sf.index}: ${formatSemanticType(sf.type)}`);
    }
    for (const err of c.errors) {
      lines.push(`  .error ${err.name}(${err.fields.map((f) => `${f.name}: ${formatSemanticType(f.type)}`).join(', ')})`);
    }
    for (const ev of c.events) {
      lines.push(`  .event ${ev.name}(${ev.fields.map((f) => `${f.name}: ${formatSemanticType(f.type)}`).join(', ')})`);
    }
    for (const m of c.methods) {
      const mods = [m.isPayable ? 'payable' : '', m.role].filter(Boolean).join(' ');
      lines.push(`  .${mods} fn ${m.name} (params=${m.params.length}, signers=[${m.signerParams.join(', ')}], effects=[${m.effects.join(', ')}])`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function checkManifestStage12(
  source: string,
  options: RustEngineCompileOptions = {}
): RustCheckResult {
  const resolvedProfile: SyntaxProfile = detectSyntaxProfile(source, options.profile);
  const graph = resolveModuleGraph(source, {
    entryFile: options.entryFile || 'src/main.manifest',
    profile: options.profile,
    files: options.files,
  });

  const merged = graph.mergedModule;
  const tc = new TypeChecker();
  const typeResult = tc.check(merged);
  const capAudit = analyzeCapabilitiesAndEffects(merged);

  const diagnostics: SemanticDiagnostic[] = [
    ...graph.diagnostics,
    ...typeResult.diagnostics,
    ...capAudit.diagnostics,
  ];
  const hasError = diagnostics.some((d) => d.severity === 'error');
  const astSummary = buildAstSummary(merged, tc);

  if (hasError) {
    return {
      ok: false,
      engine: 'manifest-stage12-compiler',
      engineVersion: '1.0.0-stage12',
      engineAbiVersion: 1,
      resolvedProfile,
      moduleName: merged.moduleName || 'main',
      isDomainExtension: false,
      diagnostics,
      capabilityAudit: capAudit,
      astSummary,
    };
  }

  let mir = buildTypedIR(merged, typeResult, capAudit);
  let optimizationStats = undefined;
  if (options.optimize !== false) {
    const opt = optimizeMIR(mir);
    mir = opt.module;
    optimizationStats = opt.stats;
    diagnostics.push(...opt.warnings);
  }

  const irText = formatMIRModule(mir);

  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    engine: 'manifest-stage12-compiler',
    engineVersion: '1.0.0-stage12',
    engineAbiVersion: 1,
    resolvedProfile,
    moduleName: mir.moduleName || 'main',
    isDomainExtension: false,
    diagnostics,
    capabilityAudit: capAudit,
    mir,
    irText,
    optimizationStats,
    astSummary,
  };
}

export function compileManifestStage12(
  source: string,
  options: RustEngineCompileOptions = {}
): RustCompileResult {
  const checked = checkManifestStage12(source, options);
  if (!checked.ok || !checked.mir) {
    return {
      ...checked,
      mbcByteLength: 0,
    };
  }

  const mbc = compileMIRToMbc(checked.mir);
  const baseDisasm = disassembleMbcBytes(mbc.bytes);
  const disassembly = buildContractDisassemblySection(checked.mir, baseDisasm);

  return {
    ...checked,
    mbcBytes: mbc.bytes,
    mbcByteLength: mbc.bytes.byteLength,
    functionCount: mbc.functionCount,
    constantCount: mbc.constantCount,
    importCount: mbc.importCount,
    disassembly,
  };
}
