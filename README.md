# grafana-ruler-proxy

Brings the Grafana alert rule editor UI to plain **Prometheus** — no Mimir required.

✅ Edit alert rules in Grafana UI  
✅ Multiple namespaces, each backed by its own `{namespace}.yml`  
✅ Hot-reloads Prometheus on every save  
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

1. **`/api/v1/status/buildinfo`** — patched to set `ruler_config_api: true`, the flag Grafana checks before showing the rule editor
2. **`/api/v1/rules`** — intercepted to rewrite the `file` field from filesystem paths back to namespace names, so Grafana can reconcile config with evaluation state
3. **`/config/v1/rules/...`** — ruler CRUD handled locally; each namespace maps to `{RULES_DIR}/{namespace}.yml`, created/deleted automatically
4. **Everything else** — proxied straight to Prometheus unchanged

## Requirements

- Node.js 18+
- Prometheus with `--web.enable-lifecycle` (enables `/-/reload`)
- Prometheus `rule_files` pointing at the same directory, e.g. `/rules/*.yml`

## Configuration

| Env var          | Required | Default  | Description                        |
|------------------|----------|----------|------------------------------------|
| `PROMETHEUS_URL` | ✅        | —        | Prometheus base URL                |
| `RULES_DIR`      |          | `/rules` | Directory for per-namespace `.yml` files |
| `PORT`           |          | `8080`   | Port to listen on                  |
| `DEBUG`          |          | —        | Set to `1` or pass `--debug` to enable request logging |

## Running

```bash
npm install

PROMETHEUS_URL=http://prometheus:9090 \
RULES_DIR=/etc/prometheus/rules \
node grafana-ruler-proxy.js
```

## Docker Compose

```yaml
services:
  grafana-ruler-proxy:
    build: .
    environment:
      PROMETHEUS_URL: http://prometheus:9090
      RULES_DIR: /rules
    volumes:
      - ./rules:/rules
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

|               | Original (Scala)             | This version (Bun / Node.js)                  |
|---------------|------------------------------|-----------------------------------------------|
| Runtime       | JVM                          | Bun (drop-in compatible with Node.js 18+)     |
| Dependencies  | ~20 (cats, http4s, circe, …) | 2 (`yaml`, `http-proxy-middleware`)           |
| Config        | JSON blob in env var         | Individual env vars                           |
| Namespaces    | Single fixed namespace       | Multiple, each a separate file                |
| Reload trigger| Every write + every 5 min    | Every write only                              |
| Alertmanager  | Supported                    | Omitted (not needed for most setups)          |
| Image size    | ~300 MB                      | ~166 MB uncompressed (`oven/bun:alpine`)      |

### Runtime benchmark: Bun vs Node.js

Measured in OCI containers (`podman`, cgroup v2) against 14 real YAML rule files and a 500-request mixed burst (concurrency 10: proxied Prometheus queries, `/api/v1/rules` rewrites, and YAML ruler reads):

| Metric                       | Node.js 24 (`node:24-alpine`) | Bun 1.5 (`oven/bun:alpine`) | Delta     |
|------------------------------|------------------------------:|----------------------------:|----------:|
| Image size (uncompressed)    | 196 MB                        | **166 MB**                  | -15%      |
| Idle RSS (anon / file)       | 67.6 MiB (16.1 / 51.6)        | **39.4 MiB** (8.1 / 31.3)   | **-42%**  |
| Peak RSS under load          | 213.2 MiB                     | **131.5 MiB**               | **-38%**  |
| Peak cgroup memory           | 231.3 MiB                     | **142.8 MiB**               | **-38%**  |
| Settled RSS (10s post-load)  | 70.6 MiB (17.2 anon)          | **69.4 MiB** (32.0 anon)    | -2%       |
| Throughput (500 mixed reqs)  | 118.8 req/s (p95: 220 ms)     | **129.6 req/s** (p95: 169 ms) | **+9%** |

Bun runs the exact same codebase with zero changes, cuts idle and peak RAM by ~40%, and improves p95 latency by ~23%. (`bun --smol` tested within ~1 MiB of default Bun; AWS LLRT v0.10 was also evaluated — 9.5 MiB idle / 25 MiB peak in a 12 MB `scratch` image — but lacks `node:http` and requires a custom `node:net` HTTP server rewrite, with ~7x lower throughput due to QuickJS having no JIT.)

## License

Apache 2.0
