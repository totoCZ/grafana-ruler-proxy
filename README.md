# grafana-ruler-proxy

Brings the Grafana alert rule editor UI to plain **Prometheus** — no Mimir required.

✅ Edit alert rules in Grafana UI  
✅ Multiple namespaces, each backed by its own `{namespace}.yml`  
✅ Optional Alertmanager config API + `/alertmanager/*` proxy  
✅ Hot-reloads Prometheus (and Alertmanager) on every save  
✅ Transparent proxy for all other Prometheus API calls  

Grafana's rule editing UI is gated behind Mimir's Ruler API. This proxy sits between Grafana and Prometheus, handles the ruler endpoints by reading/writing local YAML files, fires a Prometheus reload on every change, and transparently proxies everything else.

Rewrite of [lhns/grafana-ruler-proxy](https://github.com/lhns/grafana-ruler-proxy) in TypeScript/Bun (zero runtime dependencies, AOT-compiled native binary).

<p align="center">
<img src="contrib/brand.png" width="100%">
</p>


---

## How it works

```
Grafana  ──►  grafana-ruler-proxy  ──►  Prometheus  (all metric queries)
                      │
                      ▼
               /rules/{namespace}.yml  (CRUD on rule groups)
                      │
                      ▼
              POST /-/reload  (on every write)
```

1. **`/api/v1/status/buildinfo`** — patched to set `ruler_config_api: true` (and `alertmanager_config_api: true` when `ALERTMANAGER_URL` is configured), the flags Grafana checks before showing the edit UIs
2. **`/api/v1/rules`** — intercepted to rewrite the `file` field from filesystem paths back to namespace names, so Grafana can reconcile config with evaluation state
3. **`/config/v1/rules/...`** — ruler CRUD handled locally; each namespace maps to `{RULES_DIR}/{namespace}.yml`, created/deleted automatically
4. **`/api/v1/alerts` & `/alertmanager/*`** *(optional, when `ALERTMANAGER_URL` is set)* — `GET`/`POST`/`DELETE /api/v1/alerts` reads/writes `ALERTMANAGER_CONFIG_PATH` atomically and triggers `POST {ALERTMANAGER_URL}/-/reload`; `/alertmanager/*` strips the `/alertmanager` prefix and proxies to Alertmanager
5. **Everything else** — proxied straight to Prometheus unchanged

### Alertmanager caveats

- **`template_files` is not persisted** (same as upstream `lhns/grafana-ruler-proxy`). `GET /api/v1/alerts` always returns `template_files: {}`, and any `template_files` sent on `POST /api/v1/alerts` are ignored with a warning log (not YAML-parsed, so Go templates will not break requests).
- **Mount the directory, not the single file.** Writes use atomic temp-file + `renameSync`, which fails with `EBUSY` on a single-file bind mount on Linux. Mount the parent directory (e.g. `/etc/alertmanager`) and point `ALERTMANAGER_CONFIG_PATH` at the file inside it.
- **`/api/v1/alerts` shadows Prometheus's `/api/v1/alerts`.** When `ALERTMANAGER_URL` is set, `GET`/`POST`/`DELETE /api/v1/alerts` are handled by the Alertmanager config API instead of proxying to Prometheus (same precedence as upstream).

## Requirements

- Bun 1.5+ (or Docker/Podman to build the AOT binary)
- Prometheus with `--web.enable-lifecycle` (enables `/-/reload`)
- Prometheus `rule_files` pointing at the same directory, e.g. `/rules/*.yml`
- *(Optional)* Alertmanager reachable at `ALERTMANAGER_URL` with its config directory mounted read-write (lifecycle reload `/-/reload` is enabled by default in Alertmanager)

## Configuration

| Env var                    | Required | Default                          | Description                                                       |
|----------------------------|----------|----------------------------------|-------------------------------------------------------------------|
| `PROMETHEUS_URL`           | ✅        | —                                | Prometheus base URL                                               |
| `RULES_DIR`                |          | `/rules`                         | Directory for per-namespace `.yml` files                          |
| `ALERTMANAGER_URL`         |          | —                                | Alertmanager base URL; setting this enables the Alertmanager API  |
| `ALERTMANAGER_CONFIG_PATH` |          | `/alertmanager/alertmanager.yml` | Path to `alertmanager.yml` (requires `ALERTMANAGER_URL`)          |
| `PORT`                     |          | `8080`                           | Port to listen on                                                 |
| `DEBUG`                    |          | —                                | Set to `1` or pass `--debug` to enable request logging            |

## Running

```bash
bun install

PROMETHEUS_URL=http://prometheus:9090 \
RULES_DIR=/etc/prometheus/rules \
ALERTMANAGER_URL=http://alertmanager:9093 \
ALERTMANAGER_CONFIG_PATH=/etc/alertmanager/alertmanager.yml \
bun grafana-ruler-proxy.ts
```

## Docker Compose

```yaml
services:
  grafana-ruler-proxy:
    build: .
    environment:
      PROMETHEUS_URL: http://prometheus:9090
      RULES_DIR: /rules
      ALERTMANAGER_URL: http://alertmanager:9093
      ALERTMANAGER_CONFIG_PATH: /alertmanager/alertmanager.yml
    volumes:
      - ./rules:/rules
      - ./alertmanager:/alertmanager
    ports:
      - "8080:8080"

  prometheus:
    image: prom/prometheus
    command:
      - --config.file=/etc/prometheus/prometheus.yml
      - --web.enable-lifecycle
    volumes:
      - ./rules:/rules
```

`prometheus.yml` rule_files:

```yaml
rule_files:
  - /rules/*.yml
```

Point Grafana at `http://grafana-ruler-proxy:8080` as the Prometheus datasource URL.

## Improvements over the original

|               | Original (Scala)                     | This version (Bun 1.5 AOT)                                     |
|---------------|--------------------------------------|----------------------------------------------------------------|
| Runtime       | JVM                                  | Bun 1.5 AOT native binary (`bun compile --trim`)               |
| Dependencies  | ~20 (cats, http4s, circe, …)         | **0 runtime** (native `Bun.serve`, `fetch`, `Bun.file`, `Bun.YAML`) |
| Config        | JSON blob in env var                 | Individual env vars                                            |
| Namespaces    | Single fixed namespace               | Multiple, each a separate file                                 |
| Reload trigger| Every write + every 5 min            | Every write only                                               |
| Alertmanager  | Supported (`template_files` stubbed) | Optional, same (`template_files` not persisted)                |
| Image size    | ~300 MB                              | ~51 MB uncompressed (Alpine + 39.6 MB trimmed binary)          |

## JS = Fast? Runtime benchmarks & lessons

This repo doubled as a testbed to see how far modern JS/TS runtimes can be pushed for small, always-on server containers — without rewriting in Go or Rust.

Measured in OCI containers (`podman`, cgroup v2) against 15 real YAML rule files and a 500-request mixed burst (concurrency 10: 40% proxied 15 KB Prometheus queries, 30% JSON rewrite/buildinfo, 30% YAML ruler reads):

| Runtime                                        | Image size | Idle RSS (anon)       | Peak cgroup | Settled RSS (anon)    | 500-req mixed burst           |
|------------------------------------------------|-----------:|----------------------:|------------:|----------------------:|------------------------------:|
| Node.js 24 (`node:24-alpine`)                  | 196 MB     | 67.6 MiB (16.1 MiB)   | 231.3 MiB   | 70.6 MiB (17.2 MiB)   | 119 req/s (p95: 220 ms)       |
| Bun 1.5 JIT (`oven/bun:alpine`)                | 166 MB     | 39.4 MiB (8.1 MiB)    | 142.8 MiB   | 69.4 MiB (32.0 MiB)   | 130 req/s (p95: 169 ms)       |
| Bun 1.5 AOT (`--trim`, `node:http` + `npm:yaml`)| 57.6 MB   | 25.8 MiB (2.7 MiB)    | 66.8 MiB    | 32.3 MiB (5.9 MiB)    | 169 req/s (p95: 118 ms)       |
| **Bun 1.5 AOT (`--trim`, full native Bun APIs)**| **51.4 MB**| **21.3 MiB (1.9 MiB)**| **49.8 MiB**| **29.6 MiB (6.0 MiB)**| **1,270 req/s (p95: 14 ms)**  |
| Porffor `alpha 30` (JS→C, `npm:yaml`)          | **16.4 MB**| **9.4 MiB (1.8 MiB)** | **24.9 MiB**| **17.3 MiB (9.6 MiB)**| 48 req/s (p95: 311 ms)        |
| AWS LLRT v0.10 (QuickJS, rewrite)              | **12.1 MB**| 9.5 MiB (3.1 MiB)     | 25.1 MiB    | 22.4 MiB (15.1 MiB)   | 17 req/s (p95: 1,120 ms)      |

### What actually moved the needle (and what to watch out for)

1. **Native built-ins beat pure-JS npm parsers by an order of magnitude.** Swapping the `yaml` npm package (73 modules) for Bun's built-in Zig `Bun.YAML` jumped mixed throughput **7.2×** (169 → **1,212 req/s**), cut 14-file YAML parse+stringify from **27 ms → 3.3 ms**, and dropped peak cgroup RAM from 67 → 53 MiB — with zero runtime dependencies. Whenever a hot path parses YAML/JSON/SQL/crypto/compression, prefer native runtime APIs (`Bun.YAML`, `Bun.sql`, `bun:sqlite`, `Bun.hash`, `Bun.gzipSync`) over pure-JS npm libraries.
2. **Dropping `node:http` for `Bun.serve` + native `routes` + `fetch` unlocks another big tier.** Moving off the `node:http`/`node:https` compat layer let `--trim` strip another 4 MB from the binary, cut idle RSS from **25.8 → 21.3 MiB** (**1.9 MiB anon** — matching Porffor!), pushed peak cgroup RAM **under 50 MiB** (**49.8 MiB**, -78% vs Node 24), and nearly **doubled** JSON endpoint throughput (**18–20k req/s** at ~0.5 ms avg vs 10k req/s on `node:http`). *(Proxy tip: pass `decompress: false, redirect: "manual"` to `fetch()` so compressed upstream responses stream through untouched, and set `hostname: "::"` for IPv6 dual-stack.)*
3. **AOT compilation (`bun compile --trim`) kills the JIT memory tax.** Stripping the JIT and unused runtime APIs cuts idle anonymous heap from **16.1 → 1.9 MiB (-88%)**, peak RAM from **231 → 50 MiB (-78%)**, and image size from **196 → 51 MB (-74%)**. *(Caveat: `--aot` and `--trim` are still marked experimental in Bun 1.5, and built-in prototypes are read-only.)*
4. **Know the architectural floor of each alternative:**
   - **Bun AOT (native APIs)** keeps JavaScriptCore's object model, mature GC, and Zig/C++ runtime — bottoming out around ~40 MB binary / ~21 MiB idle RSS / ~1.9 MiB anon heap, while hitting **18–20k req/s** on HTTP/JSON.
   - **Porffor** (JS → C → `clang` with `libuv`/`uWebSockets`) is genuinely promising — it compiled the `node:http` version unmodified to a **4.2 MiB binary** (**1.8 MiB idle anon RAM**, **3.3–4.7k req/s** on pure HTTP/JSON), though dynamic npm JS (`yaml`) is ~3.5× slower, C builds take ~77s, and it's still early alpha with no C FFI.
   - **AWS LLRT** (QuickJS bytecode + Rust) has tiny RAM/image size (**12 MB `scratch`**) but lacks `node:http`, requires bespoke rewrites, and has no JIT (~10× slower on pure-JS compute).
5. **Bottom line:** Staying in TypeScript is now a completely legitimate choice for fast, low-RAM microservices — **Bun 1.5 AOT + native Bun APIs** gets you ~2 MiB idle heap, <50 MiB peak RAM, and 18–20k req/s without leaving TS. Only drop down to Go/Rust (or Porffor once it matures) when you specifically need <10 MiB total RSS or <15 MB images.

## License

Apache 2.0
