# Operations console

The operations console is a break-glass, owner-only diagnostic path for a
Knotplane-managed application service. It never accepts a host name, container
ID, network name, image, or port selected by a caller.

`POST /api/v1/services/:id/console` accepts an argv-shaped `command` array.
Each call rechecks the service is desired/running, then Agent lists and inspects
the exact Docker container bearing the current instance, project, environment,
service, and revision labels. It runs one non-privileged (`1000:1000`) Docker
exec with no injected environment and a 64 KiB output bound. Jobs, resources,
the Agent/control containers, stale revisions, and stopped services are denied.

`POST /api/v1/services/:id/tunnel` is limited to the declared HTTP port of a
running web service. Agent creates a short-lived, capability-protected proxy
attached only to the management and target environment networks; it has no
published Docker port. The only host listener is Agent port 4322, published by
Compose as `127.0.0.1:${KNOTPLANE_CONSOLE_TUNNEL_PORT:-4322}:4322`.

The response's `port` is the effective host mapping (including a Compose
override such as `KNOTPLANE_CONSOLE_TUNNEL_PORT=36432`), so the CLI must use
the response value rather than assuming 4322. It is a capability for CLI use,
not browser display:

```json
{"host":"127.0.0.1","port":4322,"token":"…","expiresAt":0,"servicePort":3000,"protocol":"knotplane-tunnel/1"}
```

The CLI connects to that port and writes `Knotplane-Tunnel/1 <token>\n` before
forwarding bytes. Tokens are random, kept only in Agent memory, expire in
30 seconds to 10 minutes, and are never written to the audit log. The control
plane records only `console.executed` and `console.tunnel_opened` against the
service; commands, output, ports, and capabilities are intentionally omitted.
