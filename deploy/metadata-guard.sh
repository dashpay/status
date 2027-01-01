#!/bin/sh
# Only the agent's bridge may reach the instance metadata service, which hands
# out the host's AWS role. Every other container on a Docker network is refused,
# one added later too. The host itself is not affected, its traffic is not
# forwarded; nor is a container with network_mode: host, so there must be none.
# Usage: metadata-guard.sh on|off|status      (root; README, "AWS credentials on the host")
set -eu
bridge=dash-agent   # deploy/compose.yml, networks.agent
rule() { iptables -w 10 "$1" DOCKER-USER ${2:-} ! -i "$bridge" -d 169.254.169.254/32 -m comment --comment dash-status-metadata-guard -j DROP; }
case "${1:-}" in
  on)
    # Before Docker's first start the chain is not there. Docker keeps one it finds.
    iptables -w 10 -n -L DOCKER-USER >/dev/null 2>&1 || iptables -w 10 -N DOCKER-USER
    rule -C 2>/dev/null || rule -I 1 ;;
  off) while rule -C 2>/dev/null; do rule -D; done ;;
  status) if rule -C 2>/dev/null; then echo on; else echo off; exit 1; fi ;;
  *) echo "usage: $0 on|off|status" >&2; exit 2 ;;
esac
