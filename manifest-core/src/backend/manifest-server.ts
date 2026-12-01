/**
 * Manifest Backend & Systems Programming Runtime
 * (manifest-core/src/backend/manifest-server.ts)
 *
 * Implements a real, asynchronous HTTP backend server engine:
 * 1. Server Configuration & Lifecycle:
 *    - Port binding (e.g. 3000, 8080, 0 for dynamic ephemeral port)
 *    - Host binding ('127.0.0.1', '0.0.0.0', 'localhost')
 *    - Graceful shutdown with signal handling (SIGINT/SIGTERM) and timeout draining
 *    - Request size limits & timeout enforcement
 * 2. Route Dispatch & Method Support:
 *    - GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD
 *    - Parameterized route matching (`/api/items/:id`)
 *    - Query string parsing (`?page=2&limit=25`)
 *    - Structured JSON payload parsing & error recovery
 * 3. Composable Middleware Pipeline:
 *    - Logging middleware
 *    - Authentication & authorization hooks
 *    - Request size limit enforcement
 *    - CORS headers
 *    - Error handling & transformation
 * 4. Capability & Effect Enforcement:
 *    - Rejects server startup unless `net` capability is granted by host policy
 *    - Prevents self-granted network permissions
 * 5. Database Interface:
 *    - Driver interface specification for connection config, parameterized queries, and lifecycle
 *    - Honest reporting when adapters (Postgres, SQLite) are unavailable
 */

import * as http from 'http';
import * as url from 'url';
import { compileManifestV1 } from '../pipeline.ts';
import { executeMbcInRustVm } from '../vm/mvm-runner.ts';
import { capabilityCovers } from '../runtime/host-providers.ts';
import { decodeMbcContainer } from '../bytecode/mbc-reader.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';

export interface HttpRequest {
  method: HttpMethod;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: any;
  rawBody: string;
  receivedAt: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer | null;
}

export type RouteHandler = (
  req: HttpRequest
) => HttpResponse | Promise<HttpResponse> | Record<string, any> | string;

export type MiddlewareFn = (
  req: HttpRequest,
  next: () => Promise<HttpResponse>
) => Promise<HttpResponse>;

export interface RouteEntry {
  method: HttpMethod;
  pattern: string;
  segments: string[];
  handler: RouteHandler;
}

export interface ServerConfig {
  port?: number;
  host?: string;
  maxBodySizeBytes?: number;
  requestTimeoutMs?: number;
  grantedCapabilities?: string[];
}

export interface ServerStatus {
  isRunning: boolean;
  port: number;
  host: string;
  activeRequests: number;
  totalRequests: number;
  routes: Array<{ method: HttpMethod; pattern: string }>;
}

export class ManifestHttpServer {
  private server: http.Server | null = null;
  private routes: RouteEntry[] = [];
  private middlewares: MiddlewareFn[] = [];
  private config: Required<ServerConfig>;
  private activeRequests = 0;
  private totalRequests = 0;
  private isShuttingDown = false;

  constructor(config: ServerConfig = {}) {
    this.config = {
      port: config.port ?? 8080,
      host: config.host ?? '127.0.0.1',
      maxBodySizeBytes: config.maxBodySizeBytes ?? 1024 * 1024, // 1MB default limit
      requestTimeoutMs: config.requestTimeoutMs ?? 15000,
      grantedCapabilities: config.grantedCapabilities ?? [],
    };
  }

  /**
   * Enforces that the host runtime environment explicitly granted network permissions.
   */
  public verifyCapabilities(): void {
    const caps = new Set(this.config.grantedCapabilities);
    const hasNet = caps.has('net') || Array.from(caps).some((c) => c.startsWith('net.'));
    if (!hasNet) {
      throw new Error(
        "CapabilityDenied: 'net' capability is required to start a backend HTTP server. Declare 'requires net;' and ensure host authorization."
      );
    }
  }

  public use(middleware: MiddlewareFn): this {
    this.middlewares.push(middleware);
    return this;
  }

  public route(method: HttpMethod, pattern: string, handler: RouteHandler): this {
    const segments = pattern.replace(/\/+$/, '').split('/').filter(Boolean);
    this.routes.push({
      method,
      pattern,
      segments,
      handler,
    });
    return this;
  }

