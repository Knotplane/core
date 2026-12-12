FROM node:24.15.0-bookworm-slim AS runtime

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY public ./public
COPY src ./src

ENV NODE_ENV=production
EXPOSE 4310
CMD ["node", "src/control/main.ts"]
