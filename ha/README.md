# Knotplane HA profile

This is an opt-in, two-site active/passive Control Plane profile and a separate
three-node PostgreSQL profile. The ordinary Compose installation remains a
single-host deployment. Do not add this overlay to an existing host until a
recovery drill has succeeded on isolated infrastructure.

## Why the profile owns the whole control stack

Knotplane currently stores Control metadata and encryption keys in SQLite and
uses a host-local Docker Agent socket. A second active Control instance would
write the same state and could issue Docker operations concurrently. Pacemaker
therefore promotes exactly one replicated filesystem, assigns a virtual IP,
then starts Control, Agent, and Ingress together. A STONITH device must finish
before the promoted filesystem or the stack can start.

This protects the Control Plane from split brain. It does not make arbitrary
application volumes portable. Stateful services require their own replication
or a restore procedure. Stateless workloads can be scheduled on further nodes
when the multi-node scheduler is available.

## Required topology

- Two Linux nodes for the Control stack, each with an independent power or
  provider fencing path.
- A third Corosync qdevice or another quorum voter. A two-node cluster without
  a quorum witness must stay stopped after a partition.
- DRBD or SAN storage promoted by Pacemaker and mounted at
  `/srv/knotplane-ha`. It contains the Control SQLite database, secret key,
  Agent socket data, routes, backups, and certificates.
- A routable Control virtual IP. Firewall rules permit only that IP for the
  public routes and administration endpoint.
- Three PostgreSQL nodes and a three-member etcd cluster for the Patroni
  profile. PostgreSQL data directories stay local to each database node.

Use an actual fencing agent for the chosen environment, such as a cloud
provider power-control agent or an IPMI/Redfish device. SSH fencing and a
manual `KNOTPLANE_HA_FENCING_CONFIRMED=1` value without an active Pacemaker
STONITH resource are rejected by the resource agent.

## Prepare the Control stack

Install Docker Compose, Pacemaker, Corosync, the chosen fencing agent, DRBD
support, and `pcs` through the OS package manager on both Control nodes. The
following commands show the required resource ordering. Substitute actual
device and node names. Configure and test the STONITH resource before creating
the Knotplane resources.

```bash
pcs property set stonith-enabled=true no-quorum-policy=stop
pcs resource create drbd-knotplane ocf:linbit:drbd drbd_resource=knotplane op monitor interval=15s
pcs resource promotable drbd-knotplane promoted-max=1 promoted-node-max=1 clone-max=2 clone-node-max=1 notify=true
pcs resource create fs-knotplane ocf:heartbeat:Filesystem device=/dev/drbd0 directory=/srv/knotplane-ha fstype=ext4
pcs resource create vip-knotplane ocf:heartbeat:IPaddr2 ip=10.0.0.20 cidr_netmask=24
install -m 0755 ha/ocf/knotplane-stack /usr/lib/ocf/resource.d/knotplane/knotplane-stack
pcs resource create knotplane-stack ocf:knotplane:knotplane-stack op monitor interval=20s timeout=30s
pcs constraint colocation add fs-knotplane with drbd-knotplane-clone INFINITY with-rsc-role=Promoted
pcs constraint order promote drbd-knotplane-clone then start fs-knotplane
pcs constraint colocation add vip-knotplane with fs-knotplane INFINITY
pcs constraint order start fs-knotplane then start vip-knotplane
pcs constraint colocation add knotplane-stack with vip-knotplane INFINITY
pcs constraint order start vip-knotplane then start knotplane-stack
```

Create `/etc/knotplane/ha.env` from `ha.env.example`, give it mode `0600`, and
change `KNOTPLANE_HA_FENCING_CONFIRMED` to `1` only after `pcs stonith status`
shows a started fencing resource. Set `KNOTPLANE_VERSION` to the installed
release or pin the three Knotplane images separately. Install the release files under
`/opt/knotplane/current`, then validate the merged Compose configuration on
each node.

```bash
docker compose --env-file /etc/knotplane/ha.env \
  -f /opt/knotplane/current/compose.release.yaml \
  -f /opt/knotplane/current/ha/compose.control-active-passive.yaml config --quiet
pcs resource enable knotplane-stack
```

Do not run `docker compose up` for the HA Control stack. Pacemaker owns it.

## Prepare highly available PostgreSQL

Run `postgres/compose.patroni.yaml` once per database node after configuring
three TLS-protected etcd members. Set the three matching Patroni REST addresses
in `KNOTPLANE_HA_PATRONI_ENDPOINTS`. Pin a reviewed Patroni and HAProxy image
by digest in the node's `ha.env`. The profile uses Patroni's synchronous mode by
default. Keeping strict synchronous mode enabled may reject writes while no
synchronous standby is available. Change that behavior only with an explicit
availability decision.

Generate the HAProxy primary router file on every router candidate.

```bash
ha/scripts/generate-postgres-router-config.sh /etc/knotplane/ha.env
install -m 0755 ha/ocf/knotplane-postgres-router /usr/lib/ocf/resource.d/knotplane/knotplane-postgres-router
pcs resource create postgres-vip ocf:heartbeat:IPaddr2 ip=10.0.0.21 cidr_netmask=24
pcs resource create knotplane-postgres-router ocf:knotplane:knotplane-postgres-router op monitor interval=10s timeout=30s
pcs constraint colocation add knotplane-postgres-router with postgres-vip INFINITY
pcs constraint order start postgres-vip then start knotplane-postgres-router
```

Application bindings must use the PostgreSQL virtual IP or a DNS name resolving
to it. Do not bind workloads directly to a Patroni member.

## Recovery drill

Run a read-only check first.

```bash
ha/scripts/recovery-drill.sh verify
```

In a maintenance window, test a controlled move. The script checks active
STONITH, resource definitions, and waits for each move. It does not fence a
node by itself.

```bash
KNOTPLANE_HA_DRILL=failover ha/scripts/recovery-drill.sh failover node-b
```

Check the Control URL through the virtual IP, an application route, the
PostgreSQL router's `/primary` health result, and a write/read transaction.
After the drill, record recovery time and the last verified restore point.

## Boundaries

- This profile has no production verification in this repository.
- DRBD replication and the Pacemaker fence agent must be tested against the
  selected host or cloud provider before relying on automatic recovery.
- A successful Control failover does not reconstruct local application volumes
  on the previously inactive node.
- Patroni requires an authenticated, network-protected DCS. Put etcd on a
  separate quorum domain and rotate its credentials and certificates.
