# Stateless Web scaling

`scale.configure` applies only to a public Web service. A policy has one target
replica count from 0 through 16 and an optional idle timeout. After an idle stop, a
wake restores that same target count. A target of zero wakes one replica, then stops it
after the configured idle timeout. A zero target requires an idle timeout. Bots,
resources, services used through a private link, and services without a public domain
are rejected.

Every scaled public route targets a per-service wake proxy. The proxy has a fixed
environment-local upstream and a random, private wake credential. It cannot choose
an upstream from a request and it has no control-plane cookie or Docker socket. The
proxy requests a wake from the Agent over Compose's management network, then forwards
the original request to the revision alias on the environment network.

The Agent retains a stopped primary container when a service reaches zero. This
retains the pinned image and runtime environment needed for a wake after an Agent
restart. The Control Plane re-syncs policies on its periodic tick. Removing a policy
removes the proxy and restores the ordinary direct route.

Within one Agent, configure, wake, idle tick, status, and removal share one writer.
Repeated interval ticks coalesce while Docker work is pending; an idle decision is
made only when that writer runs, so an already-recorded wake cannot later be stopped
by a stale tick. Control also serializes each service's owner action with its
periodic reconciliation, preventing a stale resync from restoring a proxy after
removal.

An explicit Resource Group owns its scale policy. When that Group is deleted or
expires, Knotplane stops managing only policies still assigned to that Group,
removes their wake route, and asks the ordinary service reconciler to restore
the direct route. This cleanup is durable and retries after an Agent or
reconciler error. A policy reassigned to another active Group while a retry is
waiting is left untouched.

Replica creation waits for the normal deployment's readiness and only removes stopped
old-revision replica containers afterwards. A failed new replica does not remove the
running set. This is limited to stateless Web services. Shared volumes, queues, bots,
and databases are intentionally excluded.

The `scale` platform domain is owner-only. In a protected environment its normal
platform change approval is still required. Control records a new policy only after
the Agent has made every requested replica healthy and has published the wake route,
so a failed rollout cannot appear as an active policy.

For a Docker verification, deploy a public health endpoint, configure three replicas,
then inspect only the exact service labels. Confirm three running containers and that
the route targets `knotplane-wake-...`. Configure `replicas: 0` with an idle timeout,
wait for the Agent tick, and request the public hostname. The wake proxy waits up to
30 seconds for the backend to accept a connection before returning a failure. The
request must reach the health endpoint and the exact
same three labelled replicas must be running. Deploy a later revision and verify the
new replicas become healthy before stopped old-revision replicas are removed.
