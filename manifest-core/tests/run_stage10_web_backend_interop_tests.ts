import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  compileManifestV1,
  runManifestOnRustMvm,
  BUILTIN_FRAMEWORK_FILES,
} from '../src/index.ts';
import {
  ManifestHttpServer,
  parseManifestHttpWireResponse,
} from '../src/backend/manifest-server.ts';
import {
  parseManifestDomMarker,
  sanitizeRenderedHtmlFragment,
} from '../src/web/manifest-web.ts';
import {
  AUTHORITATIVE_FOREIGN_INTEGRATIONS,
  EscapeHatchContract,
  executeEscapeHatch,
  validateEscapeHatchContract,
} from '../src/interop/foreign-interop.ts';
import { StaticWebExecutionProvider } from '../../src/studio/execution/static-web-execution-provider.ts';
import { ExecutionOrchestrator } from '../../src/studio/execution/execution-orchestrator.ts';
import { STARTER_WASM_BYTES, encodeWasmDataUrl } from '../../src/studio/execution/wasm-execution-provider.ts';
import { createManifestServerApp } from '../../server.ts';
import type { ManifestProject } from '../../src/studio/types.ts';

interface TestOutcome {
  name: string;
  passed: boolean;
  error?: string;
}

const outcomes: TestOutcome[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    outcomes.push({ name, passed: true });
    console.log(`[PASS] ${name}`);
  } catch (err: any) {
    const message = err?.message || String(err);
    outcomes.push({ name, passed: false, error: message });
    console.error(`[FAIL] ${name}: ${message}`);
  }
}

async function httpJsonRequest(
  baseUrl: string,
  method: string,
  routePath: string,
  bodyObj?: unknown
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: string; json: any }> {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: bodyObj !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
  });
  const rawBody = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(rawBody);
  } catch {
    json = null;
  }
  const headers: http.IncomingHttpHeaders = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return { status: res.status, headers, rawBody, json };
}