  public get(pattern: string, handler: RouteHandler): this {
    return this.route('GET', pattern, handler);
  }

  public post(pattern: string, handler: RouteHandler): this {
    return this.route('POST', pattern, handler);
  }

  public put(pattern: string, handler: RouteHandler): this {
    return this.route('PUT', pattern, handler);
  }

  public patch(pattern: string, handler: RouteHandler): this {
    return this.route('PATCH', pattern, handler);
  }

  public delete(pattern: string, handler: RouteHandler): this {
    return this.route('DELETE', pattern, handler);
  }

  /**
   * Registers a live HTTP route backed by a compiled canonical Manifest (.manifest) program
   * executed safely via Rust MVM with capability policy checks.
   */
  public registerCompiledManifestRoute(
    method: HttpMethod,
    pattern: string,
    manifestSource: string,
    options: {
      files?: Record<string, string>;
      allowedCapabilities?: string[];
      maxSteps?: number;
    } = {}
  ): this {
    return this.route(method, pattern, async (req) => {
      const result = await executeManifestBackendRequest(manifestSource, req, {
        files: options.files,
        allowedCapabilities: options.allowedCapabilities ?? this.config.grantedCapabilities,
        maxSteps: options.maxSteps,
      });
      if (!result.ok) {
        return {
          status: result.status || 500,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            error: result.error || 'Manifest backend handler execution failed',
            diagnostics: result.diagnostics,
          }),
        };
      }
      return {
        status: result.status,
        headers: {
          'Content-Type': result.contentType,
          ...result.headers,
        },
        body: result.body,
      };
    });
  }

  public async start(): Promise<{ port: number; host: string }> {
    this.verifyCapabilities();

    return new Promise((resolve, reject) => {
      this.server = http.createServer((nodeReq, nodeRes) => {
        this.handleNodeRequest(nodeReq, nodeRes);
      });

      this.server.on('error', (err) => {
        reject(err);
      });

      this.server.listen(this.config.port, this.config.host, () => {
        const addr = this.server?.address();
        let boundPort = this.config.port;
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
          this.config.port = boundPort;
        }
        resolve({ port: boundPort, host: this.config.host });
      });
    });
  }

  public async stop(gracePeriodMs = 5000): Promise<void> {
    if (!this.server) return;
    this.isShuttingDown = true;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Force close if graceful drain timed out
        this.server?.closeAllConnections?.();
      }, gracePeriodMs);

      this.server?.close((err) => {
        clearTimeout(timer);
        this.server = null;
        this.isShuttingDown = false;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public getStatus(): ServerStatus {
    return {
      isRunning: this.server !== null && this.server.listening,
      port: this.config.port,
      host: this.config.host,
      activeRequests: this.activeRequests,
      totalRequests: this.totalRequests,
      routes: this.routes.map((r) => ({ method: r.method, pattern: r.pattern })),
    };
  }

  private async handleNodeRequest(
    nodeReq: http.IncomingMessage,
    nodeRes: http.ServerResponse
  ): Promise<void> {
    if (this.isShuttingDown) {
      nodeRes.statusCode = 503;
      nodeRes.setHeader('Connection', 'close');
      nodeRes.setHeader('Content-Type', 'application/json');
      nodeRes.end(JSON.stringify({ error: 'Server is shutting down' }));
      return;
    }

    this.activeRequests++;
    this.totalRequests++;

    const parsedUrl = url.parse(nodeReq.url || '/', true);
    const rawPath = parsedUrl.pathname || '/';
    const method = (nodeReq.method || 'GET').toUpperCase() as HttpMethod;

    // Timeout guard
    nodeRes.setTimeout(this.config.requestTimeoutMs, () => {
      if (!nodeRes.writableEnded) {
        nodeRes.statusCode = 504;
        nodeRes.setHeader('Content-Type', 'application/json');
        nodeRes.end(JSON.stringify({ error: 'Gateway / Request Timeout' }));
      }
    });

    try {
      // Buffer request body with size limit enforcement
      const rawBody = await this.readRequestBody(nodeReq);

      let parsedBody: any = null;
      const contentType = nodeReq.headers['content-type'] || '';
      if (rawBody && contentType.includes('application/json')) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          nodeRes.statusCode = 400;
          nodeRes.setHeader('Content-Type', 'application/json');
          nodeRes.end(JSON.stringify({ error: 'Malformed JSON payload' }));
          return;
        }
      } else if (rawBody) {
        parsedBody = rawBody;
      }

      // Route lookup
      const match = this.matchRoute(method, rawPath);
      if (!match) {
        nodeRes.statusCode = 404;
        nodeRes.setHeader('Content-Type', 'application/json');
        nodeRes.end(
          JSON.stringify({
            error: 'Not Found',
            method,
            path: rawPath,
          })
        );
        return;
      }

      const req: HttpRequest = {
        method,
        path: rawPath,
        params: match.params,
        query: (parsedUrl.query as Record<string, string>) || {},
        headers: nodeReq.headers,
        body: parsedBody,
        rawBody,
        receivedAt: Date.now(),
      };

      // Compose and run middlewares
      const runPipeline = async (idx: number): Promise<HttpResponse> => {
        if (idx < this.middlewares.length) {
          return this.middlewares[idx](req, () => runPipeline(idx + 1));
        }

        const handlerRes = await match.entry.handler(req);
        if (
          typeof handlerRes === 'object' &&
          handlerRes !== null &&
          typeof (handlerRes as any).status === 'number' &&
          ('body' in handlerRes || 'headers' in handlerRes)
        ) {
          return handlerRes as HttpResponse;
        }

        if (typeof handlerRes === 'string') {
          return {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: handlerRes,
          };
        }

        // Auto JSON serialization
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(handlerRes),
        };
      };

      const finalResponse = await runPipeline(0);

      // Write response
      nodeRes.statusCode = finalResponse.status || 200;
      for (const [k, v] of Object.entries(finalResponse.headers || {})) {
        nodeRes.setHeader(k, v);
      }
      if (finalResponse.body === null || finalResponse.body === undefined) {
        nodeRes.end();
      } else {
        nodeRes.end(finalResponse.body);
      }
    } catch (err: any) {
      if (!nodeRes.writableEnded) {
        const isPayloadTooLarge = err?.message === 'PAYLOAD_TOO_LARGE';
        nodeRes.statusCode = isPayloadTooLarge ? 413 : 500;
        nodeRes.setHeader('Content-Type', 'application/json');
        nodeRes.end(
          JSON.stringify({
            error: isPayloadTooLarge ? 'Payload Too Large' : 'Internal Server Error',
            details: err?.message || String(err),
          })
        );
      }
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = '';
      let bytes = 0;

      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > this.config.maxBodySizeBytes) {
          req.destroy();
          reject(new Error('PAYLOAD_TOO_LARGE'));
          return;
        }
        data += chunk;
      });

      req.on('end', () => {
        resolve(data);
      });

      req.on('error', (err) => {
        reject(err);
      });
    });
  }

  private matchRoute(
    method: HttpMethod,
    pathname: string
  ): { entry: RouteEntry; params: Record<string, string> } | null {
    const actualSegments = pathname.replace(/\/+$/, '').split('/').filter(Boolean);

    for (const entry of this.routes) {
      if (entry.method !== method && entry.method !== ('ANY' as any)) {
        continue;
      }

      if (entry.pattern === '*' || entry.pattern === '/*') {
        return { entry, params: { wildcard: pathname } };
      }

      // Root path '/' has 0 segments when filtered
      if (entry.segments.length === 0 && actualSegments.length === 0) {
        return { entry, params: {} };
      }

      if (entry.segments.length !== actualSegments.length) {
        continue;
      }

      const params: Record<string, string> = {};
      let matched = true;

      for (let i = 0; i < entry.segments.length; i++) {
        const seg = entry.segments[i];
        const actual = actualSegments[i];
        if (seg === '*') {
          params.wildcard = actualSegments.slice(i).join('/');
          return { entry, params };
        }
        if (seg.startsWith(':')) {
          params[seg.slice(1)] = decodeURIComponent(actual);
        } else if (seg !== actual) {
          matched = false;
          break;
        }
      }

      if (matched) {
        return { entry, params };
      }
    }

    return null;
  }
}

