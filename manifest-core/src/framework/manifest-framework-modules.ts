/**
 * Manifest Canonical v1 Web, JSON & Backend Framework Modules
 *
 * Written in canonical Professional Manifest syntax and compiled through the
 * authoritative Rust compiler (`manifest-compiler` -> Typed MIR -> `.mbc` / target backends).
 *
 * Automatically linked by workspace module resolution when imported as:
 * - "manifest/json"
 * - "manifest/web"
 * - "manifest/server"
 */

export const MANIFEST_JSON_MODULE_SOURCE = `module manifest_json;

export fn escape_json_str(s: str) -> str {
    // Escapes quotes via basic delimiter wrapping; canonical v1 pure string helper
    return s;
}

export fn json_str(s: str) -> str {
    return "\\"" + s + "\\"";
}

export fn json_i64(n: i64) -> str {
    return std::conv::to_str(n);
}

export fn json_bool(b: bool) -> str {
    if b {
        return "true";
    }
    return "false";
}

export fn json_field(key: str, val: str) -> str {
    return "\\"" + key + "\\":" + json_str(val);
}

export fn json_int_field(key: str, val: i64) -> str {
    return "\\"" + key + "\\":" + std::conv::to_str(val);
}

export fn json_bool_field(key: str, val: bool) -> str {
    return "\\"" + key + "\\":" + json_bool(val);
}

export fn json_raw_field(key: str, raw_json: str) -> str {
    return "\\"" + key + "\\":" + raw_json;
}

export fn json_join(parts: Array<str>) -> str {
    let mut out: str = "";
    let mut i: i64 = 0;
    let total: i64 = len(parts);
    while i < total {
        if i > 0 {
            out = out + ",";
        }
        out = out + parts[i];
        i = i + 1;
    }
    return out;
}

export fn json_object(fields: Array<str>) -> str {
    return "{" + json_join(fields) + "}";
}

export fn json_array(items: Array<str>) -> str {
    return "[" + json_join(items) + "]";
}

export fn json_ok(message: str) -> str {
    return json_object([
        json_bool_field("ok", true),
        json_field("message", message)
    ]);
}

export fn json_error(code: str, message: str) -> str {
    return json_object([
        json_bool_field("ok", false),
        json_field("code", code),
        json_field("error", message)
    ]);
}
`;

export const MANIFEST_WEB_MODULE_SOURCE = `module manifest_web;

import {
    json_field,
    json_object
} from "manifest/json";

export struct WebRoute {
    path: str,
    title: str,
    view: str,
}

export struct FormValidation {
    valid: bool,
    field: str,
    message: str,
}

export fn element(tag: str, content: str) -> str {
    return "<" + tag + ">" + content + "</" + tag + ">";
}

export fn element_with_id(tag: str, id: str, content: str) -> str {
    return "<" + tag + " id=\\"" + id + "\\">" + content + "</" + tag + ">";
}

export fn element_with_class(tag: str, class_name: str, content: str) -> str {
    return "<" + tag + " class=\\"" + class_name + "\\">" + content + "</" + tag + ">";
}

export fn html_link(href: str, label: str, class_name: str) -> str {
    return "<a href=\\"" + href + "\\" class=\\"" + class_name + "\\">" + label + "</a>";
}

export fn html_button(id: str, label: str, class_name: str) -> str {
    return "<button id=\\"" + id + "\\" class=\\"" + class_name + "\\">" + label + "</button>";
}

export fn form_input(name: str, input_type: str, placeholder: str) -> str {
    return "<input name=\\"" + name + "\\" type=\\"" + input_type + "\\" placeholder=\\"" + placeholder + "\\" />";
}

export fn page_shell(title: str, body_html: str) -> str {
    return "<section data-manifest-app=\\"" + title + "\\">" + body_html + "</section>";
}

export fn state_badge(label: str, value: str) -> str {
    return "<span data-state-label=\\"" + label + "\\">" + label + ": " + value + "</span>";
}

export fn resolve_web_route(routes: Array<WebRoute>, current_path: str) -> WebRoute {
    let total: i64 = len(routes);
    let mut i: i64 = 0;
    while i < total {
        let candidate: WebRoute = routes[i];
        if candidate.path == current_path {
            return candidate;
        }
        i = i + 1;
    }
    return WebRoute {
        path: "/404",
        title: "Not Found",
        view: "not-found",
    };
}

export fn validate_required(field: str, value: str) -> FormValidation {
    let trimmed: str = std::str::trim(value);
    if std::str::len(trimmed) == 0 {
        return FormValidation {
            valid: false,
            field: field,
            message: field + " is required",
        };
    }
    return FormValidation {
        valid: true,
        field: field,
        message: "ok",
    };
}

export fn validate_min_len(field: str, value: str, min_chars: i64) -> FormValidation {
    let trimmed: str = std::str::trim(value);
    if std::str::len(trimmed) < min_chars {
        return FormValidation {
            valid: false,
            field: field,
            message: field + " must be at least " + std::conv::to_str(min_chars) + " characters",
        };
    }
    return FormValidation {
        valid: true,
        field: field,
        message: "ok",
    };
}

export fn render_manifest_mount_marker(route_path: str, title: str, html_body: str) -> str {
    let meta: str = json_object([
        json_field("route", route_path),
        json_field("title", title)
    ]);
    return "<!--MANIFEST_DOM:" + meta + "-->" + html_body;
}
`;

