/**
 * Manifest Studio - Polyglot Static & Manifest Web Execution Provider
 * Executes multi-file HTML, CSS, Tailwind CSS, JavaScript, TypeScript, WebAssembly (.wasm),
 * and paired Manifest (.manifest) web projects inside an isolated sandboxed iframe.
 */

import { ExecutionProvider, ProjectKind, ProviderCapability, ExecutionOptions, UnifiedExecutionResult } from './execution-types.ts';
import { ManifestProject, ProjectFile, StudioDiagnostic } from '../types.ts';
import { compileManifestV1 } from '../../../manifest-core/src/index.ts';
import {
  escapeHtml,
  escapeInlineJsForScriptTag,
  escapeJsStringLiteral,
  sanitizeHtmlCommentText,
} from '../utils/security-sanitize.ts';

const OFFLINE_TAILWIND_CORE_CSS = `
/* Manifest Studio Offline Tailwind Core Utility Preset */
*,::before,::after{box-sizing:border-box;border-width:0;border-style:solid;border-color:#3f3f46}
html{line-height:1.5;-webkit-text-size-adjust:100%;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}
body{margin:0;line-height:inherit}
.hidden{display:none}.block{display:block}.inline-block{display:inline-block}.flex{display:flex}.inline-flex{display:inline-flex}.grid{display:grid}
.flex-col{flex-direction:column}.flex-row{flex-direction:row}.flex-wrap{flex-wrap:wrap}.flex-1{flex:1 1 0%}
.items-center{align-items:center}.items-start{align-items:flex-start}.justify-between{justify-content:space-between}.justify-center{justify-content:center}
.grid-cols-1{grid-template-columns:repeat(1,minmax(0,1fr))}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.gap-1{gap:.25rem}.gap-2{gap:.5rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}.gap-6{gap:1.5rem}
.space-y-2>:not([hidden])~:not([hidden]){margin-top:.5rem}.space-y-3>:not([hidden])~:not([hidden]){margin-top:.75rem}.space-y-4>:not([hidden])~:not([hidden]){margin-top:1rem}
.p-2{padding:.5rem}.p-3{padding:.75rem}.p-4{padding:1rem}.p-6{padding:1.5rem}.p-8{padding:2rem}
.px-2{padding-left:.5rem;padding-right:.5rem}.px-3{padding-left:.75rem;padding-right:.75rem}.px-4{padding-left:1rem;padding-right:1rem}.px-6{padding-left:1.5rem;padding-right:1.5rem}
.py-1{padding-top:.25rem;padding-bottom:.25rem}.py-1\\.5{padding-top:.375rem;padding-bottom:.375rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}.py-3{padding-top:.75rem;padding-bottom:.75rem}
.m-0{margin:0}.mx-auto{margin-left:auto;margin-right:auto}.mb-2{margin-bottom:.5rem}.mb-4{margin-bottom:1rem}.mb-6{margin-bottom:1.5rem}.mt-2{margin-top:.5rem}.mt-4{margin-top:1rem}
.w-full{width:100%}.max-w-md{max-width:28rem}.max-w-xl{max-width:36rem}.max-w-2xl{max-width:42rem}.max-w-4xl{max-width:56rem}.min-h-screen{min-height:100vh}
.rounded{border-radius:.25rem}.rounded-md{border-radius:.375rem}.rounded-lg{border-radius:.5rem}.rounded-xl{border-radius:.75rem}.rounded-full{border-radius:9999px}
.border{border-width:1px}.border-b{border-bottom-width:1px}.border-t{border-top-width:1px}
.border-zinc-700{border-color:#3f3f46}.border-zinc-800{border-color:#27272a}.border-slate-700{border-color:#334155}.border-blue-600{border-color:#2563eb}.border-emerald-700{border-color:#047857}
.bg-zinc-950{background-color:#09090b}.bg-zinc-900{background-color:#18181b}.bg-zinc-800{background-color:#27272a}.bg-slate-900{background-color:#0f172a}.bg-slate-800{background-color:#1e293b}
.bg-blue-600{background-color:#2563eb}.hover\\:bg-blue-500:hover{background-color:#3b82f6}.bg-emerald-600{background-color:#059669}.bg-red-900\\/40{background-color:rgba(127,29,29,.4)}.bg-white{background-color:#ffffff}
.text-white{color:#ffffff}.text-zinc-100{color:#f4f4f5}.text-zinc-300{color:#d4d4d8}.text-zinc-400{color:#a1a1aa}.text-slate-200{color:#e2e8f0}.text-slate-400{color:#94a3b8}
.text-blue-400{color:#60a5fa}.text-emerald-400{color:#34d399}.text-amber-400{color:#fbbf24}.text-red-400{color:#f87171}
.text-xs{font-size:.75rem;line-height:1rem}.text-sm{font-size:.875rem;line-height:1.25rem}.text-base{font-size:1rem;line-height:1.5rem}.text-lg{font-size:1.125rem;line-height:1.75rem}.text-xl{font-size:1.25rem;line-height:1.75rem}.text-2xl{font-size:1.5rem;line-height:2rem}
.font-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.font-medium{font-weight:500}.font-semibold{font-weight:600}.font-bold{font-weight:700}
.shadow{box-shadow:0 1px 3px 0 rgba(0,0,0,.3)}.shadow-lg{box-shadow:0 10px 15px -3px rgba(0,0,0,.4)}
.cursor-pointer{cursor:pointer}.transition{transition-property:all;transition-duration:150ms}
`;