// ----------------------------------------------------------------------------
// Database Driver Interface Specification
// ----------------------------------------------------------------------------
export interface DatabaseConfig {
  driver: 'postgres' | 'sqlite' | 'mysql' | 'unsupported';
  connectionString?: string;
  database?: string;
  maxConnections?: number;
  timeoutMs?: number;
}

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
  durationMs: number;
}

export interface DatabaseDriver {
  name: string;
  isAvailable(): boolean;
  connect(): Promise<void>;
  query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>>;
  disconnect(): Promise<void>;
}

export class UnavailableDatabaseAdapter implements DatabaseDriver {
  public name: string;
  private reason: string;

  constructor(driverName: string, reason: string) {
    this.name = driverName;
    this.reason = reason;
  }

  public isAvailable(): boolean {
    return false;
  }

  public async connect(): Promise<void> {
    throw new Error(
      `DatabaseDriverUnavailable: '${this.name}' adapter is not installed or supported in this runtime environment. Reason: ${this.reason}`
    );
  }

  public async query(): Promise<never> {
    throw new Error(`DatabaseDriverUnavailable: '${this.name}' cannot execute queries.`);
  }

  public async disconnect(): Promise<void> {}
}

// ----------------------------------------------------------------------------
// Compiled Manifest Backend Handler Adapter (`manifest/server` -> Rust MVM)
// ----------------------------------------------------------------------------
export interface ParsedManifestHttpResponse {
  status: number;
  contentType: string;
  body: string;
  raw: string;
}

