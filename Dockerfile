FROM node:24-bookworm-slim AS frontend
RUN npm install --global pnpm@12.18.0

WORKDIR /src/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build

WORKDIR /src/admin-web
COPY admin-web/package.json admin-web/pnpm-lock.yaml admin-web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY admin-web/ ./
RUN pnpm build

FROM golang:1.25-bookworm AS backend
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/ ./cmd/gateway ./cmd/ops ./cmd/push

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates nginx tini \
    && rm -rf /var/lib/apt/lists/*
COPY --from=frontend /src/web/dist/ /srv/sprout/web/
COPY --from=frontend /src/admin-web/dist/ /srv/sprout/admin/
COPY partners-web/ /srv/sprout/partners/
COPY --from=backend /out/ /usr/local/bin/
COPY deploy/render/start.sh deploy/render/*.conf /opt/sprout/
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/bash", "/opt/sprout/start.sh"]
