FROM docker.io/oven/bun:alpine AS builder
WORKDIR /build
COPY package*.json ./
RUN bun install --production
COPY grafana-ruler-proxy.js .
RUN bun compile --trim ./grafana-ruler-proxy.js --outfile /build/grafana-ruler-proxy

FROM docker.io/library/alpine:latest
RUN apk add --no-cache libstdc++ libgcc
COPY --from=builder /build/grafana-ruler-proxy /grafana-ruler-proxy
EXPOSE 8080
ENTRYPOINT ["/grafana-ruler-proxy"]

# Fallback Bun JIT configuration:
# FROM docker.io/oven/bun:alpine
# WORKDIR /app
# COPY package*.json ./
# RUN bun install --production
# COPY grafana-ruler-proxy.js .
# EXPOSE 8080
# CMD ["bun", "grafana-ruler-proxy.js"]

# Previous Node.js configuration:
# FROM node:24-alpine
# WORKDIR /app
# COPY package*.json ./
# RUN npm install --omit=dev
# COPY grafana-ruler-proxy.js .
# EXPOSE 8080
# CMD ["node", "grafana-ruler-proxy.js"]