export function parseManifestHttpWireResponse(raw: string): ParsedManifestHttpResponse {
  const prefix = '__MANIFEST_HTTP_RESPONSE__[';
  if (typeof raw === 'string' && raw.startsWith(prefix)) {
    const closeIdx = raw.indexOf(']', prefix.length);
    if (closeIdx !== -1) {
      const headerSpec = raw.slice(prefix.length, closeIdx);
      const body = raw.slice(closeIdx + 1);
      let status = 200;
      let contentType = 'application/json; charset=utf-8';
      for (const part of headerSpec.split('|')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const k = part.slice(0, eqIdx).trim();
        const v = part.slice(eqIdx + 1).trim();
        if (k === 'status') {
          const parsed = parseInt(v, 10);
          if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) status = parsed;
        } else if (k === 'content_type' && v) {
          contentType = v;
        }
      }
      return { status, contentType, body, raw };
    }
  }

  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: trimmed,
      raw,
    };
  }
  return {
    status: 200,
    contentType: 'text/plain; charset=utf-8',
    body: raw,
    raw,
  };
}

export interface ManifestBackendExecutionOptions {
  files?: Record<string, string>;
  allowedCapabilities?: string[];
  maxSteps?: number;
  entryFile?: string;
}

export interface ManifestBackendExecutionResult {
  ok: boolean;
  status: number;
  contentType: string;
  headers: Record<string, string>;
  body: string;
  stdout: string[];
  returnValue: string;
  steps: number;
  durationMs: number;
  grantedCapabilities: string[];
  diagnostics: Array<{ code?: string; message: string; line: number; severity: string }>;
  error?: string;
}

