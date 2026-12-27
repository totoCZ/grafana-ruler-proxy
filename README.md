# grafana-ruler-proxy

Brings the Grafana alert rule editor UI to plain **Prometheus** — no Mimir required.

✅ Edit alert rules in Grafana UI  
✅ Multiple namespaces, each backed by its own `{namespace}.yml`  
✅ Optional Alertmanager config API + `/alertmanager/*` proxy  
✅ Hot-reloads Prometheus (and Alertmanager) on every save  
✅ Transparent proxy for all other Prometheus API calls  

Grafana's rule editing UI is gated behind Mimir's Ruler API. This proxy sits between Grafana and Prometheus, handles the ruler endpoints by reading/writing local YAML files, fires a Prometheus reload on every change, and transparently proxies everything else.

Rewrite of [lhns/grafana-ruler-proxy](https://github.com/lhns/grafana-ruler-proxy) in Node.js.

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

|               | Original (Scala)             | This version (Bun AOT / Node.js)              |
|---------------|------------------------------|-----------------------------------------------|
| Runtime       | JVM                          | Bun 1.5 AOT native binary (Node.js 18+ compat)|
| Dependencies  | ~20 (cats, http4s, circe, …) | 1 (`yaml`)                                    |
| Config        | JSON blob in env var         | Individual env vars                           |
| Namespaces    | Single fixed namespace       | Multiple, each a separate file                |
| Reload trigger| Every write + every 5 min    | Every write only                              |
| Alertmanager  | Supported (`template_files` stubbed) | Optional, same (`template_files` not persisted) |
| Image size    | ~300 MB                      | ~58 MB uncompressed (Alpine + trimmed AOT)    |

### Runtime benchmark: Bun AOT vs Bun JIT vs Node.js

Measured in OCI containers (`podman`, cgroup v2) against 14 real YAML rule files and a 500-request mixed burst (concurrency 10: proxied Prometheus queries, `/api/v1/rules` rewrites, and YAML ruler reads):

| Metric                       | Node.js 24 (`node:24-alpine`) | Bun 1.5 JIT (`oven/bun:alpine`) | **Bun 1.5 AOT (`--trim`)** | vs Node.js |
|------------------------------|------------------------------:|--------------------------------:|---------------------------:|-----------:|
| Image size (uncompressed)    | 196 MB                        | 166 MB                          | **57.6 MB**                | **-71%**   |
| Idle RSS (anon / file)       | 67.6 MiB (16.1 / 51.6)        | 39.4 MiB (8.1 / 31.3)           | **25.7 MiB** (2.7 / 23.0)  | **-62%**   |
| Peak RSS under load          | 213.2 MiB                     | 131.5 MiB                       | **61.8 MiB**               | **-71%**   |
| Peak cgroup memory           | 231.3 MiB                     | 142.8 MiB                       | **68.3 MiB**               | **-70%**   |
| Settled RSS (10s post-load)  | 70.6 MiB (17.2 anon)          | 69.4 MiB (32.0 anon)            | **33.0 MiB** (6.6 anon)    | **-53%**   |
| Throughput (500 mixed reqs)  | 118.8 req/s (p95: 220 ms)     | 129.6 req/s (p95: 169 ms)       | **182.9 req/s** (p95: 106 ms) | **+54%** |

`bun compile --trim` compiles `grafana-ruler-proxy.ts` and `yaml` ahead of time to native machine code without the JIT — cutting idle anon RAM to **2.7 MiB**, settled anon RAM to **6.6 MiB**, peak cgroup RAM by **70%**, and p95 latency by **52%**. (AWS LLRT v0.10 was also evaluated — 9.5 MiB idle / 25 MiB peak in a 12 MB `scratch` image — but lacks `node:http` and requires a custom `node:net` HTTP server rewrite, with ~10× lower throughput due to QuickJS having no JIT.)

## License

Apache 2.0
