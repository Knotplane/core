FROM --platform=$BUILDPLATFORM node:24.15.0-bookworm-slim AS web-build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY public ./public
COPY web ./web
COPY vite.config.ts ./
RUN npm run build:web

FROM node:24.15.0-bookworm-slim AS runtime

WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=web-build /app/dist ./dist
COPY src ./src
COPY scripts ./scripts
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY licenses/RAILPACK-MIT.txt licenses/SHARP-LIBVIPS-THIRD-PARTY-NOTICES.md ./licenses/
RUN mkdir -p /app/licenses \
  && cp /usr/share/common-licenses/LGPL-3 /app/licenses/LGPL-3.0.txt \
  && cp /usr/share/common-licenses/GPL-3 /app/licenses/GPL-3.0.txt \
  && dpkg-query -W -f='${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' | sort > /app/licenses/DEBIAN-PACKAGES.tsv \
  && awk -F '\t' 'NF == 4 && $3 != "" && $4 != "" { printf "https://sources.debian.org/src/%s/%s/\n", $3, $4 }' /app/licenses/DEBIAN-PACKAGES.tsv | sort -u > /app/licenses/DEBIAN-SOURCE-URLS.txt
RUN npm run verify:bundled

ENV NODE_ENV=production
EXPOSE 4310
CMD ["node", "src/control/main.ts"]

FROM docker:28.5.2-cli AS docker-cli

FROM node:24.15.0-bookworm-slim AS agent-downloads

ARG TARGETARCH
ARG RAILPACK_VERSION=0.46.1
ARG BUILDX_VERSION=0.39.1
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl tar; \
    rm -rf /var/lib/apt/lists/*; \
    case "${TARGETARCH}" in \
      amd64) railpack_target=x86_64-unknown-linux-musl; railpack_sha=3430e5a918f53b8a55aa3a9ee7f8265c1438947ecc587bc7491397cf1d372a60 ;; \
      arm64) railpack_target=arm64-unknown-linux-musl; railpack_sha=caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba ;; \
      *) echo "unsupported Linux architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    railpack_archive="railpack-v${RAILPACK_VERSION}-${railpack_target}.tar.gz"; \
    curl --fail --show-error --silent --location --output /tmp/railpack.tar.gz "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/${railpack_archive}"; \
    echo "${railpack_sha}  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin; \
    test -x /usr/local/bin/railpack; \
    case "${TARGETARCH}" in \
      amd64) buildx_arch=amd64; buildx_sha=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4 ;; \
      arm64) buildx_arch=arm64; buildx_sha=05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8 ;; \
      *) echo "unsupported Linux architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl --fail --show-error --silent --location --output /tmp/docker-buildx "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-${buildx_arch}"; \
    echo "${buildx_sha}  /tmp/docker-buildx" | sha256sum -c -; \
    install -D -m 0755 /tmp/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx; \
    rm -f /tmp/railpack.tar.gz /tmp/docker-buildx

FROM runtime AS agent

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=agent-downloads /usr/local/bin/railpack /usr/local/bin/railpack
COPY --from=agent-downloads /usr/local/lib/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
COPY --from=agent-downloads /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

FROM runtime AS control