export class StaticWebExecutionProvider implements ExecutionProvider {
  public readonly id = 'static-web-provider';
  public readonly name = 'Polyglot Web Execution Provider (HTML/CSS/Tailwind/JS/TS/WASM/Manifest)';
  public readonly supportedKinds: ProjectKind[] = ['web', 'javascript'];

  public detect(project: ManifestProject, activeFile?: ProjectFile): boolean {
    if (activeFile) {
      if (
        activeFile.language === 'html' ||
        activeFile.path.endsWith('.html') ||
        activeFile.path.endsWith('.htm') ||
        activeFile.language === 'css' ||
        activeFile.path.endsWith('.css') ||
        activeFile.language === 'javascript' ||
        activeFile.path.endsWith('.js') ||
        activeFile.path.endsWith('.mjs') ||
        ((activeFile.language === 'typescript' || activeFile.path.endsWith('.ts')) &&
          project.files.some((f) => f.language === 'html' || f.path.endsWith('.html') || f.path.endsWith('.htm')))
      ) {
        return true;
      }
    }
    if (project.kind === 'web' || project.kind === 'javascript') return true;
    return project.files.some((f) => f.path === 'index.html' || f.name.endsWith('.html'));
  }

  public async validate(project: ManifestProject, activeFile?: ProjectFile): Promise<{ isValid: boolean; diagnostics: StudioDiagnostic[] }> {
    const rootHtml = this.resolveRootHtml(project, activeFile);
    if (!rootHtml) {
      if (this.isStandaloneJavaScript(project, activeFile)) {
        return { isValid: true, diagnostics: [] };
      }
      return {
        isValid: false,
        diagnostics: [
          {
            line: 1,
            column: 1,
            message: 'No HTML document found in project (expected index.html or an active .html file).',
            severity: 'error',
            source: 'web-provider',
          },
        ],
      };
    }

    const diagnostics: StudioDiagnostic[] = [];
    await this.bundleWebProjectAsync(rootHtml, project, diagnostics);
    return {
      isValid: !diagnostics.some((d) => d.severity === 'error'),
      diagnostics,
    };
  }

  public async execute(project: ManifestProject, options: ExecutionOptions = {}): Promise<UnifiedExecutionResult> {
    const startTime = performance.now();
    const runId = options.runId || `web-run-${Date.now()}`;
    const activeFile = options.activeFilePath ? project.files.find((f) => f.path === options.activeFilePath) : undefined;
    const rootHtml = this.resolveRootHtml(project, activeFile);

    // Standalone JavaScript file execution when project has no HTML entry document
    if (!rootHtml && activeFile && this.isStandaloneJavaScript(project, activeFile)) {
      const previewHtml = this.generateStandaloneJsHarness(activeFile);
      const durationMs = Math.round(performance.now() - startTime);
      return {
        runId,
        timestamp: Date.now(),
        success: true,
        providerId: this.id,
        projectKind: 'javascript',
        previewKind: 'web-document',
        resolvedEntryPath: activeFile.path,
        previewHtml,
        outputCode: activeFile.content,
        diagnostics: [],
        logs: [`[JS Runtime] Executed standalone script "${activeFile.path}" in ${durationMs}ms`],
        durationMs,
      };
    }

    if (!rootHtml) {
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'web',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: activeFile?.path,
        diagnostics: [
          {
            line: 1,
            column: 1,
            message: 'Static web execution failed: no index.html or active HTML document located.',
            severity: 'error',
            source: 'web-provider',
          },
        ],
        logs: ['[Static Web Provider] Error: Missing root HTML file.'],
        durationMs: Math.round(performance.now() - startTime),
        error: 'Missing root HTML file (expected index.html or an active .html file).',
      };
    }

