#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'

config=${1:-/etc/knotplane/ha.env}
template=${2:-"$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)/postgres/haproxy.cfg.template"}
output=${3:-/etc/knotplane/postgres-router.cfg}

[[ -r $config && ! -L $config && -r $template ]] || { echo 'config or template is unavailable' >&2; exit 1; }
vip=''
endpoints=''
while IFS='=' read -r key value || [[ -n ${key:-} ]]; do
  [[ -z $key || $key == \#* ]] && continue
  [[ $key == KNOTPLANE_HA_* && $key =~ ^[A-Z0-9_]+$ && $value != *$'\n'* && $value != *$'\r'* ]] || { echo "invalid configuration line for $key" >&2; exit 1; }
  case $key in
    KNOTPLANE_HA_POSTGRES_VIP) vip=$value ;;
    KNOTPLANE_HA_PATRONI_ENDPOINTS) endpoints=$value ;;
  esac
done < "$config"

[[ $vip =~ ^[A-Za-z0-9.:-]+$ ]] || { echo 'invalid PostgreSQL VIP' >&2; exit 1; }
IFS=, read -r -a peers <<< "$endpoints"
(( ${#peers[@]} >= 3 )) || { echo 'three etcd/Patroni node addresses are required' >&2; exit 1; }
servers=''
for peer in "${peers[@]}"; do
  host=${peer%:*}
  [[ $host =~ ^[A-Za-z0-9.-]+$ ]] || { echo 'invalid Patroni host' >&2; exit 1; }
  printf -v servers '%s  server patroni-%s %s:5432 check port 8008\n' "$servers" "${host//./-}" "$host"
done

tmp=$(mktemp "${output}.tmp.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
while IFS= read -r line || [[ -n $line ]]; do
  if [[ $line == '{{PATRONI_SERVERS}}' ]]; then
    printf '%s' "$servers"
  else
    printf '%s\n' "${line//\{\{POSTGRES_VIP\}\}/$vip}"
  fi
done < "$template" > "$tmp"
install -m 0600 "$tmp" "$output"
