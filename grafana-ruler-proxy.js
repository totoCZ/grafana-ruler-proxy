#!/usr/bin/env node
// grafana-ruler-proxy — Node.js rewrite
//
// ENV VARS:
//   PORT           (default: 8080)
//   PROMETHEUS_URL e.g. http://prometheus:9090  (required)
//   RULES_DIR      directory for per-namespace rule files (default: /rules)
//                  each namespace maps to {RULES_DIR}/{namespace}.yml

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const YAML = require("yaml");

// ── Config ────────────────────────────────────────────────────────────────────

const PORT           = parseInt(process.env.PORT || "8080", 10);
const PROMETHEUS_URL = process.env.PROMETHEUS_URL;
const RULES_DIR      = process.env.RULES_DIR || "/rules";
const DEBUG          = process.env.DEBUG === "1" || process.argv.includes("--debug");

const dbg = DEBUG ? console.log : () => {};

if (!PROMETHEUS_URL) throw new Error("PROMETHEUS_URL is required");
const UPSTREAM = new URL(PROMETHEUS_URL);
const UPSTREAM_LIB = UPSTREAM.protocol === "https:" ? https : http;

// ── Namespace ↔ file helpers ──────────────────────────────────────────────────

function namespaceFile(namespace) {
  // Sanitize to safe filename; prevent path traversal
  const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(RULES_DIR, safe + ".yml");
}

function readGroups(namespace) {
  const file = namespaceFile(namespace);
  if (!fs.existsSync(file)) return [];
  const doc = YAML.parse(fs.readFileSync(file, "utf8")) || {};
  return doc.groups || [];
}

