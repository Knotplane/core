FROM node:24.15.0-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs ./

ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.mjs"]
