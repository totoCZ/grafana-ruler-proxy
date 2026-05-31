#!/usr/bin/env node
// grafana-ruler-proxy — Node.js rewrite
//
// ENV VARS:
//   PORT               (default: 8080)
//   PROMETHEUS_URL     e.g. http://prometheus:9090   (required)
//   RULES_FILE         path to rules YAML file       (required)
//   RULES_NAMESPACE    namespace shown in Grafana     (default: "prometheus")
//
// npm install http-proxy-middleware yaml

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { createProxyMiddleware } = require("http-proxy-middleware");
const YAML = require("yaml");

// ── Config ────────────────────────────────────────────────────────────────────

const PORT           = parseInt(process.env.PORT || "8080", 10);
const PROMETHEUS_URL = process.env.PROMETHEUS_URL;
const RULES_FILE     = process.env.RULES_FILE;
const NAMESPACE      = process.env.RULES_NAMESPACE || "prometheus";

if (!PROMETHEUS_URL) throw new Error("PROMETHEUS_URL is required");
if (!RULES_FILE)     throw new Error("RULES_FILE is required");

// ── YAML file helpers ─────────────────────────────────────────────────────────

function readGroups() {
  if (!fs.existsSync(RULES_FILE)) return [];
  const raw = fs.readFileSync(RULES_FILE, "utf8");
  const doc = YAML.parse(raw) || {};
  return doc.groups || [];
}

function writeGroups(groups) {
  const dir = path.dirname(RULES_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(RULES_FILE, YAML.stringify({ groups }), "utf8");
}

// ── Prometheus reload ─────────────────────────────────────────────────────────

function reloadPrometheus() {
  const url = new URL("/-/reload", PROMETHEUS_URL);
  const lib = url.protocol === "https:" ? https : http;
  const req = lib.request(url, { method: "POST" }, (res) => {
    console.log(`[reload] Prometheus responded ${res.statusCode}`);
  });
  req.on("error", (e) => console.error("[reload] failed:", e.message));
  req.end();
}

// ── Request body helper ───────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body, contentType = "application/json") {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": contentType });
  res.end(payload);
}

// ── Ruler API handlers ────────────────────────────────────────────────────────

