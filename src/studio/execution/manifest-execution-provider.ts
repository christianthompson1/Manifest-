/**
 * Manifest Studio - Manifest Execution & Build Provider (v1.0)
 * Supports:
 * 1. Manifest VM (.mbc) — Compiles to portable .mbc bytecode, verifies, and executes on the Rust MVM (WASM).
 * 2. Direct .mbc binary execution — Verifies and runs workspace .mbc files on the Rust MVM.
 * 3. JavaScript / Web — Mounts reactive DOM apps (APP/PAGE) or capability-sandboxed Web modules.
 * 4. WebAssembly (.wasm) — Compiles numeric/control-flow Manifest modules to W3C .wasm and executes via WebAssembly VM.
 * 5. Native — Emits standalone safe Rust source (`build/<mod>.rs`) and reports host `rustc` requirement honestly.
 * 6. Solana (SBF) — Emits Anchor Rust + IDL JSON and runs deterministic local account simulation.
 */

import {
  ExecutionProvider,
  ProjectKind,
  ProviderCapability,
  ExecutionOptions,
  UnifiedExecutionResult,
} from './execution-types.ts';
import { ManifestProject, ProjectFile, StudioDiagnostic } from '../types.ts';
import {
  runManifestPipeline,
  decodeMbcFileContent,
} from '../compiler-service.ts';
import { WasmExecutionProvider } from './wasm-execution-provider.ts';
import {
  isSolanaProgramSource,
  executeMbcInRustVm,
  disassembleMbcBytes,
  verifyMbcBytes,
  decodeMbcContainer,
  resolveCompilerTarget,
  capabilityCovers,
  ContractExecutionSession,
} from '../../../manifest-core/src/index.ts';
import { SolanaSimulator } from '../../../manifest-core/src/solana/solana-simulator.ts';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const KNOWN_BRAND_ASSETS = new Set([
  'assets/brand/manifest-symbol.svg',
  'assets/brand/manifest-wordmark.svg',
  'assets/brand/manifest-logo-dark.svg',
  'assets/brand/manifest-logo-light.svg',
  'assets/brand/manifest-icon.svg',
  'assets/brand/favicon.svg',
  'assets/brand/manifest-brand-reference.png',
]);

const MIME_BY_EXT: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  json: 'application/json',
  csv: 'text/csv',
  xml: 'application/xml',
  txt: 'text/plain',
  css: 'text/css',
  wasm: 'application/wasm',
  mbc: 'application/x-manifest-bytecode',
};

const brandAssetCache = new Map<string, string>();

export function sanitizeAssetPath(rawPath: string): { valid: boolean; normalized: string; reason?: string } {
  if (!rawPath || typeof rawPath !== 'string') {
    return { valid: false, normalized: '', reason: 'Asset path must be a non-empty string.' };
  }
  if (rawPath.includes('\0')) {
    return { valid: false, normalized: '', reason: 'Asset path contains invalid null byte.' };
  }
  const slashNormalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (slashNormalized.startsWith('/')) {
    return { valid: false, normalized: '', reason: `Absolute asset path "${rawPath}" is not permitted; use workspace-relative "assets/..." paths.` };
  }
  const segments = slashNormalized.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    return { valid: false, normalized: '', reason: `Path traversal ("..") in asset path "${rawPath}" is rejected.` };
  }
  const normalized = segments.join('/');
  return { valid: true, normalized };
}

function inferMimeType(path: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.trim()) return explicitMime;
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function utf8ToBase64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodeAssetDataUrl(file: ProjectFile): string {
  if (file.content.startsWith('data:')) {
    return file.content;
  }
  const mime = inferMimeType(file.path, file.mimeType);
  return `data:${mime};base64,${utf8ToBase64(file.content)}`;
}

