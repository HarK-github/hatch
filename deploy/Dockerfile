# Hatch watcher: one image that runs anywhere. Build from the repo root:
#   docker build -f deploy/Dockerfile -t hatch-watcher .
# Secrets (the bot key, the private model files) come in at run time. Never baked in.

# 1. The prover (Rust), built for Linux
FROM rust:1-slim AS prover
WORKDIR /src
COPY contracts/hatch_model contracts/hatch_model
COPY zk/Cargo.toml zk/Cargo.lock zk/
COPY zk/src zk/src
RUN cargo build --release --locked --manifest-path zk/Cargo.toml --bin hatch-zk

# 2. The watcher (Node runs the TypeScript directly)
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY app/package.json app/
RUN npm ci --omit=dev --workspaces=false --include-workspace-root --ignore-scripts && npm cache clean --force
COPY deployments.testnet.json ./
COPY sdk sdk
COPY --chown=node:node bot bot
COPY --from=prover /src/zk/target/release/hatch-zk zk/target/release/hatch-zk
ENV NODE_ENV=production HATCH_HEARTBEAT=/tmp/hatch-heartbeat
USER node
# unhealthy if no good round in 2 minutes (a round is ~5 s)
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s \
  CMD node -e "process.exit(Date.now() - require('fs').statSync(process.env.HATCH_HEARTBEAT).mtimeMs < 120000 ? 0 : 1)"
CMD ["node", "bot/autopilot.ts"]