export async function runStage10Tests(): Promise<{ passed: number; failed: number; total: number }> {
  // 1. Built-in framework modules & repository Stage 10 examples compile and execute via Rust MVM + web-js
  await test('Canonical manifest/web, manifest/json, manifest/server compile & run in Rust MVM and web-js', async () => {
    const webEx = fs.readFileSync(path.resolve('examples/web/02_routes_and_forms.manifest'), 'utf-8');
    const vmRes = await runManifestOnRustMvm(webEx, {
      entryFile: '02_routes_and_forms.manifest',
      files: BUILTIN_FRAMEWORK_FILES,
      grantedCapabilities: ['console'],
    });
    assert.equal(vmRes.ok, true, `Rust MVM execution failed: ${vmRes.error}`);
    const out = vmRes.stdout.join('\n');
    assert.ok(out.includes('<!--MANIFEST_DOM:'), 'Expected MANIFEST_DOM mount marker from manifest/web');
    assert.ok(out.includes('Account Signup'), 'Expected resolved WebRoute title in output');
    assert.ok(out.includes('username: valid'), 'Expected validated form state badge');

    const jsBuild = await compileManifestV1(webEx, {
      target: 'web-js',
      entryFile: '02_routes_and_forms.manifest',
      files: BUILTIN_FRAMEWORK_FILES,
    });
    assert.equal(jsBuild.success, true, 'Expected web-js build to succeed');
    assert.ok((jsBuild.jsCode || '').length > 0, 'Expected emitted jsCode');
  });

  await test('All Stage 10 web & backend .manifest examples compile cleanly through Rust compiler', async () => {
    const filesToCheck = [
      'examples/web/01_helper.manifest',
      'examples/web/02_routes_and_forms.manifest',
      'examples/web/05_lucide_browser_interop.manifest',
      'examples/backend/01_rest_api.manifest',
      'examples/backend/02_frontend_contract.manifest',
      'examples/backend/03_escape_hatch_sandbox.manifest',
      'examples/backend/04_denied_network.manifest',
    ];
    for (const rel of filesToCheck) {
      const src = fs.readFileSync(path.resolve(rel), 'utf-8');
      const compiled = await compileManifestV1(src, {
        target: 'mvm',
        entryFile: path.basename(rel),
        files: BUILTIN_FRAMEWORK_FILES,
      });
      assert.equal(compiled.success, true, `Failed to compile ${rel}: ${compiled.diagnostics.map((d) => d.message).join('; ')}`);
    }
  });

  // 2. DOM marker parsing & XSS/script sanitization
  await test('parseManifestDomMarker and sanitizeRenderedHtmlFragment strip active scripts, inline handlers & nested tags', () => {
    const raw =
      '<!--MANIFEST_DOM:{"route":"/home","title":"Home"}--><div onclick="alert(1)"><sc<script>ript>evil()</sc</script>ript><a href="javascript:alert(2)">Link</a><p>Safe</p></div>';
    const parsed = parseManifestDomMarker(raw);
    assert.ok(parsed, 'Expected DOM marker parse result');
    assert.equal(parsed?.route, '/home');
    assert.equal(parsed?.title, 'Home');

    const cleaned = sanitizeRenderedHtmlFragment(parsed!.html);
    assert.ok(!/onclick/i.test(cleaned), 'Inline onclick attribute must be stripped');
    assert.ok(!/javascript:/i.test(cleaned), 'javascript: URI must be blocked');
    assert.ok(!/<\s*script/i.test(cleaned), 'script tag must be stripped even when nested');
    assert.ok(cleaned.includes('<p>Safe</p>'), 'Safe HTML markup must be preserved');
  });

  // 3. Live ephemeral HTTP socket server executing compiled Manifest routes + capability rejection
  await test('ManifestHttpServer executes compiled Manifest routes over real TCP socket and enforces capability denial (HTTP 403)', async () => {
    const apiSource = fs.readFileSync(path.resolve('examples/backend/01_rest_api.manifest'), 'utf-8');
    const deniedSource = fs.readFileSync(path.resolve('examples/backend/04_denied_network.manifest'), 'utf-8');

    const server = new ManifestHttpServer({
      port: 0,
      host: '127.0.0.1',
      grantedCapabilities: ['console', 'crypto', 'fs.read', 'net'],
    });
    server.registerCompiledManifestRoute('ANY' as any, '/api/inventory', apiSource, {
      allowedCapabilities: ['console', 'crypto', 'fs.read'],
    });
    // Registered with host policy omitting 'net' so 04_denied_network must be rejected 403
    server.registerCompiledManifestRoute('GET', '/api/restricted', deniedSource, {
      allowedCapabilities: ['console', 'crypto'],
    });

    const addr = await server.start();
    try {
      const baseUrl = `http://${addr.host}:${addr.port}`;
      const okRes = await httpJsonRequest(baseUrl, 'GET', '/api/inventory');
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers['x-manifest-runtime'], 'mvm-v1');
      assert.equal(okRes.json?.service, 'inventory-api');
      assert.equal(okRes.json?.item, 'manifest-widget');
      assert.equal(typeof okRes.json?.checksum, 'string');
      assert.equal(okRes.json.checksum.length, 64);

      const deniedRes = await httpJsonRequest(baseUrl, 'GET', '/api/restricted');
      assert.equal(deniedRes.status, 403);
      assert.ok(String(deniedRes.json?.error || '').includes('CapabilityDenied'));
    } finally {
      await server.stop(2000);
    }
  });

  await test('parseManifestHttpWireResponse decodes status, content_type, and JSON payload accurately', () => {
    const parsed = parseManifestHttpWireResponse('__MANIFEST_HTTP_RESPONSE__[status=201|content_type=application/json]{"created":true}');
    assert.equal(parsed.status, 201);
    assert.equal(parsed.contentType, 'application/json');
    assert.equal(parsed.body, '{"created":true}');
  });

  // 4. Express server endpoints: POST /api/web/transpile-ts & POST /api/backend/run
  await test('Express server /api/web/transpile-ts and /api/backend/run enforce security & return real outputs', async () => {
    const app = createManifestServerApp();
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Valid TS transpilation
      const tsRes = await httpJsonRequest(baseUrl, 'POST', '/api/web/transpile-ts', {
        filename: 'widget.ts',
        source: 'const count: number = 42; export const label: string = `v=${count}`;',
      });
      assert.equal(tsRes.status, 200);
      assert.equal(tsRes.json?.success, true);
      assert.ok(String(tsRes.json?.jsCode || '').includes('count = 42'));

      // Invalid TS fails cleanly with 400
      const badTs = await httpJsonRequest(baseUrl, 'POST', '/api/web/transpile-ts', {
        source: 'const : = ;;;',
      });
      assert.equal(badTs.status, 400);
      assert.equal(badTs.json?.success, false);

      // Valid /api/backend/run execution
      const apiSource = fs.readFileSync(path.resolve('examples/backend/01_rest_api.manifest'), 'utf-8');
      const runOk = await httpJsonRequest(baseUrl, 'POST', '/api/backend/run', {
        source: apiSource,
        method: 'POST',
        path: '/api/items',
        allowedCapabilities: ['console', 'crypto', 'fs.read'],
      });
      assert.equal(runOk.status, 200);
      assert.equal(runOk.json?.ok, true);
      const parsedPayload = JSON.parse(runOk.json.body);
      assert.equal(parsedPayload.service, 'inventory-api');

      // Capability escalation attempt fails closed with 403 (cannot obtain 'net' over HTTP proxy)
      const deniedSource = fs.readFileSync(path.resolve('examples/backend/04_denied_network.manifest'), 'utf-8');
      const runDenied = await httpJsonRequest(baseUrl, 'POST', '/api/backend/run', {
        source: deniedSource,
        method: 'GET',
        path: '/api/net',
        allowedCapabilities: ['console', 'net'],
      });
      assert.equal(runDenied.status, 403);
      assert.equal(runDenied.json?.ok, false);

      // Unsafe path traversal helper file rejected cleanly with 400
      const badPath = await httpJsonRequest(baseUrl, 'POST', '/api/backend/run', {
        source: apiSource,
        files: { '../../etc/passwd': 'nope' },
      });
      assert.equal(badPath.status, 400);
      assert.equal(badPath.json?.ok, false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  // 5. Polyglot Web bundler (HTML + Tailwind offline CSS + TypeScript + Manifest + WASM + Orchestrator)
  await test('StaticWebExecutionProvider bundles HTML, offline Tailwind CSS, TS (via Node esbuild), paired Manifest, and WASM loader', async () => {
    const helperManifest = fs.readFileSync(path.resolve('examples/web/01_helper.manifest'), 'utf-8');
    const polyProject: ManifestProject = {
      id: 'stage10-poly-test',
      name: 'Polyglot Web Test',
      description: 'Test polyglot web bundle',
      kind: 'web',
      files: [
        {
          id: 'html',
          name: 'index.html',
          path: 'index.html',
          language: 'html',
          content: `<!DOCTYPE html>
<html>
<head>
  <link rel="stylesheet" href="styles.css">
</head>
<body class="bg-slate-900 text-slate-100 p-6">
  <div id="manifest-root"></div>
  <script type="application/manifest" src="01_helper.manifest"></script>
  <script src="app.ts"></script>
</body>
</html>`,
        },
        {
          id: 'css',
          name: 'styles.css',
          path: 'styles.css',
          language: 'css',
          content: '@import "tailwindcss";\n.panel { color: #fff; }',
        },
        {
          id: 'manifest',
          name: '01_helper.manifest',
          path: '01_helper.manifest',
          language: 'manifest',
          content: helperManifest,
        },
        {
          id: 'ts',
          name: 'app.ts',
          path: 'app.ts',
          language: 'typescript',
          content: 'const msg: string = "ts-polyglot-ready"; console.log(msg);',
        },
        {
          id: 'wasm',
          name: 'module.wasm',
          path: 'module.wasm',
          language: 'wasm',
          isBinary: true,
          mimeType: 'application/wasm',
          content: encodeWasmDataUrl(STARTER_WASM_BYTES),
        },
      ],
      activeFilePath: 'app.ts',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Orchestrator routes .ts inside an HTML workspace to web provider, while standalone .ts remains honest diagnostic error
    const orch = ExecutionOrchestrator.getInstance();
    const orchRes = await orch.executeProject(polyProject, { activeFilePath: 'app.ts' });
    assert.equal(orchRes.success, true, `Orchestrator failed on web .ts file: ${orchRes.error}`);
    assert.equal(orchRes.projectKind, 'web');
    assert.ok(orchRes.previewHtml?.includes('__MANIFEST_TAIWIND_OFFLINE__') || orchRes.previewHtml?.includes('.bg-slate-900'), 'Expected offline Tailwind utilities injected');
    assert.ok(orchRes.previewHtml?.includes('__manifestLoadWasm'), 'Expected workspace WASM host helper');
    assert.ok(orchRes.previewHtml?.includes('ts-polyglot-ready'), 'Expected transpiled TS code inlined');
    assert.ok(orchRes.previewHtml?.includes('data-manifest-mount-marker') || orchRes.previewHtml?.includes('__runManifestModule'), 'Expected compiled paired Manifest script');
    assert.ok(orchRes.previewHtml?.includes('__manifestBridge'), 'Expected hardened postMessage bridge envelope');

    // Standalone .ts without HTML must still fail honestly
    const standaloneTsProj: ManifestProject = {
      id: 'standalone-ts',
      name: 'Standalone TS',
      description: '',
      kind: 'typescript',
      files: [
        {
          id: 'ts-only',
          name: 'index.ts',
          path: 'index.ts',
          language: 'typescript',
          content: 'const x: number = 1;',
        },
      ],
      activeFilePath: 'index.ts',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const rejected = await orch.executeProject(standaloneTsProj, { activeFilePath: 'index.ts' });
    assert.equal(rejected.success, false, 'Standalone .ts without HTML project must fail honestly');
  });

  // 6. Foreign Library Interop (all 6 tiers) & Escape Hatch isolation
  await test('Foreign interop registry covers all 6 categories with 10 required metadata fields', () => {
    const categories = new Set(AUTHORITATIVE_FOREIGN_INTEGRATIONS.map((d) => d.category));
    for (const reqCat of ['browser-js', 'nodejs-pkg', 'native-ffi', 'wasm-module', 'http-rpc', 'external-runtime'] as const) {
      assert.ok(categories.has(reqCat), `Missing foreign integration tier: ${reqCat}`);
    }
    for (const d of AUTHORITATIVE_FOREIGN_INTEGRATIONS) {
      assert.ok(d.importMechanism && d.typeConversion && d.memoryOwnership && d.errorPropagation);
      assert.ok(Array.isArray(d.requiredCapabilities) && d.resourceLimits.timeoutMs > 0);
      assert.ok(d.sandboxModel && d.integrityVerification);
      assert.equal(typeof d.offlineAvailable, 'boolean');
    }
  });

  await test('EscapeHatch enforces worker/wasm-sandbox isolation, capability checks, and inheritsManifestGuarantees: false', async () => {
    const workerContract: EscapeHatchContract = {
      id: 'js-formatter',
      category: 'browser-js',
      languageRuntime: 'JavaScript ES2022',
      entryPoint: 'format_widget.js',
      requiredToolchain: 'Host JS Sandbox',
      capabilities: ['console'],
      inputSchema: { text: { type: 'string', required: true } },
      outputSchema: { formatted: { type: 'string', required: true } },
      resourceLimits: { timeoutMs: 1000, maxMemoryMb: 16, maxPayloadBytes: 8192 },
      trustLevel: 'sandboxed',
      isolation: 'worker',
      reproducible: true,
      offlineAvailable: true,
    };

    const okWorker = await executeEscapeHatch(workerContract, {
      environment: 'cli',
      hostGrantedCapabilities: ['console'],
      inputs: { text: 'manifest' },
      jsSource: 'function run(inp) { return { formatted: inp.text.toUpperCase() }; }',
    });
    assert.equal(okWorker.ok, true, `Worker escape hatch failed: ${okWorker.error}`);
    assert.equal(okWorker.inheritsManifestGuarantees, false);
    assert.equal(okWorker.outputs?.formatted, 'MANIFEST');

    // Denied capability rejected fail-closed
    const deniedWorker = await executeEscapeHatch(workerContract, {
      environment: 'cli',
      hostGrantedCapabilities: ['console'],
      moduleDenies: ['console'],
      inputs: { text: 'blocked' },
      jsSource: 'function run(inp) { return { formatted: inp.text }; }',
    });
    assert.equal(deniedWorker.ok, false);
    assert.equal(deniedWorker.errorCode, 'E_ESCAPE_CAPABILITY_DENIED');

    // WASM sandbox escape hatch
    const wasmContract: EscapeHatchContract = {
      id: 'wasm-adder',
      category: 'wasm-module',
      languageRuntime: 'WebAssembly MVP',
      entryPoint: 'module.wasm#add',
      requiredToolchain: 'WebAssembly VM',
      capabilities: [],
      inputSchema: { a: { type: 'number', required: true }, b: { type: 'number', required: true } },
      outputSchema: { returnValue: { type: 'number', required: true } },
      resourceLimits: { timeoutMs: 1000, maxMemoryMb: 16, maxPayloadBytes: 4096, maxWasmPages: 16 },
      trustLevel: 'sandboxed',
      isolation: 'wasm-sandbox',
      reproducible: true,
      offlineAvailable: true,
    };
    const okWasm = await executeEscapeHatch(wasmContract, {
      environment: 'cli',
      hostGrantedCapabilities: [],
      inputs: { a: 19, b: 23 },
      wasmBytes: STARTER_WASM_BYTES,
    });
    assert.equal(okWasm.ok, true, `WASM escape hatch failed: ${okWasm.error}`);
    assert.equal(okWasm.inheritsManifestGuarantees, false);
    assert.equal(okWasm.outputs?.returnValue, 42);

    // Subprocess native-ffi escape hatch is cleanly unavailable inside browser sandbox
    const nativeCheck = validateEscapeHatchContract(
      {
        ...workerContract,
        id: 'native-c',
        category: 'native-ffi',
        isolation: 'subprocess',
      },
      ['console'],
      [],
      'browser'
    );
    assert.equal(nativeCheck.valid, false);
    assert.equal(nativeCheck.inheritsManifestGuarantees, false);
    assert.equal(nativeCheck.errors[0]?.code, 'E_ESCAPE_RUNTIME_UNAVAILABLE');
  });

  const passed = outcomes.filter((o) => o.passed).length;
  const failed = outcomes.filter((o) => !o.passed).length;
  console.log(`\nStage 10 Web, Backend & Interop Verification: ${passed}/${outcomes.length} passed, ${failed} failed.`);
  return { passed, failed, total: outcomes.length };
}

runStage10Tests()
  .then((res) => {
    if (res.failed > 0) process.exit(1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
