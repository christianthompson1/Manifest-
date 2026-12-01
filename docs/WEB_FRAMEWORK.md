# Manifest Web Application Framework & Polyglot Interop (Stage 10)

**Core Modules:**
- Canonical Manifest standard modules: `manifest/web`, `manifest/json` (`manifest-core/src/framework/manifest-framework-modules.ts`)
- Host DOM & Sanitization Bridge: `manifest-core/src/web/manifest-web.ts`
- Polyglot Studio Bundler: `src/studio/execution/static-web-execution-provider.ts`
- Foreign Library Interop & Escape Hatches: `manifest-core/src/interop/foreign-interop.ts`

---

## 1. Canonical Manifest Web Modules (`manifest/web` & `manifest/json`)

Web-capable Manifest programs are written in canonical v1 syntax (Beginner or Professional profile) and compiled through the authoritative Rust compiler (`manifest-compiler` -> Typed MIR -> `.mbc` or `web-js`):

```manifest
module app_web;
requires console;

import { WebRoute, resolve_web_route, page_shell, render_manifest_mount_marker } from "manifest/web";
import { json_field, json_object } from "manifest/json";
```

When executed in the browser preview or `web-js` harness:
- Programs emitting `<!--MANIFEST_DOM:{"route":"...","title":"..."}--><html>...` mount cleanly into `#manifest-root` via `mountCompiledManifestOutput()`.
- Mounted HTML passes through `sanitizeRenderedHtmlFragment()`, which strips active tags (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<meta>`, `<base>`, `<svg>`, `<math>`), inline `on*` event attributes, and `javascript:`/`vbscript:`/`data:text/html` URIs before insertion via `DOMParser`.

---

## 2. Polyglot Web Workspaces (HTML + CSS + Tailwind + JS/TS + WASM + Manifest)

Manifest Studio's `StaticWebExecutionProvider` supports mixed-technology web workspaces anchored by an HTML entry file (`index.html`):
- `<script type="application/manifest" src="...">`: Compiled through the Rust compiler + `web-js` backend and executed safely inside the preview sandbox.
- `<script src="*.ts">`: Transpiled on-demand via `/api/web/transpile-ts` (in Studio) or in-process `esbuild` (in Node/CLI verification). Standalone `.ts` files outside HTML workspaces remain explicitly non-executable.
- Tailwind CSS (`@import "tailwindcss"` or utility classes): Automatically receives an offline core utility stylesheet (`OFFLINE_TAILWIND_CORE_CSS`) in Studio sandbox previews without external CDN network access.
- `.wasm` binaries in the workspace: Exposed to preview scripts via `window.__manifestLoadWasm(path, imports)`.

---

## 3. Foreign Library Interoperability & Explicit Escape Hatches

Foreign code and libraries are classified into six explicit interop tiers (`AUTHORITATIVE_FOREIGN_INTEGRATIONS`), each declaring its import mechanism, type conversion, memory ownership, error propagation, required capabilities, resource limits, sandbox model, integrity check, and offline availability:

1. `browser-js` (e.g. Lucide SVG adapter, Tailwind CSS utilities)
2. `nodejs-pkg` (e.g. server/CLI `esbuild` TypeScript transpiler)
3. `native-ffi` (host `rustc` compilation via CLI `--target native`)
4. `wasm-module` (isolated W3C `WebAssembly.Memory` instances with page limits)
5. `http-rpc` (capability-gated server proxies such as `/api/solana/rpc`)
6. `external-runtime` (fail-closed subprocess boundaries in CLI/server mode; unavailable in browser sandbox)

All escape hatches require an explicit `EscapeHatchContract` (`validateEscapeHatchContract` / `executeEscapeHatch`) with `inheritsManifestGuarantees: false`—external code never silently inherits Manifest static type checking or MVM determinism.

---

## 4. Browser Preview Security Boundary

- Studio previews run inside `<iframe sandbox="allow-scripts">` with zero direct access to the parent Studio DOM or server credentials.
- `PreviewPanel` validates `event.source === iframeRef.current?.contentWindow`, payload size limits (`<= 128 KB`), and explicit message types (`preview-console`, `manifest-output`, `manifest-state`, `manifest-event`, `manifest-playground-compile`).
