/**
 * Full-stack Express + Vite Server for Manifest Studio
 * Serves Manifest Studio on port 3000 with API endpoints and Vite dev/prod middleware.
 */

import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildEvmSolidityTarget,
  buildTonTactTarget,
  checkManifestSource,
  compileManifestV1,
  isSolanaProgramSource,
  parseSolanaProgramSource,
} from './manifest-core/src/index.ts';
import { executeManifestBackendRequest, HttpMethod } from './manifest-core/src/backend/manifest-server.ts';
import { transform as esbuildTransform } from 'esbuild';
import { LiteSVMRunner } from './manifest-core/src/solana/litesvm-runner.ts';
import { AnchorGenerator } from './manifest-core/src/solana/anchor-generator.ts';
import { compileSolanaProgramSource } from './manifest-core/src/solana/solana-compiler.ts';
import { validateSolanaRpcRequest } from './manifest-core/src/solana/rpc-policy.ts';
import { compileAndRunEvmNode } from './manifest-core/src/targets/evm-toolchain.ts';
import { compileAndRunTonNode } from './manifest-core/src/targets/ton-toolchain.ts';
import { compileMoveNode } from './manifest-core/src/targets/move-toolchain.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3000', 10);
const isProd = process.env.NODE_ENV === 'production';

// Compile Endpoint with strict target allowlist, payload size limits, and non-blocking timeout
const ALLOWED_COMPILE_TARGETS = new Set([
  'mvm',
  'web-js',
  'wasm',
  'ir',
  'check',
  'solana-sbf',
  'evm-solidity',
  'move',
  'ton-tact',
]);

export interface ManifestServerOptions {
  fetchImpl?: typeof fetch;
}