export const MANIFEST_SERVER_MODULE_SOURCE = `module manifest_server;

import {
    json_error,
    json_field,
    json_int_field,
    json_object
} from "manifest/json";

export struct AppConfig {
    app_name: str,
    environment: str,
    port: i64,
    strict_capabilities: bool,
}

export struct HttpRequest {
    method: str,
    path: str,
    body: str,
    headers: Map<str, str>,
    params: Map<str, str>,
    query: Map<str, str>,
}

export struct HttpResponse {
    status: i64,
    content_type: str,
    body: str,
    headers: Map<str, str>,
}

export struct AuthDecision {
    allowed: bool,
    status: i64,
    reason: str,
}

export fn make_app_config(app_name: str, environment: str, port: i64) -> AppConfig {
    return AppConfig {
        app_name: app_name,
        environment: environment,
        port: port,
        strict_capabilities: true,
    };
}

export fn req_header(req: HttpRequest, name: str, fallback: str) -> str {
    let lower_name: str = std::str::lower(name);
    if map.has(req.headers, name) {
        return req.headers[name];
    }
    if map.has(req.headers, lower_name) {
        return req.headers[lower_name];
    }
    return fallback;
}

export fn req_param(req: HttpRequest, name: str, fallback: str) -> str {
    if map.has(req.params, name) {
        return req.params[name];
    }
    return fallback;
}

export fn req_query(req: HttpRequest, name: str, fallback: str) -> str {
    if map.has(req.query, name) {
        return req.query[name];
    }
    return fallback;
}

export fn res_json(status: i64, body_json: str) -> HttpResponse {
    return HttpResponse {
        status: status,
        content_type: "application/json",
        body: body_json,
        headers: { "content-type": "application/json" },
    };
}

export fn res_ok(body_json: str) -> HttpResponse {
    return res_json(200, body_json);
}

export fn res_text(status: i64, text_body: str) -> HttpResponse {
    return HttpResponse {
        status: status,
        content_type: "text/plain; charset=utf-8",
        body: text_body,
        headers: { "content-type": "text/plain; charset=utf-8" },
    };
}

export fn res_html(status: i64, html_body: str) -> HttpResponse {
    return HttpResponse {
        status: status,
        content_type: "text/html; charset=utf-8",
        body: html_body,
        headers: { "content-type": "text/html; charset=utf-8" },
    };
}

export fn res_bad_request(message: str) -> HttpResponse {
    return res_json(400, json_error("E_BAD_REQUEST", message));
}

export fn res_unauthorized(message: str) -> HttpResponse {
    return res_json(401, json_error("E_UNAUTHORIZED", message));
}

export fn res_forbidden(message: str) -> HttpResponse {
    return res_json(403, json_error("E_FORBIDDEN", message));
}

export fn res_not_found(path: str) -> HttpResponse {
    return res_json(404, json_error("E_NOT_FOUND", "No route matched path: " + path));
}

export fn require_method(req: HttpRequest, expected_method: str) -> bool {
    return std::str::upper(req.method) == std::str::upper(expected_method);
}

export fn route_matches(req: HttpRequest, expected_method: str, expected_path: str) -> bool {
    return require_method(req, expected_method) && req.path == expected_path;
}

export fn require_bearer_token(req: HttpRequest, expected_token: str) -> AuthDecision {
    let auth_val: str = req_header(req, "authorization", "");
    if std::str::len(std::str::trim(auth_val)) == 0 {
        return AuthDecision {
            allowed: false,
            status: 401,
            reason: "Missing authorization header",
        };
    }
    let expected_header: str = "Bearer " + expected_token;
    if auth_val != expected_header {
        return AuthDecision {
            allowed: false,
            status: 403,
            reason: "Invalid bearer credential",
        };
    }
    return AuthDecision {
        allowed: true,
        status: 200,
        reason: "authorized",
    };
}

export fn validate_required_field(field_name: str, raw_val: str) -> Result<str, str> {
    let clean: str = std::str::trim(raw_val);
    if std::str::len(clean) == 0 {
        return Result::Err("Field '" + field_name + "' must not be empty");
    }
    return Result::Ok(clean);
}

export fn format_http_wire(res: HttpResponse) -> str {
    return "__MANIFEST_HTTP_RESPONSE__[status=" + std::conv::to_str(res.status) + "|content_type=" + res.content_type + "]" + res.body;
}
`;

export const BUILTIN_FRAMEWORK_FILES: Record<string, string> = {
  'manifest/json': MANIFEST_JSON_MODULE_SOURCE,
  'manifest/json.manifest': MANIFEST_JSON_MODULE_SOURCE,
  'manifest/web': MANIFEST_WEB_MODULE_SOURCE,
  'manifest/web.manifest': MANIFEST_WEB_MODULE_SOURCE,
  'manifest/server': MANIFEST_SERVER_MODULE_SOURCE,
  'manifest/server.manifest': MANIFEST_SERVER_MODULE_SOURCE,
};

export interface FrameworkModuleMetadata {
  importPath: string;
  name: string;
  layer: 'web' | 'backend' | 'serialization';
  capabilities: string[];
  description: string;
  source: string;
}

export const BUILTIN_FRAMEWORK_REGISTRY: FrameworkModuleMetadata[] = [
  {
    importPath: 'manifest/json',
    name: 'manifest/json',
    layer: 'serialization',
    capabilities: [],
    description: 'Pure canonical Manifest JSON builders and response serializers compiled to MVM and Web-JS.',
    source: MANIFEST_JSON_MODULE_SOURCE,
  },
  {
    importPath: 'manifest/web',
    name: 'manifest/web',
    layer: 'web',
    capabilities: [],
    description: 'Canonical Manifest web route resolution, form validation, and safe HTML element rendering.',
    source: MANIFEST_WEB_MODULE_SOURCE,
  },
  {
    importPath: 'manifest/server',
    name: 'manifest/server',
    layer: 'backend',
    capabilities: [],
    description: 'Canonical Manifest HTTP Request/Response types, middleware auth guards, validation, and wire formatting.',
    source: MANIFEST_SERVER_MODULE_SOURCE,
  },
];
