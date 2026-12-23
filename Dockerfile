# T3 Spend — production image: Bun (server) + Node 22 (Terminal 3 sidecar) in one container.
#
# Deploy on Render: New Web Service → Runtime: Docker. Mount a persistent disk at /data.
# Required env: T3SPEND_MASTER_KEY, T3SPEND_ADMIN_TOKEN, T3SPEND_PRIVY_APP_ID,
#   T3N_API_KEY, ORG_DID, AGENT_DID, AGENT_API_KEY, CONTRACT_ID, T3_BRIDGE_TOKEN
#   (run `npm run setup` in packages/t3 locally ONCE and copy the ids from your .env).

FROM node:22-slim

# bun for the server + workspace install
RUN npm install -g bun@1 && node --version && bun --version

WORKDIR /app
COPY . .
RUN bun install --production --frozen-lockfile

# writable SQLite location (mount a persistent disk here)
RUN mkdir -p /data && chmod 1777 /data
ENV T3SPEND_DB_PATH=/data/t3spend.sqlite
ENV T3_BRIDGE_URL=http://127.0.0.1:4072
ENV T3_SIDECAR_PORT=4072

EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.PORT || '10000') + '/health').then(r => {if(!r.ok)throw new Error()}).catch(() => process.exit(1))"

USER node
ENTRYPOINT ["sh", "scripts/start.sh"]
