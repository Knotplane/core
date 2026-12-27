#!/usr/bin/env bash
# A read-only verification is the default. A controlled move needs a separate,
# explicit value so a copied command cannot trigger failover unexpectedly.
set -Eeuo pipefail
IFS=$'\n\t'

action=${1:-verify}
case $action in verify|failover) ;; *) echo 'usage: recovery-drill.sh [verify|failover]' >&2; exit 2;; esac
command -v pcs >/dev/null || { echo 'pcs is required' >&2; exit 1; }

pcs status --full
pcs property config | grep -Eq 'stonith-enabled=.*true' || { echo 'STONITH is not enabled' >&2; exit 1; }
pcs stonith status --full | grep -Eq 'Started|running' || { echo 'no active STONITH resource' >&2; exit 1; }
pcs resource config knotplane-stack >/dev/null
pcs resource config knotplane-postgres-router >/dev/null

if [[ $action == verify ]]; then
  echo 'HA verification passed. No cluster state changed.'
  exit 0
fi

[[ ${KNOTPLANE_HA_DRILL:-} == failover ]] || { echo 'set KNOTPLANE_HA_DRILL=failover to move resources' >&2; exit 1; }
target=${2:?provide the target Pacemaker node for the controlled move}
[[ $target =~ ^[A-Za-z0-9_.-]+$ ]] || { echo 'invalid target node' >&2; exit 1; }

pcs resource move knotplane-stack "$target" --wait=180
pcs resource move knotplane-postgres-router "$target" --wait=120
pcs status --full
read -r -p 'Validate the admin URL and application routes, then press Enter to clear temporary moves. ' _
pcs resource clear knotplane-stack
pcs resource clear knotplane-postgres-router
