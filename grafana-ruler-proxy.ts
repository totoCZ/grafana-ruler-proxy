#!/usr/bin/env bun
// grafana-ruler-proxy — Native Bun edition (Bun.serve, fetch, Bun.file, Bun.write, Bun.YAML)
//
// ENV VARS:
//   PORT                     (default: 8080)
//   PROMETHEUS_URL           e.g. http://prometheus:9090  (required)
//   RULES_DIR                directory for per-namespace rule files (default: /rules)
//                            each namespace maps to {RULES_DIR}/{namespace}.yml
//   ALERTMANAGER_URL         e.g. http://alertmanager:9093  (optional; enables AM API)
//   ALERTMANAGER_CONFIG_PATH path to alertmanager.yml (default: /alertmanager/alertmanager.yml
//                            when ALERTMANAGER_URL is set)
//   DEBUG                    set to 1 or pass --debug for verbose request logging

import { rename } from "node:fs/promises";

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

interface UpstreamTarget {
  url: URL;
  basePath: string;
  label: string;
}

interface AlertmanagerTarget extends UpstreamTarget {
  configPath: string;
}

// ── Config ────────────────────────────────────────────────────────────────────

const PORT: number = parseInt(process.env.PORT || "8080", 10);
const PROMETHEUS_URL: string | undefined = process.env.PROMETHEUS_URL;
const RULES_DIR: string = (process.env.RULES_DIR || "/rules").replace(/\/+$/, "") || "/";
const ALERTMANAGER_URL: string | undefined = process.env.ALERTMANAGER_URL;
const ALERTMANAGER_CONFIG_PATH: string | undefined = process.env.ALERTMANAGER_CONFIG_PATH;
const DEBUG: boolean = process.env.DEBUG === "1" || process.argv.includes("--debug");

const dbg: (...args: unknown[]) => void = DEBUG ? console.log : () => {};

function makeUpstream(rawUrl: string, label: string): UpstreamTarget {
  const url = new URL(rawUrl);
  return {
    url,
    basePath: url.pathname.replace(/\/+$/, ""),
    label,
  };
}

if (!PROMETHEUS_URL) throw new Error("PROMETHEUS_URL is required");
if (!ALERTMANAGER_URL && ALERTMANAGER_CONFIG_PATH) {
  throw new Error("ALERTMANAGER_URL is required when ALERTMANAGER_CONFIG_PATH is set");
}

const PROMETHEUS: UpstreamTarget = makeUpstream(PROMETHEUS_URL, "Prometheus");
const ALERTMANAGER: AlertmanagerTarget | undefined = ALERTMANAGER_URL
  ? {
      ...makeUpstream(ALERTMANAGER_URL, "Alertmanager"),
      configPath: ALERTMANAGER_CONFIG_PATH || "/alertmanager/alertmanager.yml",
    }
  : undefined;

const YAML_GLOB = new Bun.Glob("*.yml");

// ── YAML & Response helpers ───────────────────────────────────────────────────

function stringifyYaml(value: unknown): string {
  const out = Bun.YAML.stringify(value, null, 2);
  return out.endsWith("\n") ? out : `${out}\n`;
}

function yamlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/yaml" },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Namespace ↔ file helpers ──────────────────────────────────────────────────