function writeGroups(namespace, groups) {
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

function readAllNamespaces() {
  if (!fs.existsSync(RULES_DIR)) return {};
  const result = {};
  for (const f of fs.readdirSync(RULES_DIR)) {
    if (!f.endsWith(".yml")) continue;
    const ns = f.slice(0, -4);
    const doc = YAML.parse(fs.readFileSync(path.join(RULES_DIR, f), "utf8")) || {};
    const groups = doc.groups || [];
    if (groups.length > 0) result[ns] = groups;
  }
  return result;
}

// ── Prometheus reload ─────────────────────────────────────────────────────────

function reloadPrometheus() {
  const url = new URL("/-/reload", UPSTREAM);
  const req = UPSTREAM_LIB.request(url, { method: "POST" }, (res) => {
    res.resume();
    console.log(`[reload] Prometheus responded ${res.statusCode}`);
  });
  req.on("error", (e) => console.error("[reload] failed:", e.message));
  req.end();
}

// ── Request helpers ───────────────────────────────────────────────────────────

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
function handleListNamespaces(req, res) {
  const result = readAllNamespaces();
  const payload = YAML.stringify(result);
  dbg(`[ruler] LIST namespaces → 200, body:\n${payload}`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace
function handleListGroups(req, res, namespace) {
  const groups = readGroups(namespace).map((g) => ({ rules: [], ...g }));
  const payload = YAML.stringify({ groups });
  dbg(`[ruler] LIST groups ns=${namespace} → 200 (${groups.length} groups)`);
  send(res, 200, payload, "text/yaml");
}

// GET /config/v1/rules/:namespace/:groupName
function handleGetGroup(req, res, namespace, groupName) {
  const group = readGroups(namespace).find((g) => g.name === groupName)
    || { name: groupName, rules: [] };
  const payload = YAML.stringify(group);
  dbg(`[ruler] GET group ns=${namespace} group=${groupName}`);
  send(res, 200, payload, "text/yaml");
}

// POST /config/v1/rules/:namespace
async function handleSetGroup(req, res, namespace) {
  const body = await readBody(req);
  dbg(`[ruler] SET group ns=${namespace} body:\n${body}`);
  const incoming = YAML.parse(body);
  if (!incoming?.name) return send(res, 400, { error: "missing group name" });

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
function handleDeleteGroup(req, res, namespace, groupName) {
  dbg(`[ruler] DELETE group ns=${namespace} group=${groupName}`);
  const groups = readGroups(namespace).filter((g) => g.name !== groupName);
  writeGroups(namespace, groups);
  reloadPrometheus();
  send(res, 202, {});
}

// DELETE /config/v1/rules/:namespace
function handleDeleteNamespace(req, res, namespace) {
  dbg(`[ruler] DELETE namespace ns=${namespace}`);
  writeGroups(namespace, []);
  reloadPrometheus();
  send(res, 202, {});
}

// ── Proxy + upstream response patches ────────────────────────────────────────

function proxyRequest(req, res) {
  const headers = { ...req.headers, host: UPSTREAM.host };
  const proxyReq = UPSTREAM_LIB.request(
    {
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port || (UPSTREAM.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    },
    (proxyRes) => {
      dbg(`[proxy] upstream ${proxyRes.statusCode} ← ${req.method} ${req.url}`);
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on("error", (err) => {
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
function patchRulesResponse(req, res) {
  const url = new URL("/api/v1/rules", UPSTREAM);
  UPSTREAM_LIB.get(url, (upstream) => {
    readBody(upstream).then((raw) => {
      let json;
      try { json = JSON.parse(raw); } catch (_) { return send(res, 200, raw, "application/json"); }
      const groups = json?.data?.groups;
      if (Array.isArray(groups)) {
        const prefix = RULES_DIR + "/";
        groups.forEach((g) => {
          if (g.file && g.file.startsWith(prefix) && g.file.endsWith(".yml"))
            g.file = g.file.slice(prefix.length, -4);
        });
      }
      dbg(`[rules] patched ${Array.isArray(groups) ? groups.length : 0} groups`);
      send(res, upstream.statusCode || 200, json);
    }).catch((e) => {
      console.error("[rules] read error:", e.message);
      send(res, 502, { error: "upstream error" });
    });
  }).on("error", (e) => {
    console.error("[rules] upstream error:", e.message);
    send(res, 502, { error: "upstream error" });
  });
}

// Patch buildinfo to advertise ruler support so Grafana shows the edit UI.
function patchBuildinfo(req, res) {
  const url = new URL("/api/v1/status/buildinfo", UPSTREAM);
  UPSTREAM_LIB.get(url, (upstream) => {
    readBody(upstream).then((raw) => {
      let json = {};
      try { json = JSON.parse(raw); } catch (_) { json = { status: "success" }; }
      json.data = json.data || {};
      json.data.features = json.data.features || {};
      json.data.features.ruler_config_api = "true";
      json.data.features.alertmanager_config_api = "false";
      send(res, 200, json);
    }).catch(() => {
      send(res, 200, {
        status: "success",
        data: { features: { ruler_config_api: "true", alertmanager_config_api: "false" } },
      });
    });
  }).on("error", () => {
    send(res, 200, {
      status: "success",
      data: { features: { ruler_config_api: "true", alertmanager_config_api: "false" } },
    });
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

const RULER_RE = /^\/config\/v1\/rules(\/([^/?]*)(?:\/([^/?]*))?)?(?:\?.*)?$/;

const server = http.createServer(async (req, res) => {
  const { method, url } = req;
  const pathname = url.split("?")[0];

  dbg(`[req] ${method} ${url}`);

  if (method === "GET" && pathname === "/api/v1/status/buildinfo")
    return patchBuildinfo(req, res);

  if (method === "GET" && pathname === "/api/v1/rules")
    return patchRulesResponse(req, res);

  const m = url.match(RULER_RE);
  if (m) {
    let namespace;
    let groupName;
    try {
      namespace = m[2] ? decodeURIComponent(m[2]) : undefined;
      groupName = m[3] ? decodeURIComponent(m[3]) : undefined;
    } catch (_) {
      return send(res, 400, { error: "malformed path encoding" });
    }
    dbg(`[ruler] matched: namespace=${namespace} group=${groupName}`);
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

  dbg(`[proxy] forwarding ${method} ${url} → ${PROMETHEUS_URL}`);
  proxyRequest(req, res);
});

server.listen(PORT, () => {
  console.log(`grafana-ruler-proxy listening on :${PORT}`);
  console.log(`  → Prometheus:  ${PROMETHEUS_URL}`);
  console.log(`  → Rules dir:   ${RULES_DIR}`);
});