// GET /config/v1/rules
// → { <namespace>: [<group>, ...] }  as YAML
// Return empty map when no groups exist — Grafana assumes every listed namespace
// has at least one group and will TypeError on groups[0].rules otherwise.
function handleListNamespaces(req, res) {
  const groups = readGroups();
  const result = groups.length > 0 ? { [NAMESPACE]: groups } : {};
  const payload = YAML.stringify(result);
  console.log(`[ruler] LIST namespaces → 200, body:\n${payload}`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace
// → { groups: [<group>, ...] }  as YAML  (Cortex/Mimir spec wraps in {groups:[...]})
function handleListGroups(req, res, namespace) {
  if (namespace !== NAMESPACE) {
    console.log(`[ruler] LIST groups ns=${namespace} (not ours) → 200 empty`);
    return send(res, 200, YAML.stringify({ groups: [] }), "text/yaml");
  }
  const groups = readGroups().map(g => ({ rules: [], ...g }));
  const payload = YAML.stringify({ groups });
  console.log(`[ruler] LIST groups ns=${namespace} → 200, body:\n${payload}`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace/:groupName
// → <group>  as YAML
function handleGetGroup(req, res, namespace, groupName) {
  const groups = readGroups();
  const group = groups.find((g) => g.name === groupName)
    || { name: groupName, rules: [] };
  const payload = YAML.stringify(group);
  console.log(`[ruler] GET group ns=${namespace} group=${groupName} → 200, body:\n${payload}`);
  send(res, 200, payload, "text/yaml");
}

// POST /config/v1/rules/:namespace
async function handleSetGroup(req, res, namespace) {
  if (namespace !== NAMESPACE) {
    console.log(`[ruler] SET group ns=${namespace} (not ours) → 202`);
    return send(res, 202, {});
  }
  const body = await readBody(req);
  console.log(`[ruler] SET group ns=${namespace} body:\n${body}`);
  const incoming = YAML.parse(body);
  if (!incoming?.name) return send(res, 400, { error: "missing group name" });

  const groups = readGroups();
  const idx = groups.findIndex((g) => g.name === incoming.name);
  if (idx >= 0) groups[idx] = incoming;
  else groups.push(incoming);
  writeGroups(groups);

  reloadPrometheus();
  console.log(`[ruler] SET group ns=${namespace} group=${incoming.name} → 202`);
  send(res, 202, {});
}

// DELETE /config/v1/rules/:namespace/:groupName
function handleDeleteGroup(req, res, namespace, groupName) {
  console.log(`[ruler] DELETE group ns=${namespace} group=${groupName}`);
  if (namespace === NAMESPACE) {
    writeGroups(readGroups().filter((g) => g.name !== groupName));
    reloadPrometheus();
  }
  send(res, 202, {});
}

// DELETE /config/v1/rules/:namespace
function handleDeleteNamespace(req, res, namespace) {
  console.log(`[ruler] DELETE namespace ns=${namespace}`);
  if (namespace === NAMESPACE) {
    writeGroups([]);
    reloadPrometheus();
  }
  send(res, 202, {});
}

// ── Proxy + upstream response patches ────────────────────────────────────────

const proxy = createProxyMiddleware({
  target: PROMETHEUS_URL,
  changeOrigin: true,
  selfHandleResponse: false,
  on: {
    proxyRes(proxyRes, req, res) {
      console.log(`[proxy] upstream ${proxyRes.statusCode} ← ${req.method} ${req.url}`);
    },
    error(err, req, res) {
      console.error(`[proxy] error for ${req.method} ${req.url}: ${err.message}`);
    },
  },
});

// Fetch /api/v1/rules from Prometheus and rewrite the `file` field in every
// group so it matches NAMESPACE instead of the raw filesystem path.
// Without this Grafana sees two different namespaces and marks rules as
// "creating" (in ruler config) and "deleting" (in Prometheus eval).
function patchRulesResponse(req, res) {
  const url = new URL("/api/v1/rules", PROMETHEUS_URL);
  const lib = url.protocol === "https:" ? https : http;
  lib.get(url, (upstream) => {
    let raw = "";
    upstream.on("data", (c) => (raw += c));
    upstream.on("end", () => {
      let json;
      try { json = JSON.parse(raw); } catch (_) { return send(res, 200, raw, "application/json"); }
      const groups = json?.data?.groups;
      if (Array.isArray(groups)) {
        groups.forEach((g) => { if (g.file === RULES_FILE) g.file = NAMESPACE; });
      }
      console.log(`[rules] patched file field in ${Array.isArray(groups) ? groups.length : 0} groups`);
      send(res, upstream.statusCode || 200, json);
    });
  }).on("error", (e) => {
    console.error("[rules] upstream error:", e.message);
    send(res, 502, { error: "upstream error" });
  });
}

// We need a custom intercept just for buildinfo, rest is plain proxy
async function patchBuildinfo(req, res) {
  const url = new URL("/api/v1/status/buildinfo", PROMETHEUS_URL);
  const lib = url.protocol === "https:" ? https : http;
  lib.get(url, (upstream) => {
    let raw = "";
    upstream.on("data", (c) => (raw += c));
    upstream.on("end", () => {
      let json = {};
      try { json = JSON.parse(raw); } catch (_) { json = { status: "success" }; }
      json.data = json.data || {};
      json.data.features = json.data.features || {};
      json.data.features.ruler_config_api = "true";
      json.data.features.alertmanager_config_api = "false";
      console.log(`[buildinfo] patched response sent`);
      send(res, 200, json);
    });
  }).on("error", () => {
    console.log(`[buildinfo] upstream unreachable, sending synthetic response`);
    send(res, 200, {
      status: "success",
      data: { features: { ruler_config_api: "true", alertmanager_config_api: "false" } },
    });
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

// Match /config/v1/rules optionally followed by /namespace and /groupName,
// ignoring any query string (req.url includes the full query string).
const RULER_RE = /^\/config\/v1\/rules(\/([^/?]*)(?:\/([^/?]*))?)?(?:\?.*)?$/;

const server = http.createServer(async (req, res) => {
  const { method, url } = req;
  const pathname = url.split("?")[0];

  console.log(`[req] ${method} ${url}`);

  // buildinfo — patch response to advertise ruler support
  if (method === "GET" && pathname === "/api/v1/status/buildinfo") {
    return patchBuildinfo(req, res);
  }

  // rules eval — rewrite file field so namespace matches ruler config namespace
  if (method === "GET" && pathname === "/api/v1/rules") {
    return patchRulesResponse(req, res);
  }

  // ruler API — match on full url (regex already tolerates query string)
  const m = url.match(RULER_RE);
  if (m) {
    const namespace = m[2] || undefined;
    const groupName = m[3] || undefined;
    console.log(`[ruler] matched: namespace=${namespace} group=${groupName}`);
    try {
      if (method === "GET" && !namespace)               return handleListNamespaces(req, res);
      if (method === "GET" && namespace && !groupName)  return handleListGroups(req, res, namespace);
      if (method === "GET" && namespace && groupName)   return handleGetGroup(req, res, namespace, groupName);
      if (method === "POST" && namespace && !groupName) return await handleSetGroup(req, res, namespace);
      if (method === "DELETE" && namespace && groupName)  return handleDeleteGroup(req, res, namespace, groupName);
      if (method === "DELETE" && namespace && !groupName) return handleDeleteNamespace(req, res, namespace);
    } catch (err) {
      console.error("[ruler]", err);
      return send(res, 500, { error: err.message });
    }
  }

  // everything else → proxy straight to Prometheus
  console.log(`[proxy] forwarding ${method} ${url} → ${PROMETHEUS_URL}`);
  proxy(req, res, (err) => {
    if (err) {
      console.error("[proxy]", err.message);
      send(res, 502, { error: "upstream error" });
    }
  });
});

server.listen(PORT, () => {
  console.log(`grafana-ruler-proxy listening on :${PORT}`);
  console.log(`  → Prometheus:  ${PROMETHEUS_URL}`);
  console.log(`  → Rules file:  ${RULES_FILE}`);
  console.log(`  → Namespace:   ${NAMESPACE}`);
});
