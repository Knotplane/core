FROM node:24.15.0-bookworm-slim

WORKDIR /app
COPY rpc/ ./rpc/
COPY server.mjs ./

ENV PORT=3000
CMD ["node", "server.mjs"]