function namespaceFile(namespace: string): string {
  // Sanitize to safe filename; prevent path traversal
  const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${RULES_DIR}/${safe}.yml`;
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
  const doc: unknown = Bun.YAML.parse(raw);
  if (typeof doc !== "object" || doc === null) return [];
  const groups = (doc as RuleFileDoc).groups;
  return Array.isArray(groups) ? groups.filter(isRuleGroup) : [];
}

async function readGroups(namespace: string): Promise<RuleGroup[]> {
  const file = Bun.file(namespaceFile(namespace));
  if (!(await file.exists())) return [];
  return parseRuleFile(await file.text());
}

async function writeGroups(namespace: string, groups: RuleGroup[]): Promise<void> {
  const filePath = namespaceFile(namespace);
  const file = Bun.file(filePath);
  if (groups.length === 0) {
    if (await file.exists()) await file.delete();
  } else {
    const tmp = `${filePath}.tmp.${process.pid}`;
    await Bun.write(tmp, stringifyYaml({ groups }));
    await rename(tmp, filePath);
  }
}

async function readAllNamespaces(): Promise<Record<string, RuleGroup[]>> {
  const files: string[] = [];
  try {
    for await (const f of YAML_GLOB.scan({ cwd: RULES_DIR })) {
      files.push(f);
    }
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === "ENOENT") return {};
    throw err;
  }

  const entries = await Promise.all(
    files.map(async (f): Promise<[string, RuleGroup[]]> => {
      const ns = f.slice(0, -4);
      const groups = parseRuleFile(await Bun.file(`${RULES_DIR}/${f}`).text());
      return [ns, groups];
    }),
  );

  const result: Record<string, RuleGroup[]> = {};
  for (const [ns, groups] of entries) {
    if (groups.length > 0) result[ns] = groups;
  }
  return result;
}

// ── Alertmanager config file helpers ──────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readAlertmanagerConfig(filePath: string): Promise<string> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return stringifyYaml({});
  const raw = await file.text();
  if (raw.trim().length === 0) return stringifyYaml({});
  const parsed: unknown = Bun.YAML.parse(raw);
  return parsed === null || parsed === undefined ? stringifyYaml({}) : raw;
}

async function writeAlertmanagerConfig(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.tmp.${process.pid}`;
  await Bun.write(tmp, content);
  await rename(tmp, filePath);
}

// ── Upstream helpers ──────────────────────────────────────────────────────────

