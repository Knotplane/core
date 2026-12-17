# Third-party notices

Knotplane Core is maintained by the Knotplane contributors and published at
<https://github.com/Knotplane/core>. Third-party components remain the property
of their respective copyright holders.

Knotplane source files are licensed under Apache-2.0. This document identifies
notable third-party components used to build or distribute Knotplane. It is an
engineering inventory, not a substitute for the license text distributed by
each component. The exact npm dependency graph is recorded in
`package-lock.json`.

## npm dependencies

The control and agent images include the production dependencies declared in
`package.json`: Hono 4.x, SimpleWebAuthn Server 14.2.0, TanStack Router 1.x,
React and React DOM 19.x, Playwright Core 1.x, and Sharp 0.34.x, plus their
transitive dependencies. Vite 8.x, TypeScript 5.x, and the React Vite plugin
6.x are used only in the separate web-build stage. Exact resolved versions and
SPDX identifiers are recorded in `package-lock.json`.

`sharp` is Apache-2.0 and uses prebuilt `libvips` binaries on supported
platforms. The `@img/sharp-libvips-*` packages in the lockfile are
LGPL-3.0-or-later. A distributor of a built image must preserve the applicable
third-party notices and provide the required license material for the exact
artifacts included in that image.

`lightningcss`, pulled through the web build toolchain, is MPL-2.0. Knotplane
does not modify its source. If an MPL-covered file is modified and distributed,
the MPL terms for that file apply.

## Container images and bundled tools

The release workflow builds on the Node 24.15.0 Debian Bookworm image. The
agent image also includes Docker CLI 28.5.2 and Buildx 0.39.1, which are
Apache-2.0, and Railpack 0.46.1, which is MIT. The media-worker uses Debian
Bookworm's `chromium` package rather than Microsoft's prebuilt Playwright
browser image. Copyright files for Chromium and every installed Debian package
are retained at `/usr/share/doc/<package>/copyright` in the published image.
The exact package inventory is available with `dpkg-query -W`; corresponding
Debian source packages and source terms are available at
<https://sources.debian.org/>.

The media-worker includes `playwright-core` 1.57.x under Apache-2.0. Its exact
third-party notice file is retained at
`/app/node_modules/playwright-core/ThirdPartyNotices.txt`, and its source and
NOTICE are at <https://github.com/microsoft/playwright>. `sharp` 0.34.x is
Apache-2.0. Its platform-specific `@img/sharp-libvips-*` dependency is
LGPL-3.0-or-later and retains its installed package notices. The upstream
sharp-libvips notices and corresponding source material are at
<https://github.com/lovell/sharp-libvips/blob/main/THIRD-PARTY-NOTICES.md> and
<https://github.com/lovell/sharp-libvips>.

Every Control and Agent image includes `/app/LICENSE` and
`/app/THIRD_PARTY_NOTICES.md`. The Agent also includes the exact Railpack 0.46.1
MIT license text at `/app/licenses/RAILPACK-MIT.txt`. Docker CLI 28.5.2 and
Buildx 0.39.1 are covered by the Apache-2.0 text at `/app/LICENSE`.

Knotplane releases should publish an SBOM and notices generated for the exact
image digests. Those release artifacts are the authoritative inventory for the
operating-system packages and browser binaries actually distributed.

## Services obtained separately

Traefik, PostgreSQL, Valkey, MySQL, and MariaDB are configured as separately
obtained upstream images. They are not embedded in the Knotplane control or
agent images. Their upstream licenses include MIT, the PostgreSQL License,
BSD-3-Clause, and GPL-2.0. Operators must review the license and notice terms
for the exact images they select.

## Sources

- Node.js, <https://github.com/nodejs/node>
- Docker CLI, <https://github.com/docker/cli>
- Docker Buildx, <https://github.com/docker/buildx>
- Railpack, <https://github.com/railwayapp/railpack>
- Playwright, <https://github.com/microsoft/playwright>
- Sharp and libvips, <https://github.com/lovell/sharp>
- Traefik, <https://github.com/traefik/traefik>
- PostgreSQL, <https://www.postgresql.org/about/licence/>
- Valkey, <https://github.com/valkey-io/valkey>
- MySQL, <https://github.com/mysql/mysql-server>
- MariaDB, <https://github.com/MariaDB/server>
