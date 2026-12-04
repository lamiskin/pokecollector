#!/bin/sh
set -eu

# Point nginx's resolver at this container's own DNS server, so the backend is
# found by name on each request even after its container is recreated with a
# new address (nginx.conf: `set $pc_backend` / `proxy_pass $pc_backend`).
#
# Docker's embedded DNS is 127.0.0.11, which the shipped snippet already uses;
# Podman's network DNS sits on the network gateway. Both are the first
# `nameserver` in /etc/resolv.conf. With none there, the shipped default stays.

target=/etc/nginx/snippets/pc-backend-resolver.conf
nameserver="$(awk '$1 == "nameserver" { print $2; exit }' /etc/resolv.conf 2>/dev/null || true)"

case "${nameserver}" in
  "") exit 0 ;;
  *:*) nameserver="[${nameserver}]" ;;
esac

printf 'resolver %s valid=10s ipv6=off;\n' "${nameserver}" > "${target}"
echo "configure-backend-resolver: nginx resolves the backend through ${nameserver}"
