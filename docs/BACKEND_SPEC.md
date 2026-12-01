# Manifest Backend & HTTP Runtime Specification (Stage 10)

**Core Implementation:**
- Canonical Backend Standard Module: `manifest/server` + `manifest/json` (`manifest-core/src/framework/manifest-framework-modules.ts`)
- HTTP Server & Rust MVM Request Adapter: `manifest-core/src/backend/manifest-server.ts` (`ManifestHttpServer`, `executeManifestBackendRequest`)
- CLI Server Command: `manifest-core/src/cli.ts` (`manifest serve`)
- Studio Bounded Backend Proxy: `server.ts` (`POST /api/backend/run`)

---

## 1. Canonical Manifest Backend Handler Model (`manifest/server`)

Backend handlers are standard Manifest v1 modules (not a separate DSL) that compile through the authoritative Rust compiler (`manifest-compiler` -> `.mbc`) and execute inside the `#![forbid(unsafe_code)]` Rust MVM:

```manifest
module rest_api_service;
requires console, crypto;
denies net;

import { HttpResponse, validate_required_field, res_ok, format_http_wire } from "manifest/server";
import { json_field, json_object } from "manifest/json";
```

- `format_http_wire(res)` encodes status, `content_type`, and serialized body over bounded MVM stdout (`__MANIFEST_HTTP_RESPONSE__[status=...|content_type=...]<body>`), decoded cleanly by `parseManifestHttpWireResponse()`.
- Request metadata (`__manifest_req/json.json`, `method.txt`, `path.txt`, `body.txt`) is injected via read-only virtual files when `fs.read` is permitted or passed directly to compiled handlers.

---

## 2. Capability & Host Separation Policy

1. **Least-Privilege Execution (`executeManifestBackendRequest`)**:
   - Inspects the `.mbc` container's `requires` and `denies` tables via `decodeMbcContainer()`.
   - If the module declares `requires <cap>` that is absent from host `allowedCapabilities` (or overlapped by `denies`), execution halts before entering MVM and returns HTTP `403` (`E_HOST_CAPABILITY_DENIED`).
2. **Browser Preview vs Backend Execution Separation**:
   - **Browser Preview** executes inside `<iframe sandbox="allow-scripts">` with zero server host access.
   - **CLI Local Server** (`manifest serve <file.manifest> [--port 4000] [--host 127.0.0.1] [--allow console,net,crypto]`) binds a real OS TCP socket via `ManifestHttpServer` (requiring `net` in `--allow`), routes matching/wildcard requests through `registerCompiledManifestRoute('ANY', '/*', ...)`, and drains connections cleanly on `SIGINT`/`SIGTERM`.
   - **Studio Backend Endpoint** (`POST /api/backend/run`) enforces a strict capability ceiling (`['console', 'crypto', 'fs.read']`), 200 KB source limits, relative path validation on helper modules, 200k MVM step caps, and a 5s execution timeout—never exposing host environment secrets or host filesystem access.

---

## 3. `ManifestHttpServer` Core Controls

- Real Node `http.Server` socket binding (`127.0.0.1` / `0.0.0.0`, dynamic port `0` supported).
- Methods: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, `HEAD`, and `ANY` / wildcard `'/*'` compiled Manifest routes.
- Composable middleware pipeline, configurable `maxBodySizeBytes` (default 1 MB -> HTTP `413`), request timeout guards (HTTP `504`), malformed JSON detection (`400`), and graceful connection draining (`stop(gracePeriodMs)` -> HTTP `503` for new requests while active requests finish).
- `DatabaseDriver` / `UnavailableDatabaseAdapter` report missing SQL drivers honestly without fabricating synthetic database responses.