export function createManifestServerApp(options: ManifestServerOptions = {}) {
  const app = express();
  const fetchImpl = options.fetchImpl ?? fetch;

  app.use(express.json({ limit: '10mb' }));

  // Health / Status Check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      app: 'Manifest Studio',
      version: '1.0.0',
      solanaEnabled: true,
      liteSVMReady: true,
    });
  });

  // Solana Status Endpoint (honest, server-side only status - never reveals credentials)
  app.get('/api/solana/status', (_req: Request, res: Response) => {
    const hasKey = Boolean(process.env.HELIUS_API_KEY && process.env.HELIUS_API_KEY.trim().length > 0);
    res.json({
      heliusConfigured: hasKey,
      defaultCluster: 'devnet',
      network: 'devnet',
    });
  });

  // Basic in-memory rate limiter for RPC proxy
  const rpcRateLimitMap = new Map<string, { count: number; resetAt: number }>();
  function checkRateLimit(ip: string): boolean {
    const now = Date.now();
    const entry = rpcRateLimitMap.get(ip);
    if (!entry || now > entry.resetAt) {
      rpcRateLimitMap.set(ip, { count: 1, resetAt: now + 60000 });
      return true;
    }
    if (entry.count >= 120) {
      return false; // Limit exceeded
    }
    entry.count++;
    return true;
  }

  // Secure Solana JSON-RPC Proxy (never exposes HELIUS_API_KEY to browser)
  app.post('/api/solana/rpc', async (req: Request, res: Response) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (!checkRateLimit(clientIp)) {
      return res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32005, message: 'Rate limit exceeded. Please slow down.' },
        id: null,
      });
    }

    const payload = req.body;
    const network = (req.query.network as string) === 'mainnet' ? 'mainnet' : 'devnet';
    const validation = validateSolanaRpcRequest(payload, network);
    const requestId =
      payload && typeof payload === 'object' && !Array.isArray(payload) && 'id' in payload
        ? ((payload as { id?: unknown }).id ?? null)
        : null;

    if (!validation.allowed) {
      return res.status(validation.httpStatus).json({
        jsonrpc: '2.0',
        error: validation.error,
        id: requestId,
      });
    }

    // Prevent giant payloads
    const payloadStr = JSON.stringify(payload);
    if (payloadStr.length > 256 * 1024) {
      return res.status(413).json({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Payload too large' },
        id: requestId,
      });
    }

    const heliusKey = process.env.HELIUS_API_KEY?.trim();

    let targetUrl: string;
    if (heliusKey) {
      targetUrl = network === 'mainnet'
        ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}`
        : `https://devnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}`;
    } else {
      targetUrl = network === 'mainnet'
        ? 'https://api.mainnet-beta.solana.com'
        : 'https://api.devnet.solana.com';
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    try {
      const upstreamRes = await fetchImpl(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: payloadStr,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      const data = await upstreamRes.json();
      res.status(upstreamRes.status).json(data);
    } catch (err: any) {
      clearTimeout(timeoutId);
      const isTimeout = err.name === 'AbortError';
      res.status(502).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: isTimeout ? 'RPC request timed out' : 'Failed to reach upstream Solana RPC',
        },
        id: requestId,
      });
    }
  });

  app.post('/api/compile', async (req: Request, res: Response) => {
    try {
      const { source, target = 'mvm', profile, execute = false } = req.body;
      if (!source || typeof source !== 'string') {
        return res.status(400).json({ error: 'Source code string is required' });
      }
      if (source.length > 500_000) {
        return res.status(413).json({ error: 'Source code exceeds maximum allowed size (500 KB)' });
      }
      if (!ALLOWED_COMPILE_TARGETS.has(target)) {
        return res.status(400).json({
          error: `Target '${target}' is not permitted for remote server compilation. Allowed targets: ${Array.from(ALLOWED_COMPILE_TARGETS).join(', ')}. Native rustc compilation must run locally via Manifest CLI.`,
        });
      }

      const compilePromise = (async () => {
        if (target === 'check' || target === 'ir') {
          const checked = await checkManifestSource(source, {
            profile: profile === 'beginner' || profile === 'professional' ? profile : undefined,
          });
          return {
            success: checked.ok,
            target,
            resolvedProfile: checked.resolvedProfile,
            diagnostics: checked.diagnostics,
            irText: checked.irText,
            capabilityAudit: checked.capabilityAudit,
            astSummary: checked.astSummary,
            artifacts: [],
          };
        }

        const compiled = await compileManifestV1(source, {
          target,
          profile: profile === 'beginner' || profile === 'professional' ? profile : undefined,
          optimize: true,
        });

        const baseArtifacts = compiled.artifacts.map((art) => ({
          filename: art.filename,
          mimeType: art.mimeType,
          isBinary: art.isBinary,
          text: art.text,
          byteLength: art.bytes?.byteLength ?? 0,
        }));

        if (compiled.target.id === 'evm-solidity' && compiled.success && compiled.mir) {
          const evmRes = await compileAndRunEvmNode(compiled.mir, { execute: Boolean(execute) });
          const contractBase = buildEvmSolidityTarget(compiled.mir).contractName;
          const evmArtifacts = [
            ...baseArtifacts,
            ...(evmRes.abi
              ? [
                  {
                    filename: `build/${contractBase}.abi.json`,
                    mimeType: 'application/json',
                    isBinary: false,
                    text: JSON.stringify(evmRes.abi, null, 2),
                    byteLength: 0,
                  },
                ]
              : []),
            ...(evmRes.bytecodeHex
              ? [
                  {
                    filename: `build/${contractBase}.bin`,
                    mimeType: 'text/plain',
                    isBinary: false,
                    text: evmRes.bytecodeHex,
                    byteLength: evmRes.bytecodeHex.length / 2,
                  },
                ]
              : []),
          ];
          const ok = Boolean(evmRes.success && (!execute || !evmRes.reverted));
          return {
            success: ok,
            target: compiled.target,
            supportLevel: compiled.supportLevel,
            compileStatus: evmRes.compileStatus,
            validationStatus: evmRes.validationStatus,
            executionStatus: evmRes.executionStatus,
            resolvedProfile: compiled.resolvedProfile,
            diagnostics: evmRes.diagnostics,
            irText: compiled.irText,
            capabilityAudit: compiled.capabilityAudit,
            solidityCode: compiled.solidityCode,
            bytecodeHex: evmRes.bytecodeHex,
            abi: evmRes.abi,
            execution: execute
              ? {
                  executed: evmRes.executed,
                  contractAddress: evmRes.contractAddress,
                  returnValue: evmRes.returnValue,
                  logs: evmRes.logs,
                  gasUsed: evmRes.gasUsed,
                  reverted: evmRes.reverted,
                  revertReason: evmRes.revertReason,
                }
              : undefined,
            artifacts: evmArtifacts,
          };
        }

        if (compiled.target.id === 'ton-tact' && compiled.success && compiled.mir) {
          const tonRes = await compileAndRunTonNode(compiled.mir, { execute: Boolean(execute) });
          const contractBase = buildTonTactTarget(compiled.mir).contractName;
          const tonArtifacts = [
            ...baseArtifacts,
            ...(tonRes.codeBoc
              ? [
                  {
                    filename: `build/${contractBase}.code.boc`,
                    mimeType: 'application/octet-stream',
                    isBinary: true,
                    byteLength: tonRes.codeBoc.byteLength,
                  },
                ]
              : []),
            ...(tonRes.abiJson
              ? [
                  {
                    filename: `build/${contractBase}.abi.json`,
                    mimeType: 'application/json',
                    isBinary: false,
                    text: tonRes.abiJson,
                    byteLength: tonRes.abiJson.length,
                  },
                ]
              : []),
            ...(tonRes.funcCode
              ? [
                  {
                    filename: `build/${contractBase}.code.fc`,
                    mimeType: 'text/plain',
                    isBinary: false,
                    text: tonRes.funcCode,
                    byteLength: tonRes.funcCode.length,
                  },
                ]
              : []),
          ];
          const ok = Boolean(tonRes.success && (!execute || !tonRes.aborted));
          return {
            success: ok,
            target: compiled.target,
            supportLevel: compiled.supportLevel,
            compileStatus: tonRes.compileStatus,
            validationStatus: tonRes.validationStatus,
            executionStatus: tonRes.executionStatus,
            resolvedProfile: compiled.resolvedProfile,
            diagnostics: tonRes.diagnostics,
            irText: compiled.irText,
            capabilityAudit: compiled.capabilityAudit,
            tactCode: compiled.tactCode,
            funcCode: tonRes.funcCode,
            abiJson: tonRes.abiJson,
            codeBocLength: tonRes.codeBoc?.byteLength ?? 0,
            execution: execute
              ? {
                  executed: tonRes.executed,
                  contractAddress: tonRes.contractAddress,
                  returnValue: tonRes.returnValue,
                  logs: tonRes.debugLogs,
                  gasUsed: tonRes.gasUsed,
                  tvmExitCode: tonRes.tvmExitCode,
                  aborted: tonRes.aborted,
                  abortReason: tonRes.abortReason,
                }
              : undefined,
            artifacts: tonArtifacts,
          };
        }

        if (compiled.target.id === 'move' && compiled.success && compiled.mir) {
          const mvRes = compileMoveNode(compiled.mir);
          return {
            success: mvRes.success,
            target: compiled.target,
            supportLevel: compiled.supportLevel,
            compileStatus: mvRes.compileStatus,
            validationStatus: mvRes.validationStatus,
            executionStatus: mvRes.executionStatus,
            resolvedProfile: compiled.resolvedProfile,
            diagnostics: mvRes.diagnostics,
            irText: compiled.irText,
            capabilityAudit: compiled.capabilityAudit,
            moveCode: compiled.moveCode,
            moveToml: compiled.moveToml,
            reason: mvRes.reason,
            artifacts: baseArtifacts,
          };
        }

        return {
          success: compiled.success,
          target: compiled.target,
          supportLevel: compiled.supportLevel,
          compileStatus: compiled.compileStatus,
          validationStatus: compiled.validationStatus,
          executionStatus: compiled.executionStatus,
          resolvedProfile: compiled.resolvedProfile,
          diagnostics: compiled.diagnostics,
          irText: compiled.irText,
          disassembly: compiled.disassembly,
          capabilityAudit: compiled.capabilityAudit,
          jsCode: compiled.jsCode,
          rustCode: compiled.rustCode,
          solidityCode: compiled.solidityCode,
          moveCode: compiled.moveCode,
          tactCode: compiled.tactCode,
          idlJson: compiled.idlJson,
          artifacts: baseArtifacts,
        };
      })();

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Compilation timed out after 25000ms')), 25000)
      );

      const result = await Promise.race([compilePromise, timeoutPromise]);
      res.json(result);
    } catch (err: any) {
      const isTimeout = err.message?.includes('timed out');
      res.status(isTimeout ? 504 : 500).json({
        success: false,
        error: err.message || String(err),
      });
    }
  });

  // Polyglot TypeScript -> ESM JavaScript Transpiler (pure in-memory esbuild transform, zero fs access)
  app.post('/api/web/transpile-ts', async (req: Request, res: Response) => {
    try {
      const { source, filename = 'app.ts' } = req.body || {};
      if (!source || typeof source !== 'string') {
        return res.status(400).json({ success: false, error: 'TypeScript source string is required.' });
      }
      if (source.length > 200_000) {
        return res.status(413).json({ success: false, error: 'TypeScript source exceeds 200 KB limit.' });
      }
      const safeName = typeof filename === 'string' ? path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') : 'app.ts';
      const transformed = await esbuildTransform(source, {
        loader: 'ts',
        format: 'esm',
        target: 'es2022',
        sourcefile: safeName,
      });
      res.json({
        success: true,
        jsCode: transformed.code,
        warnings: transformed.warnings.map((w) => w.text),
      });
    } catch (err: any) {
      res.status(400).json({
        success: false,
        error: err?.message || 'Failed to transpile TypeScript source.',
      });
    }
  });

  // Capability-Bounded Manifest Backend Handler Execution (no host env/fs exposure, bounded step & timeout limits)
  const ALLOWED_REMOTE_BACKEND_CAPS = new Set(['console', 'crypto', 'fs.read']);
  const ALLOWED_HTTP_METHODS = new Set<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);

  app.post('/api/backend/run', async (req: Request, res: Response) => {
    try {
      const { source, method = 'GET', path: reqPath = '/', body, headers, allowedCapabilities, files } = req.body || {};
      if (!source || typeof source !== 'string') {
        return res.status(400).json({ ok: false, error: 'Backend Manifest source string is required.' });
      }
      if (source.length > 200_000) {
        return res.status(413).json({ ok: false, error: 'Source exceeds maximum allowed size (200 KB).' });
      }

      const normMethod = String(method || 'GET').toUpperCase() as HttpMethod;
      if (!ALLOWED_HTTP_METHODS.has(normMethod)) {
        return res.status(400).json({ ok: false, error: `Unsupported HTTP method '${normMethod}'.` });
      }

      const normPath = typeof reqPath === 'string' && reqPath.length <= 1024 ? reqPath : '/';

      // Strict capability ceiling: remote callers may request a subset of safe sandbox capabilities, never host secrets/net/fs.write
      const requestedCaps: string[] = Array.isArray(allowedCapabilities)
        ? allowedCapabilities.map((c) => String(c)).filter((c) => ALLOWED_REMOTE_BACKEND_CAPS.has(c))
        : ['console', 'crypto', 'fs.read'];

      // Validate optional relative .manifest workspace helper files (reject traversal / absolute paths)
      const safeFiles: Record<string, string> = {};
      if (files && typeof files === 'object' && !Array.isArray(files)) {
        let totalBytes = 0;
        let fileCount = 0;
        for (const [k, v] of Object.entries(files)) {
          if (fileCount >= 20) break;
          if (
            typeof k !== 'string' ||
            typeof v !== 'string' ||
            k.includes('..') ||
            k.includes('\0') ||
            path.isAbsolute(k) ||
            k.startsWith('\\')
          ) {
            return res.status(400).json({ ok: false, error: `Unsafe workspace file path '${String(k)}'.` });
          }
          totalBytes += v.length;
          if (totalBytes > 250_000) {
            return res.status(413).json({ ok: false, error: 'Workspace helper files exceed 250 KB limit.' });
          }
          safeFiles[k] = v;
          fileCount++;
        }
      }

      const rawBodyStr =
        typeof body === 'string' ? body : body !== undefined && body !== null ? JSON.stringify(body) : '';

      const runPromise = executeManifestBackendRequest(
        source,
        {
          method: normMethod,
          path: normPath,
          body: body ?? null,
          rawBody: rawBodyStr,
          headers: headers && typeof headers === 'object' ? headers : {},
        },
        {
          files: safeFiles,
          allowedCapabilities: requestedCaps,
          maxSteps: 200_000,
        }
      );

      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Backend handler timed out after 5000ms')), 5000)
      );

      const result = await Promise.race([runPromise, timeoutPromise]);
      return res.status(result.ok ? 200 : result.status || 400).json(result);
    } catch (err: any) {
      const isTimeout = Boolean(err?.message?.includes('timed out'));
      return res.status(isTimeout ? 504 : 500).json({
        ok: false,
        status: isTimeout ? 504 : 500,
        error: err?.message || String(err),
      });
    }
  });

  // Solana Anchor Generation & Verification Endpoint (canonical contracts + standalone PROGRAM)
  app.post('/api/solana/verify', async (req: Request, res: Response) => {
    try {
      const { source } = req.body;
      if (!source || typeof source !== 'string') {
        return res.status(400).json({ error: 'Source code string is required' });
      }
      if (source.length > 500_000) {
        return res.status(413).json({ error: 'Source code exceeds maximum allowed size (500 KB)' });
      }

      if (!isSolanaProgramSource(source)) {
        const compiled = await compileManifestV1(source, { target: 'solana-sbf', optimize: true });
        if (compiled.mir?.contracts && compiled.mir.contracts.length > 0) {
          if (!compiled.success || !compiled.rustCode || !compiled.idlJson) {
            return res.status(400).json({
              success: false,
              mode: 'canonical-contract',
              error:
                compiled.diagnostics
                  .filter((d) => d.severity === 'error')
                  .map((d) => `${d.code}: ${d.message}`)
                  .join('; ') || 'Failed to compile canonical contract for Solana.',
              diagnostics: compiled.diagnostics,
            });
          }
          const idl = JSON.parse(compiled.idlJson);
          return res.json({
            success: true,
            mode: 'canonical-contract',
            anchor: {
              rustCode: compiled.rustCode,
              idlJson: compiled.idlJson,
              idl,
            },
            artifacts: compiled.artifacts.map((a) => ({
              filename: a.filename,
              mimeType: a.mimeType,
              text: a.text,
            })),
            litesvm: {
              success: false,
              mode: 'anchor-source-only',
              passedCount: 0,
              totalCount: 0,
              note: 'Anchor Rust + IDL generated for canonical Manifest contract; SBF binary compilation and LiteSVM execution require host anchor/cargo-build-sbf.',
            },
          });
        }
        return res.status(400).json({
          success: false,
          error: 'No canonical `contract Name { ... }` or standalone Solana `PROGRAM MyProgram ... END` block found.',
        });
      }

      const solCompiled = compileSolanaProgramSource(source);
      const parsed = parseSolanaProgramSource(source);
      const errors = solCompiled.diagnostics.filter((d) => d.severity === 'error');
      if (!solCompiled.success || !parsed.program || errors.length > 0) {
        return res.status(400).json({
          success: false,
          error: errors.map((d) => d.message).join('; ') || 'Failed to validate Solana PROGRAM declaration.',
          diagnostics: solCompiled.diagnostics,
        });
      }

      const anchorArtifacts = AnchorGenerator.generate(parsed.program);
      const liteSVMReport = await LiteSVMRunner.runTestSuite(parsed.program);

      res.json({
        success: liteSVMReport.success,
        anchor: anchorArtifacts,
        litesvm: liteSVMReport,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || String(err),
      });
    }
  });

  // Full Language Test Suite Endpoint with isolated run state (no global console mutation)
  let isTestRunning = false;

  app.post('/api/tests/run', async (_req: Request, res: Response) => {
    if (isTestRunning) {
      return res.status(429).json({
        success: false,
        passed: 0,
        failed: 0,
        skipped: 0,
        unsupported: 0,
        notRun: 0,
        total: 0,
        results: [],
        error: 'A test suite run is already in progress. Please wait for it to complete.',
        logs: [],
      });
    }

    isTestRunning = true;
    const logs: string[] = [];

    try {
      logs.push('[TestRunner] Initializing isolated Stage 7 canonical v1 language test suite...');
      const { runAllTests } = await import('./manifest-core/tests/run_stage7_canonical_v1_tests.ts');

      const startTime = Date.now();
      const summary = await runAllTests();
      const elapsed = Date.now() - startTime;
      const success = summary.failed === 0 && summary.total > 0;
      const normalizedResults = (summary.results || []).map((item: any) => {
        const isPassed = item?.status === 'PASSED' || item?.passed === true;
        return {
          name: String(item?.name || 'Unnamed test'),
          passed: isPassed,
          status: isPassed ? 'passed' : 'failed',
          error: item?.reason || item?.error || item?.errorReceived || undefined,
        };
      });

      logs.push(
        `[TestRunner] Test suite finished in ${elapsed}ms: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`
      );
      for (const item of normalizedResults) {
        logs.push(`${item.passed ? '[PASS]' : '[FAIL]'} ${item.name}${item.error ? ` — ${item.error}` : ''}`);
      }

      res.json({
        success,
        passed: summary.passed,
        failed: summary.failed,
        skipped: 0,
        unsupported: 0,
        notRun: 0,
        total: summary.total,
        results: normalizedResults,
        logs,
        elapsedMs: elapsed,
      });
    } catch (err: any) {
      logs.push(`[TestRunner Error] ${err.message || String(err)}`);
      res.status(500).json({
        success: false,
        passed: 0,
        failed: 0,
        skipped: 0,
        unsupported: 0,
        notRun: 0,
        total: 0,
        results: [],
        logs,
        error: err.message || String(err),
      });
    } finally {
      isTestRunning = false;
    }
  });

  return app;
}

async function startServer() {
  const app = createManifestServerApp();

  if (!isProd) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Manifest Studio server running at http://0.0.0.0:${PORT}`);
  });
}

const isMainEntry =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainEntry) {
  startServer().catch((err) => {
    console.error('Failed to start Manifest Studio server:', err);
    process.exit(1);
  });
}
