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

|               | Original (Scala)             | This version (Node.js)                        |
|---------------|------------------------------|-----------------------------------------------|
| Runtime       | JVM                          | Node.js                                       |
| Dependencies  | ~20 (cats, http4s, circe, …) | 2 (`yaml`, `http-proxy-middleware`)           |
| Config        | JSON blob in env var         | Individual env vars                           |
| Namespaces    | Single fixed namespace       | Multiple, each a separate file                |
| Reload trigger| Every write + every 5 min    | Every write only                              |
| Alertmanager  | Supported                    | Omitted (not needed for most setups)          |
| Image size    | ~300 MB                      | ~80 MB                                        |

## License

Apache 2.0