function extractAssetReferences(source: string): Array<{ path: string; line: number }> {
  const refs: Array<{ path: string; line: number }> = [];
  const seen = new Set<string>();
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    const candidates: string[] = [];

    // 1. String literals containing assets/
    for (const m of lineText.matchAll(/["']([^"'\n]*(?:\.\.\/|\/)?assets\/[^"'\n]+)["']/g)) {
      candidates.push(m[1]);
    }
    // 2. Explicit asset/media path assignments in v1 declarations
    for (const m of lineText.matchAll(/\b(?:src|asset|icon|logo|image|avatar|banner|media|poster)(?:_[a-z0-9_]+)?\b\s*(?::\s*[a-zA-Z0-9_<>\[\]]+\s*)?[:=]\s*["']([^"'\n]+)["']/gi)) {
      const val = m[1];
      if (val.includes('/') || val.includes('\\') || /\.(?:svg|png|jpe?g|webp|gif|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf)$/i.test(val)) {
        candidates.push(val);
      }
    }

    for (const ref of candidates) {
      if (/^(?:https?:|data:|blob:)/i.test(ref)) continue;
      if (ref.includes('\\n')) continue;
      const key = `${i + 1}:${ref}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push({ path: ref, line: i + 1 });
      }
    }
  }
  return refs;
}

export interface CollectedAssetEntry {
  file: ProjectFile;
  normalizedPath: string;
  dataUrl: string;
  mimeType: string;
  sizeBytes: number;
}

export class ManifestExecutionProvider implements ExecutionProvider {
  public readonly id = 'manifest-provider';
  public readonly name = 'Manifest Language & Rust MVM Runtime';
  public readonly supportedKinds: ProjectKind[] = ['manifest'];

  public detect(project: ManifestProject, activeFile?: ProjectFile): boolean {
    if (project.kind === 'manifest') return true;
    if (
      activeFile &&
      (activeFile.language === 'manifest' ||
        activeFile.language === 'mbc' ||
        activeFile.path.endsWith('.manifest') ||
        activeFile.path.endsWith('.mbc'))
    ) {
      return true;
    }
    return project.files.some(
      (f) =>
        f.language === 'manifest' ||
        f.language === 'mbc' ||
        f.path.endsWith('.manifest') ||
        f.path.endsWith('.mbc')
    );
  }

  private collectWorkspaceTextFiles(project: ManifestProject): Record<string, string> {
    const map: Record<string, string> = {};
    for (const f of project.files) {
      if (!f.isBinary && !f.path.endsWith('/.gitkeep')) {
        map[f.path] = f.content;
      }
    }
    return map;
  }

  public collectWorkspaceAssets(project: ManifestProject): CollectedAssetEntry[] {
    const entries: CollectedAssetEntry[] = [];
    for (const f of project.files) {
      if (f.path.endsWith('/.gitkeep')) continue;
      if (f.path.startsWith('build/') || f.path.startsWith('dist/')) continue;
      const isAsset =
        f.path.startsWith('assets/') ||
        f.path.startsWith('public/assets/') ||
        Boolean(f.isBinary && !f.path.endsWith('.mbc') && !f.path.endsWith('.wasm'));
      if (!isAsset) continue;

      const check = sanitizeAssetPath(f.path.replace(/^public\//, ''));
      if (!check.valid) continue;

      const mimeType = inferMimeType(check.normalized, f.mimeType);
      const dataUrl = encodeAssetDataUrl(f);
      const sizeBytes = f.isBinary
        ? (f.content.startsWith('data:') ? Math.floor(((f.content.split(',')[1] || '').length * 3) / 4) : f.content.length)
        : new TextEncoder().encode(f.content).byteLength;

      entries.push({
        file: f,
        normalizedPath: check.normalized,
        dataUrl,
        mimeType,
        sizeBytes,
      });
    }
    return entries;
  }

  public auditAssetReferences(source: string, project: ManifestProject): StudioDiagnostic[] {
    const diagnostics: StudioDiagnostic[] = [];
    const workspaceAssets = new Set(this.collectWorkspaceAssets(project).map((a) => a.normalizedPath));
    const allProjectPaths = new Set(project.files.map((f) => f.path.replace(/^\.\//, '')));
    const refs = extractAssetReferences(source);

    for (const ref of refs) {
      const check = sanitizeAssetPath(ref.path);
      if (!check.valid) {
        diagnostics.push({
          line: ref.line,
          column: 1,
          severity: 'warning',
          source: 'compiler',
          code: 'W_ASSET_UNSAFE_PATH',
          message: check.reason || `Unsafe asset reference "${ref.path}" rejected.`,
          hint: 'Use a project-relative path under "assets/" without ".." segments.',
        });
        continue;
      }

      if (
        !workspaceAssets.has(check.normalized) &&
        !allProjectPaths.has(check.normalized) &&
        !KNOWN_BRAND_ASSETS.has(check.normalized)
      ) {
        diagnostics.push({
          line: ref.line,
          column: 1,
          severity: 'warning',
          source: 'compiler',
          code: 'W_ASSET_MISSING',
          message: `Referenced asset "${ref.path}" was not found in workspace files.`,
          hint: 'Import the file using the Asset Manager panel so it resolves in preview and builds.',
        });
      }
    }

    return diagnostics;
  }

  private async resolvePreviewAssetMap(source: string, project: ManifestProject): Promise<Record<string, string>> {
    const assetMap: Record<string, string> = {};
    for (const entry of this.collectWorkspaceAssets(project)) {
      assetMap[entry.normalizedPath] = entry.dataUrl;
    }

    // In browser environments, eagerly inline referenced built-in brand SVGs into data URLs
    // so sandbox="allow-scripts" srcDoc previews render brand graphics without cross-origin hurdles.
    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      const origin = window.location.origin;
      const refs = extractAssetReferences(source);
      const brandPathsToFetch = new Set<string>();
      for (const r of refs) {
        const chk = sanitizeAssetPath(r.path);
        if (chk.valid && KNOWN_BRAND_ASSETS.has(chk.normalized) && !assetMap[chk.normalized]) {
          brandPathsToFetch.add(chk.normalized);
        }
      }

      if (brandPathsToFetch.size === 0) {
        return assetMap;
      }

      await Promise.all(
        Array.from(brandPathsToFetch).map(async (bp) => {
          if (brandAssetCache.has(bp)) {
            assetMap[bp] = brandAssetCache.get(bp)!;
            return;
          }
          try {
            const resp = await fetch(`${origin}/${bp}`);
            if (resp.ok) {
              const svgText = await resp.text();
              if (svgText.includes('<svg')) {
                const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svgText)}`;
                brandAssetCache.set(bp, dataUrl);
                assetMap[bp] = dataUrl;
              }
            }
          } catch {
            // Fallback to origin URL inside preview bootstrap if offline/test
          }
        })
      );
    }

    return assetMap;
  }

  private determineEffectiveTarget(
    source: string,
    project: ManifestProject,
    options: ExecutionOptions
  ): string {
    const explicit = options.compilerTarget || project.compilerTarget;
    if (explicit && explicit !== 'auto') {
      return explicit;
    }
    if (options.target && options.target !== 'js' && options.target !== 'auto') {
      return options.target;
    }
    if (isSolanaProgramSource(source)) {
      return 'solana-sbf';
    }
    // General-purpose Manifest v1.0 defaults to the portable Rust Manifest Virtual Machine (.mbc)
    return 'mvm';
  }

  public async validate(
    project: ManifestProject,
    activeFile?: ProjectFile
  ): Promise<{ isValid: boolean; diagnostics: StudioDiagnostic[] }> {
    const resolved = this.resolveEntryFile(project, activeFile);
    if (!resolved.file) {
      return {
        isValid: false,
        diagnostics: [
          {
            line: 1,
            column: 1,
            message: resolved.error || 'No Manifest entry file found.',
            severity: 'error',
            source: 'validator',
          },
        ],
      };
    }

    if (resolved.file.language === 'mbc' || resolved.file.path.endsWith('.mbc')) {
      const bytes = decodeMbcFileContent(resolved.file.content);
      if (!bytes) {
        return {
          isValid: false,
          diagnostics: [{ line: 1, column: 1, message: 'Invalid .mbc binary payload.', severity: 'error', source: 'bytecode' }],
        };
      }
      try {
        const ver = verifyMbcBytes(bytes);
        return {
          isValid: ver.valid,
          diagnostics: ver.errors.map((m) => ({ line: 1, column: 1, message: m, severity: 'error', source: 'bytecode' })),
        };
      } catch (e: any) {
        return {
          isValid: false,
          diagnostics: [{ line: 1, column: 1, message: e.message || String(e), severity: 'error', source: 'bytecode' }],
        };
      }
    }

    const effectiveTarget = this.determineEffectiveTarget(resolved.file.content, project, {});
    const res = await runManifestPipeline(resolved.file.content, effectiveTarget, {
      profile: project.syntaxProfile,
      modulePath: resolved.file.path,
      files: this.collectWorkspaceTextFiles(project),
    });
    return {
      isValid: res.success,
      diagnostics: res.diagnostics,
    };
  }

  public async execute(
    project: ManifestProject,
    options: ExecutionOptions = {}
  ): Promise<UnifiedExecutionResult> {
    const startTime = performance.now();
    const runId = options.runId || `manifest-run-${Date.now()}`;
    const targetActivePath = options.activeFilePath ?? project.activeFilePath;
    const activeFile = targetActivePath
      ? project.files.find((f) => f.path === targetActivePath)
      : undefined;
    const resolved = this.resolveEntryFile(project, activeFile);

    if (!resolved.file) {
      const errMessage = resolved.error || 'No Manifest entry file found in project.';
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        diagnostics: [
          {
            line: 1,
            column: 1,
            message: errMessage,
            severity: 'error',
            source: 'compiler',
          },
        ],
        logs: [`[Manifest Provider] Error: ${errMessage}`],
        durationMs: Math.round(performance.now() - startTime),
        error: errMessage,
      };
    }

    const entryFile = resolved.file;
    const workspaceFiles = this.collectWorkspaceTextFiles(project);

    // ------------------------------------------------------------------------
    // Direct .mbc Bytecode Execution on Rust MVM
    // ------------------------------------------------------------------------
    if (entryFile.language === 'mbc' || entryFile.path.endsWith('.mbc')) {
      const mbcBytes = decodeMbcFileContent(entryFile.content);
      if (!mbcBytes) {
        const msg = `Failed to decode binary bytecode from "${entryFile.path}".`;
        return {
          runId,
          timestamp: Date.now(),
          success: false,
          providerId: this.id,
          projectKind: 'manifest',
          previewKind: 'diagnostic-error',
          resolvedEntryPath: entryFile.path,
          targetId: 'mvm',
          diagnostics: [{ line: 1, column: 1, message: msg, severity: 'error', source: 'bytecode' }],
          logs: [`[Rust MVM] ${msg}`],
          durationMs: Math.round(performance.now() - startTime),
          error: msg,
        };
      }
      return this.executeBytesOnRustMvm(runId, entryFile.path, mbcBytes, workspaceFiles, startTime);
    }

    const effectiveTarget = this.determineEffectiveTarget(entryFile.content, project, options);
    const targetMeta = resolveCompilerTarget(effectiveTarget);

    // Native target cannot execute inside the browser sandbox — report honestly!
    if (effectiveTarget === 'native') {
      const pipelineRes = await runManifestPipeline(entryFile.content, 'native', {
        profile: options.syntaxProfile || project.syntaxProfile,
        modulePath: entryFile.path,
        files: workspaceFiles,
      });
      const msg =
        'Native OS executables cannot run inside a browser sandbox. Use "Build" to emit standalone Rust source (build/*.rs) for host `rustc`, or select "Manifest VM (.mbc)" or "WebAssembly (.wasm)" to run directly in Studio.';
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryFile.path,
        targetId: 'native',
        targetStatus: 'requires-toolchain',
        syntaxProfile: pipelineRes.syntaxProfile,
        outputCode: pipelineRes.outputCode,
        ir: pipelineRes.ir,
        irText: pipelineRes.irText,
        capabilityAudit: pipelineRes.capabilityAudit,
        artifacts: pipelineRes.artifacts,
        diagnostics: [
          ...pipelineRes.diagnostics,
          {
            line: 1,
            column: 1,
            severity: 'error',
            source: 'compiler',
            code: 'E_NATIVE_BROWSER_SANDBOX',
            message: msg,
            hint: 'Click "Build" to generate standalone safe Rust source in build/, or switch target to Manifest VM (.mbc).',
          },
        ],
        logs: [`[Native Backend] ${msg}`],
        durationMs: Math.round(performance.now() - startTime),
        error: msg,
      };
    }

    // Move target requires external Aptos/Move CLI — never fabricate Move VM execution in browser!
    if (effectiveTarget === 'move') {
      const pipelineRes = await runManifestPipeline(entryFile.content, 'move', {
        profile: options.syntaxProfile || project.syntaxProfile,
        modulePath: entryFile.path,
        files: workspaceFiles,
      });
      const msg =
        'Aptos Move bytecode compilation and Move VM execution require an external host CLI (`aptos`, `move`, or `sui`). Use "Build" to emit Move.toml and sources/*.move.';
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryFile.path,
        targetId: 'move',
        targetStatus: 'requires-toolchain',
        syntaxProfile: pipelineRes.syntaxProfile,
        outputCode: pipelineRes.outputCode,
        ir: pipelineRes.ir,
        irText: pipelineRes.irText,
        capabilityAudit: pipelineRes.capabilityAudit,
        artifacts: pipelineRes.artifacts,
        diagnostics: [
          ...pipelineRes.diagnostics,
          {
            line: 1,
            column: 1,
            severity: 'error',
            source: 'compiler',
            code: 'E_MOVE_TOOLCHAIN_REQUIRED',
            message: msg,
            hint: 'Click "Build" to emit Move source files, or switch target to MVM / EVM / TON.',
          },
        ],
        logs: [`[Move Backend] ${msg}`],
        durationMs: Math.round(performance.now() - startTime),
        error: msg,
      };
    }

    const pipelineRes = await runManifestPipeline(entryFile.content, effectiveTarget, {
      profile: options.syntaxProfile || project.syntaxProfile,
      modulePath: entryFile.path,
      files: workspaceFiles,
    });

    if (!pipelineRes.success) {
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryFile.path,
        targetId: pipelineRes.targetId || effectiveTarget,
        targetStatus: pipelineRes.targetStatus || targetMeta?.status,
        syntaxProfile: pipelineRes.syntaxProfile,
        previewHtml: this.generateErrorHtml(entryFile.path, pipelineRes.diagnostics),
        outputCode: pipelineRes.outputCode,
        diagnostics: pipelineRes.diagnostics,
        logs: pipelineRes.diagnostics.map((d) => `[${d.severity.toUpperCase()}] line ${d.line}: ${d.message}`),
        durationMs: Math.round(performance.now() - startTime),
        ir: pipelineRes.ir,
        irText: pipelineRes.irText,
        disassembly: pipelineRes.disassembly,
        capabilityAudit: pipelineRes.capabilityAudit,
        error: pipelineRes.diagnostics[0]?.message || 'Compilation failed',
      };
    }

    // ------------------------------------------------------------------------
    // Target 1: Rust Manifest Virtual Machine (.mbc) & Stage 12 Contract Session
    // ------------------------------------------------------------------------
    const hasCanonicalContracts =
      Array.isArray(pipelineRes.ir?.contracts) && pipelineRes.ir.contracts.length > 0;
    const hasEntryFn = Boolean(
      pipelineRes.ir?.entryFunction ||
        pipelineRes.ir?.functions?.some((f: any) => f.name === 'main')
    );

    if (effectiveTarget === 'mvm' && hasCanonicalContracts && !hasEntryFn) {
      return this.executeCanonicalContractOnMvmSession(
        runId,
        entryFile.path,
        pipelineRes,
        workspaceFiles,
        startTime
      );
    }

    if (effectiveTarget === 'mvm' && pipelineRes.mbcBytes) {
      return this.executeBytesOnRustMvm(
        runId,
        entryFile.path,
        pipelineRes.mbcBytes,
        workspaceFiles,
        startTime,
        pipelineRes
      );
    }

    // ------------------------------------------------------------------------
    // Target 2: Standalone WebAssembly (.wasm)
    // ------------------------------------------------------------------------
    if (effectiveTarget === 'wasm') {
      const wasmArtifact = pipelineRes.artifacts.find((a) => a.fileName.endsWith('.wasm'));
      if (wasmArtifact) {
        const wasmProvider = new WasmExecutionProvider();
        const syntheticProj: ManifestProject = {
          id: `${project.id}-wasm-exec`,
          name: project.name,
          kind: 'wasm',
          activeFilePath: wasmArtifact.fileName,
          files: [
            {
              id: 'compiled-wasm',
              name: wasmArtifact.fileName.split('/').pop() || 'module.wasm',
              path: wasmArtifact.fileName,
              language: 'wasm',
              content: wasmArtifact.content,
              isBinary: true,
              mimeType: 'application/wasm',
            },
          ],
        };
        const wasmExec = await wasmProvider.execute(syntheticProj, {
          activeFilePath: wasmArtifact.fileName,
          runId,
        });
        return {
          ...wasmExec,
          providerId: this.id,
          projectKind: 'manifest',
          resolvedEntryPath: entryFile.path,
          targetId: 'wasm',
          targetStatus: 'implemented',
          syntaxProfile: pipelineRes.syntaxProfile,
          outputCode: pipelineRes.outputCode,
          ir: pipelineRes.ir,
          irText: pipelineRes.irText,
          capabilityAudit: pipelineRes.capabilityAudit,
          artifacts: pipelineRes.artifacts,
          diagnostics: [...pipelineRes.diagnostics, ...wasmExec.diagnostics],
          logs: [
            `[WASM Backend] Compiled "${entryFile.path}" -> ${wasmArtifact.fileName} (${wasmArtifact.sizeBytes} bytes)`,
            ...wasmExec.logs,
          ],
          durationMs: Math.round(performance.now() - startTime),
        };
      }
    }

    // ------------------------------------------------------------------------
    // Target 3: Solana (SBF) Local Simulation + Anchor Codegen
    // ------------------------------------------------------------------------
    if (effectiveTarget === 'solana-sbf' || effectiveTarget === 'solana' || effectiveTarget === 'anchor') {
      const solanaProgram = pipelineRes.ir?.solanaProgram;
      const canonicalContract = pipelineRes.ir?.contracts?.[0];
      if (!solanaProgram && canonicalContract) {
        const hostCaps = new Set(['console', 'crypto', 'state', 'token', 'event']);
        const reqs: string[] = Array.isArray(pipelineRes.ir?.requires) ? pipelineRes.ir.requires : [];
        const denies: string[] = Array.isArray(pipelineRes.ir?.denies) ? pipelineRes.ir.denies : [];
        const granted = reqs.filter(
          (c) =>
            Array.from(hostCaps).some((hc) => capabilityCovers(hc, c)) &&
            !denies.some((d) => capabilityCovers(d, c))
        );
        const session = new ContractExecutionSession(pipelineRes.ir, canonicalContract.name, {
          grantedCapabilities: granted,
          virtualFiles: workspaceFiles,
        });
        let simStepSummary = `Anchor Rust & IDL generated for canonical contract "${canonicalContract.name}"`;
        const zeroArgInit = canonicalContract.methods.find(
          (m: any) => m.role === 'init' && m.params.length === 0
        );
        if (zeroArgInit) {
          const initRes = session.callMethod(zeroArgInit.name, {
            args: [],
            sender: 'ManifestHost11111111111111111111111111111111',
          });
          simStepSummary = initRes.ok
            ? `Anchor Rust generated; executed init "${zeroArgInit.name}" in ContractExecutionSession`
            : `Anchor init "${zeroArgInit.name}" reverted: ${initRes.error}`;
        }
        const durationMs = Math.round(performance.now() - startTime);
        return {
          runId,
          timestamp: Date.now(),
          success: true,
          providerId: this.id,
          projectKind: 'manifest',
          previewKind: 'terminal-output',
          resolvedEntryPath: entryFile.path,
          targetId: 'solana-sbf',
          targetStatus: 'available-with-limitations',
          syntaxProfile: pipelineRes.syntaxProfile,
          previewHtml: this.generateSolanaPreviewHtml(
            entryFile.path,
            { programName: canonicalContract.name },
            simStepSummary,
            pipelineRes.outputCode || '',
            {
              contract_state: {
                data: session.getStateSnapshot(),
              },
            }
          ),
          outputCode: pipelineRes.outputCode,
          ir: pipelineRes.ir,
          irText: pipelineRes.irText,
          capabilityAudit: pipelineRes.capabilityAudit,
          artifacts: pipelineRes.artifacts,
          diagnostics: pipelineRes.diagnostics,
          logs: [
            `[Solana Backend] Generated Anchor Rust & IDL for canonical contract "${canonicalContract.name}" in ${durationMs}ms`,
            `[Contract Session] ${simStepSummary}`,
            `[Toolchain Info] Binary .so compilation requires external \`cargo-build-sbf\` / \`anchor\`.`,
          ],
          durationMs,
        };
      }

      const sim = new SolanaSimulator(solanaProgram);
      sim.initializeDefaultAccounts();
      const firstIx = solanaProgram?.instructions?.[0];
      let simStepSummary = 'Initialized program accounts';
      if (firstIx) {
        const tx = sim.executeInstruction(firstIx.name, 'Authority1111111111111111111111111111111111');
        simStepSummary = tx.success
          ? `Executed instruction "${firstIx.name}" (${tx.computeUnitsUsed} CU)`
          : `Instruction "${firstIx.name}" rejected: ${tx.error}`;
      }
      const durationMs = Math.round(performance.now() - startTime);
      return {
        runId,
        timestamp: Date.now(),
        success: true,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'terminal-output',
        resolvedEntryPath: entryFile.path,
        targetId: 'solana-sbf',
        targetStatus: 'implemented',
        previewHtml: this.generateSolanaPreviewHtml(
          entryFile.path,
          solanaProgram,
          simStepSummary,
          pipelineRes.outputCode || '',
          sim.exportAccounts()
        ),
        outputCode: pipelineRes.outputCode,
        ir: pipelineRes.ir,
        artifacts: pipelineRes.artifacts,
        diagnostics: pipelineRes.diagnostics,
        logs: [
          `[Solana Backend] Generated Anchor Rust & IDL for "${solanaProgram?.programName || entryFile.name}" in ${durationMs}ms`,
          `[Solana Simulator] ${simStepSummary}`,
        ],
        durationMs,
      };
    }

    // ------------------------------------------------------------------------
    // Target 3b: Solidity / EVM (`solc` + `@ethereumjs/evm` via /api/compile)
    // ------------------------------------------------------------------------
    if (effectiveTarget === 'evm-solidity') {
      return this.executeChainTargetViaServer('evm-solidity', entryFile.path, entryFile.content, project, options, pipelineRes, startTime);
    }

    // ------------------------------------------------------------------------
    // Target 3c: Tact / TON (`@tact-lang/compiler` + `@ton/sandbox` via /api/compile)
    // ------------------------------------------------------------------------
    if (effectiveTarget === 'ton-tact') {
      return this.executeChainTargetViaServer('ton-tact', entryFile.path, entryFile.content, project, options, pipelineRes, startTime);
    }

    // ------------------------------------------------------------------------
    // Target 4: JavaScript / Web (Capability-Sandboxed v1.0 JS)
    // ------------------------------------------------------------------------
    const durationMs = Math.round(performance.now() - startTime);
    const assetWarnings = this.auditAssetReferences(entryFile.content, project);
    const assetMap = await this.resolvePreviewAssetMap(entryFile.content, project);
    const brandOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    const previewHtml = this.generateV1WebModuleHtml(
      entryFile.path,
      pipelineRes.outputCode || '',
      pipelineRes.capabilityAudit,
      assetMap,
      brandOrigin
    );

    const combinedDiagnostics = [...pipelineRes.diagnostics, ...assetWarnings];
    const logs = [
      `Program "${entryFile.path}" compiled to JavaScript / Web and mounted in ${durationMs}ms`,
      ...assetWarnings.map((w) => `[WARNING] line ${w.line}: ${w.message}`),
    ];

    return {
      runId,
      timestamp: Date.now(),
      success: true,
      providerId: this.id,
      projectKind: 'manifest',
      previewKind: 'manifest-canvas',
      resolvedEntryPath: entryFile.path,
      targetId: 'web-js',
      targetStatus: 'implemented',
      syntaxProfile: pipelineRes.syntaxProfile,
      previewHtml,
      outputCode: pipelineRes.outputCode,
      diagnostics: combinedDiagnostics,
      logs,
      durationMs,
      ir: pipelineRes.ir,
      irText: pipelineRes.irText,
      capabilityAudit: pipelineRes.capabilityAudit,
      artifacts: pipelineRes.artifacts,
    };
  }

  public async build(
    project: ManifestProject,
    options: ExecutionOptions = {}
  ): Promise<UnifiedExecutionResult> {
    const startTime = performance.now();
    const runId = options.runId || `manifest-build-${Date.now()}`;
    const targetActivePath = options.activeFilePath ?? project.activeFilePath;
    const activeFile = targetActivePath
      ? project.files.find((f) => f.path === targetActivePath)
      : undefined;
    const resolved = this.resolveEntryFile(project, activeFile);

    if (!resolved.file) {
      const errMessage = resolved.error || 'No Manifest entry file found to build.';
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        diagnostics: [{ line: 1, column: 1, message: errMessage, severity: 'error', source: 'compiler' }],
        logs: [`[Build] ${errMessage}`],
        durationMs: Math.round(performance.now() - startTime),
        error: errMessage,
      };
    }

    const entryFile = resolved.file;
    const effectiveTarget = this.determineEffectiveTarget(entryFile.content, project, options);
    const pipelineRes = await runManifestPipeline(entryFile.content, effectiveTarget, {
      profile: options.syntaxProfile || project.syntaxProfile,
      modulePath: entryFile.path,
      files: this.collectWorkspaceTextFiles(project),
    });

    const assetWarnings = this.auditAssetReferences(entryFile.content, project);
    const allDiagnostics = [...pipelineRes.diagnostics, ...assetWarnings];
    const outputArtifacts = [...pipelineRes.artifacts];

    // For JavaScript / Web targets, bundle workspace assets into build/assets/... + build/asset-manifest.json
    const resolvedTarget = pipelineRes.targetId || effectiveTarget;
    if (pipelineRes.success && (resolvedTarget === 'web-js' || resolvedTarget === 'js')) {
      const workspaceAssets = this.collectWorkspaceAssets(project);
      const manifestEntries: Record<string, { outputPath: string; mimeType: string; sizeBytes: number; isBinary: boolean }> = {};

      for (const asset of workspaceAssets) {
        const relSubPath = asset.normalizedPath.startsWith('assets/')
          ? asset.normalizedPath.slice('assets/'.length)
          : asset.normalizedPath;
        const outputPath = `build/assets/${relSubPath}`;
        outputArtifacts.push({
          fileName: outputPath,
          fileType: asset.file.isBinary ? 'binary' : asset.normalizedPath.split('.').pop() || 'asset',
          content: asset.file.content,
          sizeBytes: asset.sizeBytes,
          isBinary: asset.file.isBinary,
          mimeType: asset.mimeType,
        });
        manifestEntries[asset.normalizedPath] = {
          outputPath,
          mimeType: asset.mimeType,
          sizeBytes: asset.sizeBytes,
          isBinary: Boolean(asset.file.isBinary),
        };
      }

      const assetManifestJson = JSON.stringify(
        {
          version: 1,
          entry: entryFile.path,
          target: resolvedTarget,
          assets: manifestEntries,
          warnings: assetWarnings.map((w) => ({ line: w.line, code: w.code, message: w.message })),
        },
        null,
        2
      );
      outputArtifacts.push({
        fileName: 'build/asset-manifest.json',
        fileType: 'json',
        content: assetManifestJson,
        sizeBytes: new TextEncoder().encode(assetManifestJson).byteLength,
      });
    }

    const durationMs = Math.round(performance.now() - startTime);
    const artifactSummary = outputArtifacts
      .map((a) => `${a.fileName} (${a.sizeBytes} B)`)
      .join(', ');

    const logs: string[] = [];
    if (pipelineRes.success) {
      logs.push(
        `[Build OK] Target "${resolvedTarget}" (${pipelineRes.syntaxProfile || 'auto'} profile) completed in ${durationMs}ms`
      );
      if (artifactSummary) {
        logs.push(`[Artifacts] ${artifactSummary}`);
      }
      for (const w of assetWarnings) {
        logs.push(`[WARNING] line ${w.line}: ${w.message}`);
      }
      if (effectiveTarget === 'native') {
        logs.push(
          `[Toolchain Info] Standalone safe Rust source emitted. Run \`manifest build ${entryFile.path} --target native\` on a host with \`rustc\` to produce a native OS binary.`
        );
      }
    } else {
      for (const d of allDiagnostics) {
        logs.push(`[${d.severity.toUpperCase()}] line ${d.line}: ${d.message}`);
      }
    }

    return {
      runId,
      timestamp: Date.now(),
      success: pipelineRes.success,
      providerId: this.id,
      projectKind: 'manifest',
      previewKind: pipelineRes.success ? 'terminal-output' : 'diagnostic-error',
      resolvedEntryPath: entryFile.path,
      targetId: resolvedTarget,
      targetStatus: pipelineRes.targetStatus,
      syntaxProfile: pipelineRes.syntaxProfile,
      outputCode: pipelineRes.outputCode,
      ir: pipelineRes.ir,
      irText: pipelineRes.irText,
      disassembly: pipelineRes.disassembly,
      capabilityAudit: pipelineRes.capabilityAudit,
      artifacts: outputArtifacts,
      diagnostics: allDiagnostics,
      logs,
      durationMs,
      error: pipelineRes.success ? undefined : allDiagnostics[0]?.message || 'Build failed',
    };
  }

  private async executeBytesOnRustMvm(
    runId: string,
    entryPath: string,
    mbcBytes: Uint8Array,
    workspaceFiles: Record<string, string>,
    startTime: number,
    pipelineRes?: any
  ): Promise<UnifiedExecutionResult> {
    let disassembly = pipelineRes?.disassembly || '';
    let grantedCaps: string[] = [];

    try {
      const decoded = decodeMbcContainer(mbcBytes);
      if (!disassembly) {
        disassembly = disassembleMbcBytes(mbcBytes);
      }

      // Separate declared capabilities from host-authorized permissions.
      // Standard safe capabilities permitted by default for sandboxed execution:
      const SAFE_DEFAULT_CAPS = new Set(['console']);
      // Sensitive capabilities requiring explicit host permission policy:
      // ('fs.read', 'fs.write', 'net.http', 'crypto', 'env', 'process', 'solana')
      const hostPermittedCaps = new Set<string>(SAFE_DEFAULT_CAPS);

      // Granted capabilities are the intersection of module-declared requirements (or implicit safe console
      // when requires is empty and console is not denied) and host-authorized permissions,
      // strictly respecting hierarchical denials.
      const consoleDenied = decoded.denies.some((d) => capabilityCovers(d, 'console'));
      const effectiveDeclared =
        decoded.requires.length > 0
          ? decoded.requires
          : consoleDenied
            ? []
            : ['console'];
      grantedCaps = Array.from(new Set(effectiveDeclared)).filter(
        (c) =>
          Array.from(hostPermittedCaps).some((hp) => capabilityCovers(hp, c)) &&
          !decoded.denies.some((d) => capabilityCovers(d, c))
      );
    } catch (err: any) {
      const msg = `Bytecode container decode error: ${err.message || String(err)}`;
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryPath,
        targetId: 'mvm',
        diagnostics: [{ line: 1, column: 1, message: msg, severity: 'error', source: 'bytecode' }],
        logs: [`[Rust MVM] ${msg}`],
        durationMs: Math.round(performance.now() - startTime),
        error: msg,
      };
    }

    const vmRes = await executeMbcInRustVm(mbcBytes, {
      entryFunction: 'main',
      grantedCapabilities: grantedCaps,
      virtualFiles: workspaceFiles,
      maxSteps: 1_000_000,
    });

    const durationMs = Math.round(performance.now() - startTime);

    if (!vmRes.ok) {
      const trapMsg = vmRes.error || 'Rust MVM trap';
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryPath,
        targetId: 'mvm',
        targetStatus: 'implemented',
        syntaxProfile: pipelineRes?.syntaxProfile,
        disassembly,
        ir: pipelineRes?.ir,
        irText: pipelineRes?.irText,
        capabilityAudit: pipelineRes?.capabilityAudit,
        outputCode: disassembly,
        artifacts: pipelineRes?.artifacts,
        diagnostics: [
          ...(pipelineRes?.diagnostics || []),
          {
            line: 1,
            column: 1,
            message: `Rust MVM Runtime Trap: ${trapMsg}`,
            severity: 'error',
            source: 'bytecode',
          },
        ],
        logs: [
          ...vmRes.stdout.map((s) => `[stdout] ${s}`),
          `[Rust MVM Trap] ${trapMsg}`,
        ],
        durationMs,
        error: trapMsg,
      };
    }

    const previewHtml = this.generateMvmPreviewHtml({
      entryPath,
      profile: pipelineRes?.syntaxProfile || 'bytecode',
      mbcSizeBytes: mbcBytes.length,
      returnValue: vmRes.returnValue,
      stdout: vmRes.stdout,
      steps: vmRes.steps,
      grantedCaps,
      durationMs,
    });

    const logs: string[] = [
      `[Rust MVM] Verified & executed "${entryPath}" (${mbcBytes.length} bytes .mbc, ${vmRes.steps} VM steps) in ${durationMs}ms`,
      ...vmRes.stdout.map((line) => `[stdout] ${line}`),
      `[Rust MVM] Return value: ${vmRes.returnValue}`,
    ];

    return {
      runId,
      timestamp: Date.now(),
      success: true,
      providerId: this.id,
      projectKind: 'manifest',
      previewKind: 'terminal-output',
      resolvedEntryPath: entryPath,
      targetId: 'mvm',
      targetStatus: 'implemented',
      syntaxProfile: pipelineRes?.syntaxProfile,
      previewHtml,
      outputCode: disassembly,
      ir: pipelineRes?.ir,
      irText: pipelineRes?.irText,
      disassembly,
      capabilityAudit: pipelineRes?.capabilityAudit,
      returnValue: vmRes.returnValue,
      vmSteps: vmRes.steps,
      artifacts: pipelineRes?.artifacts,
      diagnostics: pipelineRes?.diagnostics || [],
      logs,
      durationMs,
    };
  }

  private async executeCanonicalContractOnMvmSession(
    runId: string,
    entryPath: string,
    pipelineRes: any,
    workspaceFiles: Record<string, string>,
    startTime: number
  ): Promise<UnifiedExecutionResult> {
    const mir = pipelineRes.ir;
    const contract = mir.contracts[0];
    const reqs: string[] = Array.isArray(mir.requires) ? mir.requires : [];
    const denies: string[] = Array.isArray(mir.denies) ? mir.denies : [];
    const hostPermittedCaps = new Set(['console', 'crypto', 'state', 'token', 'event']);
    const consoleDenied = denies.some((d) => capabilityCovers(d, 'console'));
    const effectiveDeclared = reqs.length > 0 ? reqs : consoleDenied ? [] : ['console'];
    const grantedCaps = Array.from(new Set(effectiveDeclared)).filter(
      (c) =>
        Array.from(hostPermittedCaps).some((hp) => capabilityCovers(hp, c)) &&
        !denies.some((d) => capabilityCovers(d, c))
    );

    const session = new ContractExecutionSession(mir, contract.name, {
      grantedCapabilities: grantedCaps,
      virtualFiles: workspaceFiles,
    });

    const stdout: string[] = [];
    let steps = 0;
    let initStatus = session.isInitialized()
      ? 'Ready (no init required)'
      : 'Awaiting parameterized init call';

    const zeroArgInit = contract.methods.find(
      (m: any) => m.role === 'init' && m.params.length === 0
    );
    if (zeroArgInit) {
      const initRes = session.callMethod(zeroArgInit.name, {
        args: [],
        sender: '0x0000000000000000000000000000000000000001',
      });
      steps += initRes.steps;
      stdout.push(...initRes.stdout);
      if (!initRes.ok) {
        const durationMs = Math.round(performance.now() - startTime);
        const errMsg = initRes.error || `Contract init '${zeroArgInit.name}' reverted`;
        return {
          runId,
          timestamp: Date.now(),
          success: false,
          providerId: this.id,
          projectKind: 'manifest',
          previewKind: 'diagnostic-error',
          resolvedEntryPath: entryPath,
          targetId: 'mvm',
          targetStatus: 'implemented',
          syntaxProfile: pipelineRes.syntaxProfile,
          outputCode: pipelineRes.disassembly || pipelineRes.outputCode,
          ir: mir,
          irText: pipelineRes.irText,
          disassembly: pipelineRes.disassembly,
          capabilityAudit: pipelineRes.capabilityAudit,
          artifacts: pipelineRes.artifacts,
          diagnostics: [
            ...(pipelineRes.diagnostics || []),
            {
              line: 1,
              column: 1,
              severity: 'error',
              source: 'runtime',
              code: initRes.errorCode || 'E_CONTRACT_REVERT',
              message: errMsg,
            },
          ],
          logs: [`[Contract Session] ${errMsg}`],
          durationMs,
          error: errMsg,
        };
      }
      initStatus = `Initialized via ${zeroArgInit.name}()`;
    } else if (!session.isInitialized()) {
      const initFn = contract.methods.find((m: any) => m.role === 'init');
      if (initFn) {
        initStatus = `Requires ${initFn.name}(${initFn.params.map((p: any) => p.name).join(', ')}) transaction`;
      }
    }

    const durationMs = Math.round(performance.now() - startTime);
    const snapshot = session.getStateSnapshot();
    const methodRows = contract.methods
      .map((m: any) => `${m.isPayable ? 'payable ' : ''}${m.role} ${m.name}(${m.params.map((p: any) => `${p.isSigner ? 'signer ' : ''}${p.name}`).join(', ')})`)
      .join('\n');

    stdout.unshift(
      `Contract: ${contract.name} (${initStatus})`,
      `State: ${JSON.stringify(snapshot)}`,
      `Vault Balance: ${session.getContractBalance().toString()}`,
      `Methods:\n${methodRows}`
    );

    const previewHtml = this.generateMvmPreviewHtml({
      entryPath,
      profile: `${pipelineRes.syntaxProfile || 'professional'} (Contract Session)`,
      mbcSizeBytes: pipelineRes.mbcBytes?.length ?? 0,
      returnValue: initStatus,
      stdout,
      steps,
      grantedCaps,
      durationMs,
    });

    return {
      runId,
      timestamp: Date.now(),
      success: true,
      providerId: this.id,
      projectKind: 'manifest',
      previewKind: 'terminal-output',
      resolvedEntryPath: entryPath,
      targetId: 'mvm',
      targetStatus: 'implemented',
      syntaxProfile: pipelineRes.syntaxProfile,
      previewHtml,
      outputCode: pipelineRes.disassembly || pipelineRes.outputCode,
      ir: mir,
      irText: pipelineRes.irText,
      disassembly: pipelineRes.disassembly,
      capabilityAudit: pipelineRes.capabilityAudit,
      returnValue: initStatus,
      vmSteps: steps,
      artifacts: pipelineRes.artifacts,
      diagnostics: pipelineRes.diagnostics || [],
      logs: [
        `[Contract Session] Loaded canonical contract "${contract.name}" (${contract.methods.length} method(s)) in ${durationMs}ms`,
        ...stdout.map((l) => `[Contract] ${l}`),
      ],
      durationMs,
    };
  }

  private async executeChainTargetViaServer(
    targetId: 'evm-solidity' | 'ton-tact',
    entryPath: string,
    source: string,
    project: ManifestProject,
    options: ExecutionOptions,
    pipelineRes: any,
    startTime: number
  ): Promise<UnifiedExecutionResult> {
    const label = targetId === 'evm-solidity' ? 'EVM / Solidity (solc + @ethereumjs/evm)' : 'TON / Tact (@tact-lang/compiler + @ton/sandbox)';
    if (typeof fetch !== 'function') {
      const msg = `${label} execution requires Node CLI or Studio server API; Solidity/Tact source generated in build/.`;
      return {
        runId: options.runId || `chain-run-${Date.now()}`,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryPath,
        targetId,
        targetStatus: 'available-with-limitations',
        syntaxProfile: pipelineRes.syntaxProfile,
        outputCode: pipelineRes.outputCode,
        artifacts: pipelineRes.artifacts,
        diagnostics: [
          ...pipelineRes.diagnostics,
          { line: 1, column: 1, severity: 'error', source: 'compiler', code: 'E_SERVER_TOOLCHAIN_UNREACHABLE', message: msg },
        ],
        logs: [`[${targetId}] ${msg}`],
        durationMs: Math.round(performance.now() - startTime),
        error: msg,
      };
    }

    try {
      const profile = options.syntaxProfile || project.syntaxProfile;
      const resp = await fetch('/api/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          target: targetId,
          profile: profile === 'beginner' || profile === 'professional' ? profile : undefined,
          execute: true,
        }),
      });
      const data = await resp.json();
      const durationMs = Math.round(performance.now() - startTime);

      const mergedArtifacts = Array.isArray(data.artifacts)
        ? data.artifacts.map((a: any) => ({
            fileName: a.filename,
            fileType: a.filename.split('.').pop() || 'text',
            content: a.text || (a.isBinary ? `[Binary ${a.byteLength} bytes]` : ''),
            sizeBytes: a.byteLength || (a.text ? new TextEncoder().encode(a.text).byteLength : 0),
            isBinary: Boolean(a.isBinary),
            mimeType: a.mimeType,
          }))
        : pipelineRes.artifacts;

      const exec = data.execution || {};
      const execFailed =
        !data.success ||
        Boolean(exec.reverted) ||
        Boolean(exec.aborted);

      if (execFailed) {
        const errMsg =
          exec.revertReason ||
          exec.abortReason ||
          data.error ||
          data.diagnostics?.[0]?.message ||
          `${label} failed`;
        return {
          runId: options.runId || `chain-run-${Date.now()}`,
          timestamp: Date.now(),
          success: false,
          providerId: this.id,
          projectKind: 'manifest',
          previewKind: 'diagnostic-error',
          resolvedEntryPath: entryPath,
          targetId,
          targetStatus: 'available-with-limitations',
          syntaxProfile: pipelineRes.syntaxProfile,
          outputCode: pipelineRes.outputCode,
          ir: pipelineRes.ir,
          irText: pipelineRes.irText,
          artifacts: mergedArtifacts,
          diagnostics: [
            ...(data.diagnostics || pipelineRes.diagnostics || []),
            ...(exec.revertReason || exec.abortReason
              ? [{ line: 1, column: 1, severity: 'error', source: 'compiler', code: targetId === 'evm-solidity' ? 'E_EVM_REVERT' : 'E_TVM_ABORT', message: errMsg }]
              : []),
          ],
          logs: [
            `[${label}] Status: ${data.compileStatus || 'COMPILE_FAILED'} / ${data.validationStatus || 'VALIDATION_FAILED'} / ${data.executionStatus || 'EXECUTION_FAILED'}`,
            `[Error] ${errMsg}`,
          ],
          durationMs,
          error: errMsg,
        };
      }

      const stdoutLogs: string[] = Array.isArray(exec.logs) ? exec.logs : [];
      const bytecodeMetric =
        targetId === 'evm-solidity'
          ? `${Math.floor((data.bytecodeHex?.length || 0) / 2)} bytes`
          : `${data.codeBocLength || 0} bytes BoC`;
      const previewHtml = this.generateMvmPreviewHtml({
        entryPath,
        profile: `${targetId} (${data.validationStatus || 'VALIDATION_SUCCEEDED'})`,
        mbcSizeBytes: targetId === 'evm-solidity' ? Math.floor((data.bytecodeHex?.length || 0) / 2) : (data.codeBocLength || 0),
        returnValue: String(exec.returnValue ?? 'void'),
        stdout: [
          `Contract: ${exec.contractAddress || 'deployed'}`,
          `Gas Used: ${exec.gasUsed || 'n/a'}`,
          ...stdoutLogs,
        ],
        steps: Number(exec.gasUsed || 0),
        grantedCaps: (pipelineRes.capabilityAudit?.declaredRequires || []) as string[],
        durationMs,
      });

      return {
        runId: options.runId || `chain-run-${Date.now()}`,
        timestamp: Date.now(),
        success: true,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'terminal-output',
        resolvedEntryPath: entryPath,
        targetId,
        targetStatus: 'available-with-limitations',
        syntaxProfile: pipelineRes.syntaxProfile,
        previewHtml,
        outputCode: pipelineRes.outputCode,
        ir: pipelineRes.ir,
        irText: pipelineRes.irText,
        returnValue: String(exec.returnValue ?? 'void'),
        artifacts: mergedArtifacts,
        diagnostics: data.diagnostics || pipelineRes.diagnostics || [],
        logs: [
          `[${label}] Compiled (${bytecodeMetric}) & executed in ${durationMs}ms`,
          `[Address] ${exec.contractAddress || 'n/a'} | Gas: ${exec.gasUsed || 'n/a'}`,
          ...stdoutLogs.map((l) => `[Log] ${l}`),
          `[Return] ${String(exec.returnValue ?? 'void')}`,
        ],
        durationMs,
      };
    } catch (err: any) {
      const msg = `${label} server compilation unreachable (${err?.message || String(err)}). Source codegen succeeded locally in build/.`;
      return {
        runId: options.runId || `chain-run-${Date.now()}`,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'manifest',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: entryPath,
        targetId,
        targetStatus: 'available-with-limitations',
        syntaxProfile: pipelineRes.syntaxProfile,
        outputCode: pipelineRes.outputCode,
        artifacts: pipelineRes.artifacts,
        diagnostics: [
          ...pipelineRes.diagnostics,
          { line: 1, column: 1, severity: 'error', source: 'compiler', code: 'E_SERVER_TOOLCHAIN_UNREACHABLE', message: msg },
        ],
        logs: [`[${targetId}] ${msg}`],
        durationMs: Math.round(performance.now() - startTime),
        error: msg,
      };
    }
  }

  public getCapabilities(): ProviderCapability {
    return {
      editing: true,
      syntaxHighlighting: true,
      localExecution: true,
      localBuild: true,
      offlineReady: true,
      previewSupported: true,
      requiredRuntime: 'Rust Manifest Virtual Machine v1.0 (WASM) + Web Runtime',
      runtimeInstallStatus: 'installed',
    };
  }

  public isOfflineReady(): boolean {
    return true;
  }

  private resolveEntryFile(
    project: ManifestProject,
    activeFile?: ProjectFile
  ): { file?: ProjectFile; error?: string } {
    if (
      activeFile &&
      (activeFile.language === 'manifest' ||
        activeFile.language === 'mbc' ||
        activeFile.path.endsWith('.manifest') ||
        activeFile.path.endsWith('.mbc'))
    ) {
      return { file: activeFile };
    }

    if (project.entryPath) {
      const explicit = project.files.find((f) => f.path === project.entryPath);
      if (explicit) return { file: explicit };
      return {
        error: `Configured project entry file "${project.entryPath}" does not exist in workspace.`,
      };
    }

    const tomlFile = project.files.find((f) => f.path === 'manifest.toml' || f.name === 'manifest.toml');
    if (tomlFile) {
      const match = tomlFile.content.match(/entry\s*=\s*["']([^"']+)["']/);
      if (match && match[1]) {
        const configuredPath = match[1].trim();
        const declared = project.files.find((f) => f.path === configuredPath);
        if (declared) return { file: declared };
        return {
          error: `Entry file "${configuredPath}" declared in manifest.toml was not found in project.`,
        };
      }
    }

    const convention = project.files.find((f) => f.path === 'src/main.manifest');
    if (convention) return { file: convention };

    const manifestFiles = project.files.filter(
      (f) => f.language === 'manifest' || f.path.endsWith('.manifest')
    );
    if (manifestFiles.length >= 1) {
      return { file: manifestFiles[0] };
    }

    return { error: 'No Manifest (.manifest or .mbc) entry file found in project.' };
  }

  private generateMvmPreviewHtml(info: {
    entryPath: string;
    profile: string;
    mbcSizeBytes: number;
    returnValue: string;
    stdout: string[];
    steps: number;
    grantedCaps: string[];
    durationMs: number;
  }): string {
    const stdoutHtml =
      info.stdout.length > 0
        ? info.stdout.map((l) => `<div class="line">${escapeHtml(l)}</div>`).join('')
        : `<div class="muted">(no console output emitted)</div>`;

    const capsText = info.grantedCaps.length > 0 ? info.grantedCaps.join(', ') : 'none (pure deterministic)';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Rust MVM Execution</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #1f1f1f;
      color: #cccccc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 20px;
      font-size: 13px;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      padding-bottom: 12px;
      border-bottom: 1px solid #2d2d2d;
      margin-bottom: 16px;
    }
    .title { color: #ffffff; font-weight: 600; font-size: 14px; }
    .meta { color: #858585; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 16px;
    }
    .stat {
      background: #181818;
      border: 1px solid #2d2d2d;
      border-radius: 6px;
      padding: 10px 12px;
    }
    .stat-label { color: #858585; font-size: 11px; margin-bottom: 4px; }
    .stat-val { color: #9cdcfe; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 600; }
    .stat-val.green { color: #89d185; }
    .section-title {
      color: #858585;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 6px;
      font-weight: 600;
    }
    .stdout-box {
      background: #181818;
      border: 1px solid #2d2d2d;
      border-radius: 6px;
      padding: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 1.6;
      color: #d4d4d4;
      min-height: 80px;
      white-space: pre-wrap;
    }
    .muted { color: #666666; font-style: italic; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">Rust Manifest Virtual Machine (MVM v1.0)</div>
    <div class="meta">${escapeHtml(info.entryPath)} &bull; ${escapeHtml(info.profile)}</div>
  </div>
  <div class="grid">
    <div class="stat">
      <div class="stat-label">Return Value</div>
      <div class="stat-val green">${escapeHtml(info.returnValue)}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Executed MVM Instructions</div>
      <div class="stat-val">${info.steps.toLocaleString()} steps (${info.durationMs}ms)</div>
    </div>
    <div class="stat">
      <div class="stat-label">Verified .mbc Container</div>
      <div class="stat-val">${info.mbcSizeBytes.toLocaleString()} bytes</div>
    </div>
    <div class="stat">
      <div class="stat-label">Granted Host Capabilities</div>
      <div class="stat-val">${escapeHtml(capsText)}</div>
    </div>
  </div>
  <div class="section-title">Standard Output</div>
  <div class="stdout-box">${stdoutHtml}</div>
</body>
</html>`;
  }

  private generateV1WebModuleHtml(
    entryPath: string,
    compiledJs: string,
    capabilityAudit?: any,
    assetMap: Record<string, string> = {},
    brandOrigin = ''
  ): string {
    const caps = (capabilityAudit?.required || []).join(', ') || 'none (network & storage isolated)';
    const serializedAssets = JSON.stringify(assetMap).replace(/<\//g, '<\\/');
    const serializedBrandOrigin = JSON.stringify(brandOrigin);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Manifest Web JS Execution</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #1f1f1f; color: #cccccc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 20px; font-size: 13px; }
    .hdr { padding-bottom: 10px; border-bottom: 1px solid #2d2d2d; margin-bottom: 14px; display: flex; justify-content: space-between; }
    .title { color: #ffffff; font-weight: 600; }
    .sub { color: #858585; font-family: monospace; font-size: 11px; }
    .box { background: #181818; border: 1px solid #2d2d2d; border-radius: 6px; padding: 12px; font-family: monospace; font-size: 12px; line-height: 1.6; white-space: pre-wrap; margin-bottom: 12px; }
    .ret { color: #89d185; font-weight: 600; }
  </style>
</head>
<body>
  <div class="hdr">
    <div class="title">JavaScript / Web Target (Capability-Restricted)</div>
    <div class="sub">${escapeHtml(entryPath)}</div>
  </div>
  <div class="box">Capabilities: ${escapeHtml(caps)}</div>
  <div id="manifest-root" class="box">Running module...</div>
  <script>
    (function() {
      const __assets = ${serializedAssets};
      const __brandBase = ${serializedBrandOrigin};
      window.__MANIFEST_ASSETS__ = __assets;
      window.__manifestResolveAsset = function(rawPath) {
        if (!rawPath || typeof rawPath !== 'string') return rawPath;
        if (rawPath.startsWith('data:') || rawPath.startsWith('blob:') || /^https?:\\/\\//i.test(rawPath)) {
          return rawPath;
        }
        const clean = rawPath.replace(/\\\\/g, '/').replace(/^\\.\\//, '').replace(/^\\/+/, '');
        if (clean.split('/').includes('..')) return '';
        if (Object.prototype.hasOwnProperty.call(__assets, clean)) {
          return __assets[clean];
        }
        if (clean.startsWith('assets/brand/') && __brandBase) {
          return __brandBase + '/' + clean;
        }
        return rawPath;
      };
      if (typeof HTMLImageElement !== 'undefined') {
        const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        if (desc && desc.set) {
          Object.defineProperty(HTMLImageElement.prototype, 'src', {
            configurable: true,
            enumerable: true,
            get: desc.get,
            set: function(val) {
              return desc.set.call(this, window.__manifestResolveAsset(String(val || '')));
            }
          });
        }
      }
    })();
  </script>
  <script type="module">
    ${compiledJs.replace(/<\/(script)/gi, '<\\/$1')}
    const outEl = document.getElementById('manifest-root');
    const lines = [];
    const renderSafeOutput = (retText) => {
      if (!outEl) return;
      outEl.textContent = '';
      if (lines.length) {
        outEl.appendChild(document.createTextNode(lines.join('\\n') + '\\n\\n'));
      }
      const span = document.createElement('span');
      span.className = 'ret';
      span.textContent = 'Return: ' + String(retText);
      outEl.appendChild(span);
    };
    try {
      if (typeof __runManifestModule === 'function') {
        const res = __runManifestModule();
        if (res.stdout && res.stdout.length) {
          lines.push(...res.stdout);
        }
        renderSafeOutput(res.returnValue || 'void');
      } else if (typeof createManifestModule === 'function') {
        const mod = createManifestModule({
          console: (msg) => {
            lines.push(String(msg));
            try { window.parent.postMessage({ type: 'manifest-output', payload: String(msg) }, '*'); } catch (_) {}
          }
        });
        const ret = typeof mod.main === 'function' ? mod.main() : undefined;
        const renderedReturn = typeof ret === 'bigint' ? ret.toString() : JSON.stringify(ret);
        renderSafeOutput(renderedReturn);
      }
    } catch (err) {
      if (outEl) {
        outEl.style.color = '#f85149';
        outEl.textContent = 'Runtime Trap: ' + (err.message || String(err));
      }
      try { window.parent.postMessage({ type: 'manifest-output', payload: 'Runtime Trap: ' + (err.message || String(err)) }, '*'); } catch (_) {}
    }
  </script>
</body>
</html>`;
  }

  private generateSolanaPreviewHtml(
    entryPath: string,
    program: any,
    stepSummary: string,
    rustCode: string,
    accounts: Record<string, any>
  ): string {
    const accRows = Object.entries(accounts)
      .map(
        ([pk, acc]: [string, any]) =>
          `<div class="stat"><div class="stat-label">${escapeHtml(pk.slice(0, 16))}...</div><div class="stat-val">${escapeHtml(JSON.stringify(acc.data))}</div></div>`
      )
      .join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Solana SBF Simulation</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #1f1f1f; color: #cccccc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 20px; font-size: 13px; }
    .hdr { padding-bottom: 10px; border-bottom: 1px solid #2d2d2d; margin-bottom: 14px; }
    .title { color: #ffffff; font-weight: 600; font-size: 14px; }
    .sub { color: #89d185; font-family: monospace; font-size: 11px; margin-top: 4px; }
    .grid { display: grid; grid-template-columns: 1fr; gap: 8px; margin-bottom: 14px; }
    .stat { background: #181818; border: 1px solid #2d2d2d; border-radius: 6px; padding: 10px; font-family: monospace; font-size: 11px; }
    .stat-label { color: #858585; margin-bottom: 4px; }
    .stat-val { color: #9cdcfe; }
    pre { background: #181818; border: 1px solid #2d2d2d; border-radius: 6px; padding: 12px; font-size: 11px; overflow-x: auto; color: #d4d4d4; }
  </style>
</head>
<body>
  <div class="hdr">
    <div class="title">Solana (SBF) Anchor Target &bull; ${escapeHtml(program?.programName || entryPath)}</div>
    <div class="sub">${escapeHtml(stepSummary)}</div>
  </div>
  <div class="grid">${accRows}</div>
  <pre>${escapeHtml(rustCode)}</pre>
</body>
</html>`;
  }


  private generateErrorHtml(filename: string, diagnostics: StudioDiagnostic[]): string {
    const errorItems = diagnostics
      .map(
        (d) => `
      <div style="background:#261619;border:1px solid #5a1d1d;padding:12px;margin-bottom:8px;border-radius:6px;">
        <div style="color:#f87171;font-weight:600;font-size:13px;">Line ${d.line}, Column ${d.column}: ${escapeHtml(d.message)}</div>
        ${d.hint ? `<div style="color:#9ca3af;font-size:11px;margin-top:4px;">Hint: ${escapeHtml(d.hint)}</div>` : ''}
        ${d.example ? `<div style="color:#60a5fa;font-size:11px;margin-top:4px;font-family:monospace;">Example: ${escapeHtml(d.example)}</div>` : ''}
      </div>`
      )
      .join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Build Diagnostics</title>
  <style>
    body {
      background: #181818;
      color: #e5e7eb;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
      padding: 24px;
      margin: 0;
    }
    h2 { color: #f87171; font-size: 15px; margin-top: 0; margin-bottom: 12px; }
  </style>
</head>
<body>
  <h2>Build Issues in ${escapeHtml(filename)}</h2>
  ${errorItems || '<div style="color:#9ca3af;">Compilation halted with unspecified diagnostic.</div>'}
</body>
</html>`;
  }
}