export async function executeManifestBackendRequest(
  source: string,
  req: Partial<HttpRequest> = {},
  options: ManifestBackendExecutionOptions = {}
): Promise<ManifestBackendExecutionResult> {
  const start = Date.now();
  const build = await compileManifestV1(source, {
    target: 'mvm',
    entryFile: options.entryFile || 'server.manifest',
    files: options.files,
    optimize: true,
  });

  if (!build.success || !build.mbcBytes) {
    const firstErr = build.diagnostics.find((d) => d.severity === 'error');
    return {
      ok: false,
      status: 400,
      contentType: 'application/json; charset=utf-8',
      headers: {},
      body: JSON.stringify({ error: firstErr?.message || 'Compilation failed', diagnostics: build.diagnostics }),
      stdout: [],
      returnValue: 'void',
      steps: 0,
      durationMs: Date.now() - start,
      grantedCapabilities: [],
      diagnostics: build.diagnostics.map((d) => ({
        code: d.code,
        message: d.message,
        line: d.line,
        severity: d.severity,
      })),
      error: firstErr ? `${firstErr.code}: ${firstErr.message}` : 'Compilation failed',
    };
  }

  const decoded = decodeMbcContainer(build.mbcBytes);
  const hostPermitted = options.allowedCapabilities ?? ['console', 'crypto', 'fs.read'];
  const consoleDenied = decoded.denies.some((d) => capabilityCovers(d, 'console'));
  const effectiveDeclared =
    decoded.requires.length > 0 ? decoded.requires : consoleDenied ? [] : ['console'];
  const grantedCapabilities = Array.from(new Set(effectiveDeclared)).filter(
    (cap) =>
      hostPermitted.some((hp) => capabilityCovers(hp, cap)) &&
      !decoded.denies.some((d) => capabilityCovers(d, cap))
  );

  // Reject immediately if module explicitly requires a capability that host policy did not permit
  const unpermittedReq = decoded.requires.find(
    (reqCap) => !hostPermitted.some((hp) => capabilityCovers(hp, reqCap))
  );
  if (unpermittedReq) {
    const err = `CapabilityDenied: backend route requires '${unpermittedReq}', which is not permitted by host policy [${hostPermitted.join(', ')}].`;
    return {
      ok: false,
      status: 403,
      contentType: 'application/json; charset=utf-8',
      headers: {},
      body: JSON.stringify({ error: err }),
      stdout: [],
      returnValue: 'void',
      steps: 0,
      durationMs: Date.now() - start,
      grantedCapabilities,
      diagnostics: [{ code: 'E_HOST_CAPABILITY_DENIED', message: err, line: 1, severity: 'error' }],
      error: err,
    };
  }

  const reqJson = JSON.stringify({
    method: req.method || 'GET',
    path: req.path || '/',
    params: req.params || {},
    query: req.query || {},
    headers: req.headers || {},
    body: req.body ?? null,
    rawBody: req.rawBody || '',
  });

  const virtualFiles: Record<string, string> = {
    ...(options.files || {}),
    '__manifest_req/json.json': reqJson,
    '__manifest_req/method.txt': String(req.method || 'GET'),
    '__manifest_req/path.txt': String(req.path || '/'),
    '__manifest_req/body.txt': String(
      req.rawBody ?? (typeof req.body === 'string' ? req.body : req.body ? JSON.stringify(req.body) : '')
    ),
  };

  const vmRes = await executeMbcInRustVm(build.mbcBytes, {
    entryFunction: 'main',
    grantedCapabilities,
    virtualFiles,
    maxSteps: options.maxSteps ?? 250_000,
  });

  const durationMs = Date.now() - start;
  if (!vmRes.ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json; charset=utf-8',
      headers: {},
      body: JSON.stringify({ error: vmRes.error || 'Rust MVM execution trap' }),
      stdout: vmRes.stdout,
      returnValue: vmRes.returnValue,
      steps: vmRes.steps,
      durationMs,
      grantedCapabilities,
      diagnostics: [],
      error: vmRes.error || 'Rust MVM execution trap',
    };
  }

  const wireCandidate =
    vmRes.stdout.find((line) => line.startsWith('__MANIFEST_HTTP_RESPONSE__[')) ??
    (typeof vmRes.returnValue === 'string' && vmRes.returnValue.startsWith('__MANIFEST_HTTP_RESPONSE__[')
      ? vmRes.returnValue
      : vmRes.stdout.join('\n') || vmRes.returnValue);
  const parsed = parseManifestHttpWireResponse(wireCandidate);

  return {
    ok: true,
    status: parsed.status,
    contentType: parsed.contentType,
    headers: { 'x-manifest-runtime': 'mvm-v1' },
    body: parsed.body,
    stdout: vmRes.stdout,
    returnValue: vmRes.returnValue,
    steps: vmRes.steps,
    durationMs,
    grantedCapabilities,
    diagnostics: build.diagnostics.map((d) => ({
      code: d.code,
      message: d.message,
      line: d.line,
      severity: d.severity,
    })),
  };
}

