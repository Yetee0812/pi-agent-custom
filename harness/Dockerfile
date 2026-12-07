# Stage 1: Build Go static tool-server binaries (linux/amd64 + linux/arm64)
FROM golang:1.22-alpine AS tool-server-builder
WORKDIR /src
COPY tool-server/go.mod ./
COPY tool-server/*.go ./
RUN mkdir -p /out \
  && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/tool-server-linux-amd64 . \
  && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/tool-server-linux-arm64 .

# Stage 2: Install Node dependencies & compile TypeScript
FROM node:24-alpine AS ts-builder
WORKDIR /app
COPY harness/package.json harness/package-lock.json harness/tsconfig.json ./
RUN npm ci
COPY harness/src ./src
RUN npm run build && npm prune --omit=dev

# Stage 3: Minimal production runtime with Docker CLI (DooD) + BuildKit
FROM node:24-alpine AS runtime
RUN apk add --no-cache docker-cli docker-cli-buildx ca-certificates
WORKDIR /app

COPY --from=ts-builder /app/package.json ./
COPY --from=ts-builder /app/node_modules ./node_modules
COPY --from=ts-builder /app/dist ./dist
COPY --from=tool-server-builder /out ./bin
COPY skills ./skills

ENV NODE_ENV=production
ENV HARNESS_HOST=0.0.0.0
ENV HARNESS_PORT=8787
ENV HARNESS_DATA_DIR=/app/data
ENV HARNESS_TOOL_SERVER_DIR=/app/bin

RUN mkdir -p /app/data

EXPOSE 8787

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

CMD ["node", "dist/cli/server.js"]