    try {
      const diagnostics: StudioDiagnostic[] = [];
      const extraLogs: string[] = [];
      const bundledHtml = await this.bundleWebProjectAsync(rootHtml, project, diagnostics, extraLogs);
      const hasFatalError = diagnostics.some((d) => d.severity === 'error');
      const durationMs = Math.round(performance.now() - startTime);

      const logs = [
        `[Web Provider] Bundled "${rootHtml.path}" with local assets in ${durationMs}ms`,
        ...extraLogs,
        ...diagnostics.map((d) => `[Web Asset ${d.severity.toUpperCase()}] line ${d.line}: ${d.message}`),
      ];

      if (hasFatalError) {
        const firstErr = diagnostics.find((d) => d.severity === 'error');
        return {
          runId,
          timestamp: Date.now(),
          success: false,
          providerId: this.id,
          projectKind: 'web',
          previewKind: 'diagnostic-error',
          resolvedEntryPath: rootHtml.path,
          diagnostics,
          logs,
          durationMs,
          error: firstErr?.message || 'Polyglot web build failed.',
        };
      }

      return {
        runId,
        timestamp: Date.now(),
        success: true,
        providerId: this.id,
        projectKind: 'web',
        previewKind: 'web-document',
        resolvedEntryPath: rootHtml.path,
        previewHtml: bundledHtml,
        outputCode: bundledHtml,
        diagnostics,
        logs,
        durationMs,
      };
    } catch (err: any) {
      return {
        runId,
        timestamp: Date.now(),
        success: false,
        providerId: this.id,
        projectKind: 'web',
        previewKind: 'diagnostic-error',
        resolvedEntryPath: rootHtml.path,
        diagnostics: [
          {
            line: 1,
            column: 1,
            message: `Asset bundling error: ${err.message || String(err)}`,
            severity: 'error',
            source: 'web-provider',
          },
        ],
        logs: [`[Static Web Provider] Bundling exception: ${err.message || String(err)}`],
        durationMs: Math.round(performance.now() - startTime),
        error: err.message || String(err),
      };
    }
  }

  public async build(project: ManifestProject, options: ExecutionOptions = {}): Promise<UnifiedExecutionResult> {
    return this.execute(project, options);
  }

  public getCapabilities(): ProviderCapability {
    return {
      editing: true,
      syntaxHighlighting: true,
      localExecution: true,
      localBuild: true,
      offlineReady: true,
      previewSupported: true,
      requiredRuntime: 'Browser Sandbox (HTML5 / CSS3 / Tailwind Core / ES2024 / WASM / Web-JS)',
      runtimeInstallStatus: 'browser-native',
    };
  }

  public isOfflineReady(): boolean {
    return true;
  }

  private isStandaloneJavaScript(project: ManifestProject, activeFile?: ProjectFile): boolean {
    if (!activeFile) return false;
    const isJs =
      activeFile.language === 'javascript' ||
      activeFile.path.endsWith('.js') ||
      activeFile.path.endsWith('.mjs');
    if (!isJs) return false;
    const hasHtml = project.files.some((f) => f.language === 'html' || f.path.endsWith('.html') || f.path.endsWith('.htm'));
    return !hasHtml;
  }

  private resolveRootHtml(project: ManifestProject, activeFile?: ProjectFile): ProjectFile | undefined {
    if (activeFile && (activeFile.language === 'html' || activeFile.path.endsWith('.html') || activeFile.path.endsWith('.htm'))) {
      return activeFile;
    }

    if (project.entryPath) {
      const explicitEntry = project.files.find((f) => f.path === project.entryPath);
      if (explicitEntry && (explicitEntry.language === 'html' || explicitEntry.path.endsWith('.html') || explicitEntry.path.endsWith('.htm'))) {
        return explicitEntry;
      }
    }

    const indexHtml = project.files.find((f) => f.path === 'index.html' || f.name === 'index.html');
    if (indexHtml) return indexHtml;

    const nestedIndex = project.files.find((f) => f.path.endsWith('/index.html'));
    if (nestedIndex) return nestedIndex;

    return project.files.find((f) => f.language === 'html' || f.path.endsWith('.html') || f.path.endsWith('.htm'));
  }

  private isExternalUrl(ref: string): boolean {
    return (
      ref.startsWith('http://') ||
      ref.startsWith('https://') ||
      ref.startsWith('//') ||
      ref.startsWith('data:') ||
      ref.startsWith('blob:') ||
      ref.startsWith('#') ||
      ref.startsWith('mailto:') ||
      ref.startsWith('javascript:')
    );
  }

  private computeLineNumber(source: string, offset: number): number {
    if (offset <= 0) return 1;
    let line = 1;
    for (let i = 0; i < offset && i < source.length; i++) {
      if (source.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  private resolveAssetDataUrl(assetFile: ProjectFile): string | null {
    if (assetFile.isBinary && assetFile.content.startsWith('data:')) {
      return assetFile.content;
    }
    if (assetFile.path.toLowerCase().endsWith('.svg')) {
      const b64 =
        typeof Buffer !== 'undefined'
          ? Buffer.from(assetFile.content, 'utf-8').toString('base64')
          : btoa(unescape(encodeURIComponent(assetFile.content)));
      return `data:image/svg+xml;base64,${b64}`;
    }
    return null;
  }

  private resolveCssUrls(
    cssText: string,
    cssBaseDir: string,
    project: ManifestProject,
    diagnostics?: StudioDiagnostic[]
  ): string {
    return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, _quote, rawUrl, offset) => {
      const cleanUrl = (rawUrl || '').trim();
      if (!cleanUrl || this.isExternalUrl(cleanUrl)) {
        return match;
      }
      const cleanNoQuery = cleanUrl.split('?')[0].split('#')[0];
      const resolvedPath = this.resolveRelativePath(cssBaseDir, cleanNoQuery);
      const assetFile = project.files.find(
        (f) => f.path === resolvedPath || f.path === cleanNoQuery || f.name === cleanNoQuery
      );
      if (assetFile) {
        const dataUrl = this.resolveAssetDataUrl(assetFile);
        if (dataUrl) {
          return `url("${dataUrl.replace(/["\\\r\n]/g, '')}")`;
        }
      } else if (diagnostics) {
        diagnostics.push({
          line: this.computeLineNumber(cssText, offset),
          column: 1,
          message: `Missing local CSS asset "${cleanUrl}" (resolved as "${resolvedPath}").`,
          severity: 'warning',
          source: 'web-provider',
        });
      }
      return match;
    });
  }

  private collectWorkspaceManifestFiles(project: ManifestProject): Record<string, string> {
    const out: Record<string, string> = {};
    for (const f of project.files) {
      if (!f.isBinary && f.path.endsWith('.manifest')) {
        out[f.path] = f.content;
      }
    }
    return out;
  }

  private collectWasmBase64Map(project: ManifestProject): Record<string, string> {
    const map: Record<string, string> = {};
    for (const f of project.files) {
      if (!f.path.toLowerCase().endsWith('.wasm')) continue;
      if (f.content.startsWith('data:')) {
        const commaIdx = f.content.indexOf(',');
        if (commaIdx !== -1) map[f.path] = f.content.slice(commaIdx + 1);
      } else {
        map[f.path] = f.content;
      }
    }
    return map;
  }

  private async transpileTypeScript(
    tsSource: string,
    filePath: string
  ): Promise<{ ok: boolean; js?: string; error?: string }> {
    // 1. Browser or dev server context -> POST /api/web/transpile-ts
    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      try {
        const resp = await fetch('/api/web/transpile-ts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: tsSource, filename: filePath }),
        });
        const data = await resp.json();
        if (resp.ok && data.ok && typeof data.code === 'string') {
          return { ok: true, js: data.code };
        }
        return { ok: false, error: data?.error || `TypeScript transpile failed (HTTP ${resp.status})` };
      } catch (err: any) {
        return {
          ok: false,
          error: `TypeScript transpilation endpoint /api/web/transpile-ts unavailable offline: ${err?.message || String(err)}`,
        };
      }
    }

    // 2. Node.js context (CLI / test suite) -> local esbuild transform
    try {
      const esbuild = await import('esbuild');
      const result = await esbuild.transform(tsSource, {
        loader: 'ts',
        format: 'esm',
        target: 'es2022',
        sourcefile: filePath,
      });
      return { ok: true, js: result.code };
    } catch (err: any) {
      return { ok: false, error: `TypeScript transform failed: ${err?.message || String(err)}` };
    }
  }

  private buildTailwindTransform(cssContent: string, htmlContent: string): {
    usesTailwind: boolean;
    cleanedCss: string;
  } {
    const hasDirective = /@import\s+["']tailwindcss["'];?|@tailwind\s+(?:base|components|utilities);?/i.test(cssContent);
    const hasHtmlAttr = /data-tailwind\s*=\s*["']true["']|class\s*=\s*["'][^"']*(?:flex|grid|bg-zinc|bg-slate|text-zinc|rounded-lg|min-h-screen)[^"']*["']/i.test(htmlContent);
    const cleanedCss = cssContent
      .replace(/@import\s+["']tailwindcss["'];?/gi, '/* @import "tailwindcss" resolved via Studio offline utility preset */')
      .replace(/@tailwind\s+(?:base|components|utilities);?/gi, '/* @tailwind directive resolved via Studio offline utility preset */');
    return {
      usesTailwind: hasDirective || hasHtmlAttr,
      cleanedCss,
    };
  }

  /**
   * Async polyglot bundler: compiles paired `<script type="application/manifest" src="...">`,
   * transpiles `<script src="*.ts">`, bundles CSS + Tailwind offline preset + JS + WASM + assets.
   */
  public async bundleWebProjectAsync(
    rootHtml: ProjectFile,
    project: ManifestProject,
    diagnostics: StudioDiagnostic[] = [],
    logs: string[] = []
  ): Promise<string> {
    let workingHtml = rootHtml.content;
    const basePath = rootHtml.path.includes('/')
      ? rootHtml.path.substring(0, rootHtml.path.lastIndexOf('/') + 1)
      : '';

    // 1. Resolve & compile <script type="application/manifest" src="..."> tags
    const manifestFiles = this.collectWorkspaceManifestFiles(project);
    const manifestMatches = Array.from(
      workingHtml.matchAll(/<script\s+([^>]*type=["']application\/manifest["'][^>]*src=["']([^"']+)["'][^>]*)><\/script>|<script\s+([^>]*src=["']([^"']+)["'][^>]*type=["']application\/manifest["'][^>]*)><\/script>/gi)
    );

    for (const m of manifestMatches) {
      const fullTag = m[0];
      const src = (m[2] || m[4] || '').trim();
      const cleanSrc = src.split('?')[0].split('#')[0];
      const resolvedPath = this.resolveRelativePath(basePath, cleanSrc);
      const mf = project.files.find(
        (f) => f.path === resolvedPath || f.path === cleanSrc || f.name === cleanSrc
      );
      if (!mf) {
        diagnostics.push({
          line: this.computeLineNumber(rootHtml.content, m.index || 0),
          column: 1,
          message: `Missing Manifest script "${src}" referenced in ${rootHtml.path}.`,
          severity: 'error',
          source: 'web-provider',
        });
        continue;
      }

      const compiled = await compileManifestV1(mf.content, {
        target: 'web-js',
        entryFile: mf.path,
        files: manifestFiles,
      });

      if (!compiled.success || !compiled.jsCode) {
        for (const d of compiled.diagnostics) {
          diagnostics.push({
            line: d.line || 1,
            column: d.column || 1,
            message: `[${mf.path}] ${d.message}`,
            severity: d.severity,
            source: 'compiler',
            hint: d.hint,
          });
        }
        continue;
      }

      logs.push(`[Manifest Polyglot] Compiled paired "${mf.path}" -> web-js (${compiled.jsCode.length} chars)`);
      const inlineJs = compiled.jsCode
        .replace(/^export function __runManifestModule/m, 'function __runManifestModule')
        .replace(/<\/script>/gi, '<\\/script>');
      const bridgeSnippet = `<!-- Compiled ${sanitizeHtmlCommentText(mf.path)} via Rust Compiler -> web-js -->
<script>
(function(){
  ${inlineJs}
  const __res = __runManifestModule();
  window.ManifestApp = Object.assign(window.ManifestApp || {}, {
    lastRun: __res,
    moduleName: ${escapeJsStringLiteral(compiled.mir?.moduleName || mf.name)},
    capabilities: ${JSON.stringify(compiled.mir?.requires || [])}
  });
  for (const line of __res.stdout || []) {
    if (typeof line === 'string' && line.includes('<!--MANIFEST_DOM:')) {
      const idx = line.indexOf('<!--MANIFEST_DOM:');
      const end = line.indexOf('-->', idx + 17);
      const mountEl = document.getElementById('manifest-root') || document.getElementById('app');
      if (end !== -1 && mountEl) {
        const rawBody = line.slice(end + 3)
          .replace(/<\\s*(script|iframe|object|embed)\\b[^>]*>[\\s\\S]*?<\\/\\s*\\1\\s*>/gi, '')
          .replace(/\\s+on[a-z]+\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)/gi, '');
        const doc = new DOMParser().parseFromString(rawBody, 'text/html');
        const frag = document.createDocumentFragment();
        while (doc.body.firstChild) frag.appendChild(doc.body.firstChild);
        mountEl.replaceChildren(frag);
      }
    }
  }
})();
</script>`;
      workingHtml = workingHtml.replace(fullTag, bridgeSnippet);
    }

    // 2. Resolve & transpile <script src="*.ts"> tags
    const tsMatches = Array.from(
      workingHtml.matchAll(/<script\s+([^>]*src=["']([^"']+\.ts)["'][^>]*)><\/script>/gi)
    );
    for (const m of tsMatches) {
      const fullTag = m[0];
      const src = (m[2] || '').trim();
      if (!src || this.isExternalUrl(src)) continue;
      const cleanSrc = src.split('?')[0].split('#')[0];
      const resolvedPath = this.resolveRelativePath(basePath, cleanSrc);
      const tsFile = project.files.find(
        (f) => f.path === resolvedPath || f.path === cleanSrc || f.name === cleanSrc
      );
      if (!tsFile) {
        diagnostics.push({
          line: this.computeLineNumber(rootHtml.content, m.index || 0),
          column: 1,
          message: `Missing TypeScript file "${src}" referenced in ${rootHtml.path}.`,
          severity: 'error',
          source: 'web-provider',
        });
        continue;
      }

      const transpiled = await this.transpileTypeScript(tsFile.content, tsFile.path);
      if (!transpiled.ok || !transpiled.js) {
        diagnostics.push({
          line: 1,
          column: 1,
          message: transpiled.error || `Failed to transpile ${tsFile.path}`,
          severity: 'error',
          source: 'web-provider',
        });
        continue;
      }
      logs.push(`[TypeScript] Transpiled "${tsFile.path}" -> ES module JS`);
      workingHtml = workingHtml.replace(
        fullTag,
        `<!-- Transpiled ${sanitizeHtmlCommentText(tsFile.path)} -->\n<script type="module">\n${escapeInlineJsForScriptTag(transpiled.js)}\n</script>`
      );
    }

    // Run standard synchronous bundler on transformed HTML
    const syntheticRoot: ProjectFile = { ...rootHtml, content: workingHtml };
    const bundled = this.bundleWebProject(syntheticRoot, project, diagnostics, logs);
    return bundled;
  }

  /**
   * Resolves and inlines local relative styles, Tailwind core utilities, scripts, WASM helpers, and media.
   */
  public bundleWebProject(
    rootHtml: ProjectFile,
    project: ManifestProject,
    diagnostics: StudioDiagnostic[] = [],
    logs: string[] = []
  ): string {
    const originalHtml = rootHtml.content;
    let content = originalHtml;
    const basePath = rootHtml.path.includes('/')
      ? rootHtml.path.substring(0, rootHtml.path.lastIndexOf('/') + 1)
      : '';
    let usesTailwind = /data-tailwind\s*=\s*["']true["']|tailwindcss/i.test(originalHtml);

    // 1. Inline local <link rel="stylesheet" href="...">
    content = content.replace(
      /<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>|<link\s+[^>]*href=["']([^"']+)["'][^>]*rel=["']stylesheet["'][^>]*\/?>/gi,
      (match, href1, href2, offset) => {
        const href = (href1 || href2 || '').trim();
        if (!href || this.isExternalUrl(href)) {
          return match;
        }

        const cleanHref = href.split('?')[0].split('#')[0];
        const resolvedPath = this.resolveRelativePath(basePath, cleanHref);
        const cssFile = project.files.find(
          (f) => f.path === resolvedPath || f.path === cleanHref || f.name === cleanHref || f.path.endsWith('/' + cleanHref)
        );

        if (cssFile) {
          const cssDir = cssFile.path.includes('/')
            ? cssFile.path.substring(0, cssFile.path.lastIndexOf('/') + 1)
            : '';
          const tw = this.buildTailwindTransform(cssFile.content, originalHtml);
          if (tw.usesTailwind) usesTailwind = true;
          const resolvedCss = this.resolveCssUrls(tw.cleanedCss, cssDir, project, diagnostics).replace(/<\/(style)/gi, '\\003c/$1');
          return `<!-- Inlined ${sanitizeHtmlCommentText(cssFile.path)} -->\n<style>\n${resolvedCss}\n</style>`;
        }

        const origOffset = originalHtml.indexOf(match);
        diagnostics.push({
          line: this.computeLineNumber(originalHtml, origOffset >= 0 ? origOffset : (typeof offset === 'number' ? offset : 0)),
          column: 1,
          message: `Missing local stylesheet "${href}" referenced in ${rootHtml.path}.`,
          severity: 'warning',
          source: 'web-provider',
        });
        return `<!-- Missing local stylesheet: ${sanitizeHtmlCommentText(href)} -->${match}`;
      }
    );

    // 1b. Resolve CSS url(...) & Tailwind directives inside inline <style>...</style> blocks
    content = content.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, openTag, cssBody, closeTag) => {
      const tw = this.buildTailwindTransform(cssBody, originalHtml);
      if (tw.usesTailwind) usesTailwind = true;
      return `${openTag}${this.resolveCssUrls(tw.cleanedCss, basePath, project)}${closeTag}`;
    });

    // 2. Inline local <script src="...">
    content = content.replace(
      /<script\s+([^>]*src=["']([^"']+)["'][^>]*)><\/script>/gi,
      (match, attrs, src, offset) => {
        const scriptSrc = (src || '').trim();
        if (!scriptSrc || this.isExternalUrl(scriptSrc)) {
          return match;
        }

        const cleanSrc = scriptSrc.split('?')[0].split('#')[0];
        const resolvedPath = this.resolveRelativePath(basePath, cleanSrc);
        const jsFile = project.files.find(
          (f) => f.path === resolvedPath || f.path === cleanSrc || f.name === cleanSrc || f.path.endsWith('/' + cleanSrc)
        );

        if (jsFile) {
          const isModule = /type=["']module["']/i.test(attrs);
          const safeJs = escapeInlineJsForScriptTag(jsFile.content);
          return `<!-- Inlined ${sanitizeHtmlCommentText(jsFile.path)} -->\n<script ${isModule ? 'type="module"' : ''}>\n${safeJs}\n</script>`;
        }

        const origOffset = originalHtml.indexOf(match);
        diagnostics.push({
          line: this.computeLineNumber(originalHtml, origOffset >= 0 ? origOffset : (typeof offset === 'number' ? offset : 0)),
          column: 1,
          message: `Missing local script "${scriptSrc}" referenced in ${rootHtml.path}.`,
          severity: 'warning',
          source: 'web-provider',
        });
        return `<!-- Missing local script: ${sanitizeHtmlCommentText(scriptSrc)} -->${match}`;
      }
    );

    // 3. Resolve local image src="..." to data URLs where available
    content = content.replace(
      /(<img\s+[^>]*src=["'])([^"']+)(["'][^>]*>)/gi,
      (match, pre, src, post, offset) => {
        const cleanSrc = (src || '').trim();
        if (!cleanSrc || this.isExternalUrl(cleanSrc)) {
          return match;
        }

        const cleanNoQuery = cleanSrc.split('?')[0].split('#')[0];
        const resolvedPath = this.resolveRelativePath(basePath, cleanNoQuery);
        const assetFile = project.files.find(
          (f) => f.path === resolvedPath || f.path === cleanNoQuery || f.name === cleanNoQuery
        );

        if (assetFile) {
          const dataUrl = this.resolveAssetDataUrl(assetFile);
          if (dataUrl) {
            return `${pre}${escapeHtml(dataUrl)}${post}`;
          }
          return match;
        }

        const origOffset = originalHtml.indexOf(match);
        diagnostics.push({
          line: this.computeLineNumber(originalHtml, origOffset >= 0 ? origOffset : (typeof offset === 'number' ? offset : 0)),
          column: 1,
          message: `Missing local image asset "${cleanSrc}" referenced in ${rootHtml.path}.`,
          severity: 'warning',
          source: 'web-provider',
        });
        return match;
      }
    );

    diagnostics.sort((a, b) => a.line - b.line);

    // 4. Inject Tailwind offline preset (when detected), WASM asset loader, and Preview Bridge
    const wasmMap = this.collectWasmBase64Map(project);
    const hasWasm = Object.keys(wasmMap).length > 0;
    const wasmLoaderScript = hasWasm ? this.getWasmHelperScript(wasmMap) : '';
    const tailwindStyle = usesTailwind
      ? `<style data-manifest-tailwind="offline-preset">\n${OFFLINE_TAILWIND_CORE_CSS}\n</style>`
      : '';
    if (usesTailwind) {
      logs.push('[Tailwind CSS] Applied offline core utility CSS preset (full JIT CSS requires Vite/Tailwind CLI).');
    }
    if (hasWasm) {
      logs.push(`[WASM Interop] Registered ${Object.keys(wasmMap).length} workspace .wasm binary asset(s) via window.__manifestLoadWasm().`);
    }

    const headInject = `${tailwindStyle}\n${this.getConsoleBridgeScript()}\n${wasmLoaderScript}`;

    if (/<head[^>]*>/i.test(content)) {
      content = content.replace(/(<head[^>]*>)/i, `$1\n${headInject}`);
    } else if (/<html[^>]*>/i.test(content)) {
      content = content.replace(/(<html[^>]*>)/i, `$1\n<head>${headInject}</head>`);
    } else {
      content = `<head>${headInject}</head>\n${content}`;
    }

    return content;
  }

  private getWasmHelperScript(wasmMap: Record<string, string>): string {
    const serialized = JSON.stringify(wasmMap).replace(/<\//g, '<\\/');
    return `
  <script>
    (function() {
      const __wasmB64 = ${serialized};
      window.__manifestLoadWasm = async function(path, imports) {
        const clean = String(path || '').replace(/^\\.\\//, '').replace(/^\\/+/, '');
        const b64 = __wasmB64[clean] || __wasmB64[path];
        if (!b64) {
          throw new Error('WasmAssetNotFound: ' + clean);
        }
        const binStr = atob(b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        const res = await WebAssembly.instantiate(bytes.buffer, imports || {});
        return res.instance;
      };
    })();
  </script>`;
  }

  private getConsoleBridgeScript(mirrorToDomId?: string): string {
    return `
  <script>
    (function() {
      const origLog = console.log;
      const origWarn = console.warn;
      const origError = console.error;
      const origInfo = console.info;

      function post(level, args) {
        try {
          const message = Array.from(args).map(a => {
            if (typeof a === 'object' && a !== null) {
              try { return JSON.stringify(a); } catch(_) { return String(a); }
            }
            return String(a);
          }).join(' ').slice(0, 8192);
          window.parent.postMessage({ __manifestBridge: true, type: 'preview-console', level: level, payload: message }, '*');
          ${
            mirrorToDomId
              ? `const el = document.getElementById(${escapeJsStringLiteral(mirrorToDomId)});
          if (el) {
            const row = document.createElement('div');
            row.style.color = level === 'error' ? '#f85149' : level === 'warn' ? '#cca700' : '#89d185';
            row.textContent = '> ' + message;
            el.appendChild(row);
          }`
              : ''
          }
        } catch(_) {}
      }

      console.log = function() { origLog.apply(console, arguments); post('log', arguments); };
      console.warn = function() { origWarn.apply(console, arguments); post('warn', arguments); };
      console.error = function() { origError.apply(console, arguments); post('error', arguments); };
      console.info = function() { origInfo.apply(console, arguments); post('info', arguments); };

      window.onerror = function(msg, url, line, col) {
        post('error', ['[Uncaught Error]', msg, 'at line ' + line + ':' + col]);
        return false;
      };

      window.onunhandledrejection = function(e) {
        post('error', ['[Unhandled Promise Rejection]', e.reason ? (e.reason.message || String(e.reason)) : 'Promise rejected']);
      };
    })();
  </script>`;
  }

  private generateStandaloneJsHarness(jsFile: ProjectFile): string {
    const safeJs = escapeInlineJsForScriptTag(jsFile.content);
    const bridge = this.getConsoleBridgeScript('js-console-out');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(jsFile.name)} — JavaScript Console</title>
  <style>
    body {
      background: #1f1f1f;
      color: #cccccc;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      padding: 20px;
      margin: 0;
      font-size: 12px;
      line-height: 1.6;
    }
    .header {
      color: #858585;
      font-size: 11px;
      padding-bottom: 10px;
      margin-bottom: 12px;
      border-bottom: 1px solid #2d2d2d;
    }
  </style>
  ${bridge}
</head>
<body>
  <div class="header">JavaScript Execution (${escapeHtml(jsFile.path)})</div>
  <div id="app"></div>
  <div id="js-console-out"></div>
  <script type="module">
${safeJs}
  </script>
</body>
</html>`;
  }

  private resolveRelativePath(baseDir: string, relative: string): string {
    if (relative.startsWith('/')) {
      return relative.substring(1);
    }
    const parts = (baseDir + relative).split('/');
    const resolved: string[] = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') {
        resolved.pop();
      } else {
        resolved.push(part);
      }
    }
    return resolved.join('/');
  }
}

