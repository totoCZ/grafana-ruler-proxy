#!/usr/bin/env bun
// grafana-ruler-proxy — TypeScript / Bun edition
//
// ENV VARS:
//   PORT           (default: 8080)
//   PROMETHEUS_URL e.g. http://prometheus:9090  (required)
//   RULES_DIR      directory for per-namespace rule files (default: /rules)
//                  each namespace maps to {RULES_DIR}/{namespace}.yml

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

// ── Types ─────────────────────────────────────────────────────────────────────

interface RuleGroup {
  name: string;
  rules?: unknown[];
  [key: string]: unknown;
}

interface RuleFileDoc {
  groups?: RuleGroup[];
}

interface PrometheusRuleGroup {
  file?: string;
  [key: string]: unknown;
}

interface PrometheusRulesResponse {
  status?: string;
  data?: {
    groups?: PrometheusRuleGroup[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface BuildinfoResponse {
  status?: string;
  data?: {
    features?: Record<string, string>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

// ── Config ────────────────────────────────────────────────────────────────────

const PORT: number = parseInt(process.env.PORT || "8080", 10);
const PROMETHEUS_URL: string | undefined = process.env.PROMETHEUS_URL;
const RULES_DIR: string = process.env.RULES_DIR || "/rules";
const DEBUG: boolean = process.env.DEBUG === "1" || process.argv.includes("--debug");

const dbg: (...args: unknown[]) => void = DEBUG ? console.log : () => {};

if (!PROMETHEUS_URL) throw new Error("PROMETHEUS_URL is required");
const UPSTREAM = new URL(PROMETHEUS_URL);
const UPSTREAM_LIB = UPSTREAM.protocol === "https:" ? https : http;
const UPSTREAM_PORT = UPSTREAM.port || (UPSTREAM.protocol === "https:" ? 443 : 80);

// ── Namespace ↔ file helpers ──────────────────────────────────────────────────

function namespaceFile(namespace: string): string {
  // Sanitize to safe filename; prevent path traversal
  const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(RULES_DIR, `${safe}.yml`);
}

function isRuleGroup(value: unknown): value is RuleGroup {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    (value as { name: string }).name.length > 0
  );
}

function parseRuleFile(raw: string): RuleGroup[] {
  const doc: unknown = YAML.parse(raw);
  if (typeof doc !== "object" || doc === null) return [];
  const groups = (doc as RuleFileDoc).groups;
  return Array.isArray(groups) ? groups.filter(isRuleGroup) : [];
}

function readGroups(namespace: string): RuleGroup[] {
  const file = namespaceFile(namespace);
  if (!fs.existsSync(file)) return [];
  return parseRuleFile(fs.readFileSync(file, "utf8"));
}

function writeGroups(namespace: string, groups: RuleGroup[]): void {
  if (!fs.existsSync(RULES_DIR)) fs.mkdirSync(RULES_DIR, { recursive: true });
  const file = namespaceFile(namespace);
  if (groups.length === 0) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } else {
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, YAML.stringify({ groups }), "utf8");
    fs.renameSync(tmp, file);
  }
}

function readAllNamespaces(): Record<string, RuleGroup[]> {
  if (!fs.existsSync(RULES_DIR)) return {};
  const result: Record<string, RuleGroup[]> = {};
  for (const f of fs.readdirSync(RULES_DIR)) {
    if (!f.endsWith(".yml")) continue;
    const ns = f.slice(0, -4);
    const groups = parseRuleFile(fs.readFileSync(path.join(RULES_DIR, f), "utf8"));
    if (groups.length > 0) result[ns] = groups;
  }
  return result;
}

// ── Prometheus reload ─────────────────────────────────────────────────────────

function reloadPrometheus(): void {
  const url = new URL("/-/reload", UPSTREAM);
  const req = UPSTREAM_LIB.request(url, { method: "POST" }, (res) => {
    res.resume();
    console.log(`[reload] Prometheus responded ${res.statusCode}`);
  });
  req.on("error", (e: Error) => console.error("[reload] failed:", e.message));
  req.end();
}

// ── Request helpers ───────────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer | string) => {
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  contentType = "application/json",
): void {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": contentType });
  res.end(payload);
}

// ── Ruler API handlers ────────────────────────────────────────────────────────

// GET /config/v1/rules
function handleListNamespaces(_req: IncomingMessage, res: ServerResponse): void {
  const result = readAllNamespaces();
  const payload = YAML.stringify(result);
  dbg(`[ruler] LIST namespaces → 200, body:\n${payload}`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace
function handleListGroups(_req: IncomingMessage, res: ServerResponse, namespace: string): void {
  const groups: RuleGroup[] = readGroups(namespace).map((g) => ({ rules: [], ...g }));
  const payload = YAML.stringify({ groups });
  dbg(`[ruler] LIST groups ns=${namespace} → 200 (${groups.length} groups)`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace/:groupName
function handleGetGroup(
  _req: IncomingMessage,
  res: ServerResponse,
  namespace: string,
  groupName: string,
): void {
  const group: RuleGroup =
    readGroups(namespace).find((g) => g.name === groupName) ?? { name: groupName, rules: [] };
  const payload = YAML.stringify(group);
  dbg(`[ruler] GET group ns=${namespace} group=${groupName}`);
  send(res, 200, payload, "text/yaml");
}

// POST /config/v1/rules/:namespace
async function handleSetGroup(
  req: IncomingMessage,
  res: ServerResponse,
  namespace: string,
): Promise<void> {
  const body = await readBody(req);
  dbg(`[ruler] SET group ns=${namespace} body:\n${body}`);
  const incoming: unknown = YAML.parse(body);
  if (!isRuleGroup(incoming)) return send(res, 400, { error: "missing group name" });

  const groups = readGroups(namespace);
  const idx = groups.findIndex((g) => g.name === incoming.name);
  if (idx >= 0) groups[idx] = incoming;
  else groups.push(incoming);
  writeGroups(namespace, groups);

  reloadPrometheus();
  dbg(`[ruler] SET group ns=${namespace} group=${incoming.name} → 202`);
  send(res, 202, {});
}

// DELETE /config/v1/rules/:namespace/:groupName
function handleDeleteGroup(
  _req: IncomingMessage,
  res: ServerResponse,
  namespace: string,
  groupName: string,
): void {
  dbg(`[ruler] DELETE group ns=${namespace} group=${groupName}`);
  const groups = readGroups(namespace).filter((g) => g.name !== groupName);
  writeGroups(namespace, groups);
  reloadPrometheus();
  send(res, 202, {});
}

// DELETE /config/v1/rules/:namespace
function handleDeleteNamespace(_req: IncomingMessage, res: ServerResponse, namespace: string): void {
  dbg(`[ruler] DELETE namespace ns=${namespace}`);
  writeGroups(namespace, []);
  reloadPrometheus();
  send(res, 202, {});
}

// ── Proxy + upstream response patches ────────────────────────────────────────

function proxyRequest(req: IncomingMessage, res: ServerResponse): void {
  const headers = { ...req.headers, host: UPSTREAM.host };
  const proxyReq = UPSTREAM_LIB.request(
    {
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM_PORT,
      method: req.method,
      path: req.url,
      headers,
    },
    (proxyRes) => {
      dbg(`[proxy] upstream ${proxyRes.statusCode} ← ${req.method} ${req.url}`);
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", (err: Error) => {
    console.error(`[proxy] error for ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) send(res, 502, { error: "upstream error" });
    else res.destroy();
  });

  req.on("aborted", () => proxyReq.destroy());
  req.pipe(proxyReq);
}

// Rewrite the `file` field in /api/v1/rules groups from filesystem paths
// (e.g. /rules/prometheus.yml) to bare namespace names (e.g. prometheus),
// so Grafana can reconcile ruler config namespaces with evaluation results.
function patchRulesResponse(_req: IncomingMessage, res: ServerResponse): void {
  const url = new URL("/api/v1/rules", UPSTREAM);
  UPSTREAM_LIB.get(url, (upstream) => {
    readBody(upstream)
      .then((raw) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return send(res, 200, raw, "application/json");
        }
        const json =
          typeof parsed === "object" && parsed !== null
            ? (parsed as PrometheusRulesResponse)
            : undefined;
        const groups = json?.data?.groups;
        if (Array.isArray(groups)) {
          const prefix = `${RULES_DIR}/`;
          for (const g of groups) {
            if (typeof g.file === "string" && g.file.startsWith(prefix) && g.file.endsWith(".yml")) {
              g.file = g.file.slice(prefix.length, -4);
            }
          }
        }
        dbg(`[rules] patched ${Array.isArray(groups) ? groups.length : 0} groups`);
        send(res, upstream.statusCode ?? 200, json ?? raw);
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[rules] read error:", msg);
        send(res, 502, { error: "upstream error" });
      });
  }).on("error", (e: Error) => {
    console.error("[rules] upstream error:", e.message);
    send(res, 502, { error: "upstream error" });
  });
}

function fallbackBuildinfo(): BuildinfoResponse {
  return {
    status: "success",
    data: { features: { ruler_config_api: "true", alertmanager_config_api: "false" } },
  };
}

// Patch buildinfo to advertise ruler support so Grafana shows the edit UI.
function patchBuildinfo(_req: IncomingMessage, res: ServerResponse): void {
  const url = new URL("/api/v1/status/buildinfo", UPSTREAM);
  UPSTREAM_LIB.get(url, (upstream) => {
    readBody(upstream)
      .then((raw) => {
        let json: BuildinfoResponse;
        try {
          const parsed: unknown = JSON.parse(raw);
          json =
            typeof parsed === "object" && parsed !== null
              ? (parsed as BuildinfoResponse)
              : { status: "success" };
        } catch {
          json = { status: "success" };
        }
        const data = json.data ?? {};
        const features = data.features ?? {};
        features.ruler_config_api = "true";
        features.alertmanager_config_api = "false";
        data.features = features;
        json.data = data;
        send(res, 200, json);
      })
      .catch(() => send(res, 200, fallbackBuildinfo()));
  }).on("error", () => send(res, 200, fallbackBuildinfo()));
}

// ── Router ────────────────────────────────────────────────────────────────────

const RULER_RE = /^\/config\/v1\/rules(\/([^/?]*)(?:\/([^/?]*))?)?(?:\?.*)?$/;

const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const method = req.method ?? "GET";
  const url = req.url ?? "/";
  const pathname = url.split("?")[0] ?? "/";

  dbg(`[req] ${method} ${url}`);

  if (method === "GET" && pathname === "/api/v1/status/buildinfo") {
    return patchBuildinfo(req, res);
  }

  if (method === "GET" && pathname === "/api/v1/rules") {
    return patchRulesResponse(req, res);
  }

  const m = url.match(RULER_RE);
  if (m) {
    let namespace: string | undefined;
    let groupName: string | undefined;
    try {
      namespace = m[2] ? decodeURIComponent(m[2]) : undefined;
      groupName = m[3] ? decodeURIComponent(m[3]) : undefined;
    } catch {
      return send(res, 400, { error: "malformed path encoding" });
    }
    dbg(`[ruler] matched: namespace=${namespace} group=${groupName}`);
    try {
      if (method === "GET" && !namespace) return handleListNamespaces(req, res);
      if (method === "GET" && namespace && !groupName) return handleListGroups(req, res, namespace);
      if (method === "GET" && namespace && groupName) {
        return handleGetGroup(req, res, namespace, groupName);
      }
      if (method === "POST" && namespace && !groupName) {
        return await handleSetGroup(req, res, namespace);
      }
      if (method === "DELETE" && namespace && groupName) {
        return handleDeleteGroup(req, res, namespace, groupName);
      }
      if (method === "DELETE" && namespace && !groupName) {
        return handleDeleteNamespace(req, res, namespace);
      }
    } catch (err: unknown) {
      console.error("[ruler]", err);
      const message = err instanceof Error ? err.message : String(err);
      return send(res, 500, { error: message });
    }
  }

  dbg(`[proxy] forwarding ${method} ${url} → ${PROMETHEUS_URL}`);
  proxyRequest(req, res);
});

server.listen(PORT, () => {
  console.log(`grafana-ruler-proxy listening on :${PORT}`);
  console.log(`  → Prometheus:  ${PROMETHEUS_URL}`);
  console.log(`  → Rules dir:   ${RULES_DIR}`);
});