function buildUpstreamUrl(target: UpstreamTarget, pathname: string, search: string): string {
  const suffix = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${target.url.origin}${target.basePath}${suffix}${search}`;
}

function reloadUpstream(target: UpstreamTarget): void {
  const url = buildUpstreamUrl(target, "/-/reload", "");
  fetch(url, { method: "POST" })
    .then((res) => {
      console.log(`[reload] ${target.label} responded ${res.status}`);
      return res.body?.cancel();
    })
    .catch((e: unknown) => console.error(`[reload] ${target.label} failed:`, errorMessage(e)));
}

// ── Ruler API handlers ────────────────────────────────────────────────────────

// GET /config/v1/rules
async function handleListNamespaces(): Promise<Response> {
  const result = await readAllNamespaces();
  const payload = stringifyYaml(result);
  dbg(`[ruler] LIST namespaces → 200, body:\n${payload}`);
  return yamlResponse(payload, 200);
}

// GET /config/v1/rules/:namespace
async function handleListGroups(namespace: string): Promise<Response> {
  const groups: RuleGroup[] = (await readGroups(namespace)).map((g) => ({ rules: [], ...g }));
  const payload = stringifyYaml({ groups });
  dbg(`[ruler] LIST groups ns=${namespace} → 200 (${groups.length} groups)`);
  return yamlResponse(payload, 200);
}

// GET /config/v1/rules/:namespace/:groupName
async function handleGetGroup(namespace: string, groupName: string): Promise<Response> {
  const group: RuleGroup =
    (await readGroups(namespace)).find((g) => g.name === groupName) ?? {
      name: groupName,
      rules: [],
    };
  const payload = stringifyYaml(group);
  dbg(`[ruler] GET group ns=${namespace} group=${groupName}`);
  return yamlResponse(payload, 200);
}

// POST /config/v1/rules/:namespace
async function handleSetGroup(req: Request, namespace: string): Promise<Response> {
  const body = await req.text();
  dbg(`[ruler] SET group ns=${namespace} body:\n${body}`);
  const incoming: unknown = Bun.YAML.parse(body);
  if (!isRuleGroup(incoming)) return jsonResponse({ error: "missing group name" }, 400);

  const groups = await readGroups(namespace);
  const idx = groups.findIndex((g) => g.name === incoming.name);
  if (idx >= 0) groups[idx] = incoming;
  else groups.push(incoming);
  await writeGroups(namespace, groups);

  reloadUpstream(PROMETHEUS);
  dbg(`[ruler] SET group ns=${namespace} group=${incoming.name} → 202`);
  return jsonResponse({}, 202);
}

// DELETE /config/v1/rules/:namespace/:groupName
async function handleDeleteGroup(namespace: string, groupName: string): Promise<Response> {
  dbg(`[ruler] DELETE group ns=${namespace} group=${groupName}`);
  const groups = (await readGroups(namespace)).filter((g) => g.name !== groupName);
  await writeGroups(namespace, groups);
  reloadUpstream(PROMETHEUS);
  return jsonResponse({}, 202);
}

// DELETE /config/v1/rules/:namespace
async function handleDeleteNamespace(namespace: string): Promise<Response> {
  dbg(`[ruler] DELETE namespace ns=${namespace}`);
  await writeGroups(namespace, []);
  reloadUpstream(PROMETHEUS);
  return jsonResponse({}, 202);
}

// ── Alertmanager config API handlers ──────────────────────────────────────────

// GET /api/v1/alerts
async function handleGetAlertmanagerConfig(am: AlertmanagerTarget): Promise<Response> {
  const payload = stringifyYaml({
    alertmanager_config: await readAlertmanagerConfig(am.configPath),
    template_files: {},
  });
  dbg(`[alertmanager] GET config → 200`);
  return yamlResponse(payload, 200);
}

// POST /api/v1/alerts
async function handleSetAlertmanagerConfig(
  req: Request,
  am: AlertmanagerTarget,
): Promise<Response> {
  const body = await req.text();
  dbg(`[alertmanager] SET config body:\n${body}`);

  let incoming: unknown;
  try {
    incoming = Bun.YAML.parse(body);
  } catch {
    return jsonResponse({ error: "invalid YAML" }, 400);
  }

  if (!isRecord(incoming) || typeof incoming.alertmanager_config !== "string") {
    return jsonResponse({ error: "missing alertmanager_config" }, 400);
  }

  let parsedConfig: unknown;
  try {
    parsedConfig = Bun.YAML.parse(incoming.alertmanager_config);
  } catch {
    return jsonResponse({ error: "invalid alertmanager_config YAML" }, 400);
  }

  if (parsedConfig !== null && parsedConfig !== undefined && !isRecord(parsedConfig)) {
    return jsonResponse({ error: "alertmanager_config must be a YAML mapping" }, 400);
  }

  // Matches upstream behavior: template_files are accepted as raw strings (not
  // YAML-parsed) and intentionally not persisted to disk.
  if (isRecord(incoming.template_files) && Object.keys(incoming.template_files).length > 0) {
    console.warn(
      `[alertmanager] ignoring ${Object.keys(incoming.template_files).length} template_files (not supported)`,
    );
  }

  await writeAlertmanagerConfig(am.configPath, stringifyYaml(parsedConfig ?? {}));
  reloadUpstream(am);
  dbg(`[alertmanager] SET config → 201`);
  return jsonResponse({}, 201);
}

// DELETE /api/v1/alerts
async function handleDeleteAlertmanagerConfig(am: AlertmanagerTarget): Promise<Response> {
  dbg(`[alertmanager] DELETE config`);
  await writeAlertmanagerConfig(am.configPath, stringifyYaml({}));
  reloadUpstream(am);
  return jsonResponse({}, 200);
}

// ── Proxy + upstream response patches ────────────────────────────────────────

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

async function proxyRequest(
  req: Request,
  target: UpstreamTarget,
  pathname: string,
  search: string,
): Promise<Response> {
  const targetUrl = buildUpstreamUrl(target, pathname, search);
  const headers = new Headers(req.headers);
  headers.set("host", target.url.host);
  for (const h of HOP_BY_HOP) headers.delete(h);

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      decompress: false,
      redirect: "manual",
    });
    dbg(`[proxy:${target.label}] upstream ${upstream.status} ← ${req.method} ${pathname}${search}`);

    const respHeaders = new Headers(upstream.headers);
    for (const h of HOP_BY_HOP) respHeaders.delete(h);

    return new Response(upstream.body, {
      status: upstream.status,
      headers: respHeaders,
    });
  } catch (err: unknown) {
    console.error(`[proxy:${target.label}] error for ${req.method} ${targetUrl}: ${errorMessage(err)}`);
    return jsonResponse({ error: "upstream error" }, 502);
  }
}

// Rewrite the `file` field in /api/v1/rules groups from filesystem paths
// (e.g. /rules/prometheus.yml) to bare namespace names (e.g. prometheus),
// so Grafana can reconcile ruler config namespaces with evaluation results.
async function patchRulesResponse(): Promise<Response> {
  const url = buildUpstreamUrl(PROMETHEUS, "/api/v1/rules", "");
  try {
    const upstream = await fetch(url);
    const raw = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new Response(raw, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
    return jsonResponse(json ?? raw, upstream.status || 200);
  } catch (e: unknown) {
    console.error("[rules] upstream error:", errorMessage(e));
    return jsonResponse({ error: "upstream error" }, 502);
  }
}

function fallbackBuildinfo(): BuildinfoResponse {
  return {
    status: "success",
    data: {
      features: {
        ruler_config_api: "true",
        alertmanager_config_api: ALERTMANAGER ? "true" : "false",
      },
    },
  };
}

// Patch buildinfo to advertise ruler (and optionally alertmanager) support.
async function patchBuildinfo(): Promise<Response> {
  const url = buildUpstreamUrl(PROMETHEUS, "/api/v1/status/buildinfo", "");
  try {
    const upstream = await fetch(url);
    const raw = await upstream.text();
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
    features.alertmanager_config_api = ALERTMANAGER ? "true" : "false";
    data.features = features;
    json.data = data;
    return jsonResponse(json, 200);
  } catch {
    return jsonResponse(fallbackBuildinfo(), 200);
  }
}

// ── Server & Routes ───────────────────────────────────────────────────────────

function withErrorHandling(tag: string, fn: () => Promise<Response>): Promise<Response> {
  return fn().catch((err: unknown) => {
    console.error(`[${tag}]`, err);
    return jsonResponse({ error: errorMessage(err) }, 500);
  });
}

const server = Bun.serve({
  port: PORT,
  hostname: "::",
  idleTimeout: 120,
  routes: {
    "/api/v1/status/buildinfo": {
      GET: () => patchBuildinfo(),
    },
    "/api/v1/rules": {
      GET: () => patchRulesResponse(),
    },
    "/config/v1/rules": {
      GET: () => withErrorHandling("ruler", () => handleListNamespaces()),
    },
    "/config/v1/rules/:namespace": {
      GET: (req) => withErrorHandling("ruler", () => handleListGroups(req.params.namespace)),
      POST: (req) => withErrorHandling("ruler", () => handleSetGroup(req, req.params.namespace)),
      DELETE: (req) => withErrorHandling("ruler", () => handleDeleteNamespace(req.params.namespace)),
    },
    "/config/v1/rules/:namespace/:groupName": {
      GET: (req) =>
        withErrorHandling("ruler", () => handleGetGroup(req.params.namespace, req.params.groupName)),
      DELETE: (req) =>
        withErrorHandling("ruler", () =>
          handleDeleteGroup(req.params.namespace, req.params.groupName),
        ),
    },
    "/api/v1/alerts": {
      GET: (req) =>
        ALERTMANAGER
          ? withErrorHandling("alertmanager", () => handleGetAlertmanagerConfig(ALERTMANAGER))
          : proxyRequest(req, PROMETHEUS, "/api/v1/alerts", new URL(req.url).search),
      POST: (req) =>
        ALERTMANAGER
          ? withErrorHandling("alertmanager", () => handleSetAlertmanagerConfig(req, ALERTMANAGER))
          : proxyRequest(req, PROMETHEUS, "/api/v1/alerts", new URL(req.url).search),
      DELETE: (req) =>
        ALERTMANAGER
          ? withErrorHandling("alertmanager", () => handleDeleteAlertmanagerConfig(ALERTMANAGER))
          : proxyRequest(req, PROMETHEUS, "/api/v1/alerts", new URL(req.url).search),
    },
  },
  fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    dbg(`[req] ${req.method} ${u.pathname}${u.search}`);

    if (ALERTMANAGER && (u.pathname === "/alertmanager" || u.pathname.startsWith("/alertmanager/"))) {
      const strippedPath = u.pathname.slice("/alertmanager".length) || "/";
      dbg(`[proxy:Alertmanager] forwarding ${req.method} ${u.pathname}${u.search} → ${ALERTMANAGER.url.href}`);
      return proxyRequest(req, ALERTMANAGER, strippedPath, u.search);
    }

    dbg(`[proxy:Prometheus] forwarding ${req.method} ${u.pathname}${u.search} → ${PROMETHEUS_URL}`);
    return proxyRequest(req, PROMETHEUS, u.pathname, u.search);
  },
});

console.log(`grafana-ruler-proxy listening on :${server.port}`);
console.log(`  → Prometheus:    ${PROMETHEUS_URL}`);
console.log(`  → Rules dir:     ${RULES_DIR}`);
if (ALERTMANAGER) {
  console.log(`  → Alertmanager:  ${ALERTMANAGER.url.href}`);
  console.log(`  → AM config:     ${ALERTMANAGER.configPath}`);
}
