FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p hub-server

FROM node:20-bookworm-slim AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend ./
RUN npm run build

FROM debian:bookworm-slim
RUN useradd --system --home /app hub && mkdir -p /app/data /app/frontend/dist \
    && chown -R hub:hub /app
WORKDIR /app
COPY --from=build /src/target/release/muse-agent-hub /app/muse-agent-hub
COPY --from=frontend /src/frontend/dist /app/frontend/dist
USER hub
ENV HUB_BIND=0.0.0.0:8787 HUB_DATA_DIR=/app/data
EXPOSE 8787
VOLUME ["/app/data"]
# Wajib set HUB_ADMIN_TOKEN lewat environment saat menjalankan container.
# Opsional HUB_DEMO_TOKEN=<token-demo> mengaktifkan agent Demo read-only
# (limit 10 tools/call/menit) untuk pengujian direktori MCP seperti Glama.
CMD ["/app/muse-agent-hub"]
