#!/bin/bash
H=$HOME/.dispatch/mlxserve-eval/harness
LIMIT=3
quiet() { local ok=0; while [ $ok -lt 4 ]; do l=$(sysctl -n vm.loadavg | awk '{print int($2)}'); if [ "$l" -lt "$LIMIT" ]; then ok=$((ok+1)); else ok=0; fi; sleep 15; done; }
run() { quiet; echo "=== $(date +%T) load=$(sysctl -n vm.loadavg) $*"; "$H/run_cell.sh" "$@" 2>&1 | grep --line-buffered -E '^(load|\{"engine)'; }
run mlx-serve 1m q2-main
run mlx-serve 512k q2-main
run llama 512k q2-cloudless
run mlx-serve 1m q2-no-mtp --no-mtp
run mlx-serve 512k q2-main
run mlx-serve 1m q2-main
run mlx-serve 256k q2-ceiling48 --gpu-ceiling-gib 48
echo "=== done $(date +%T)"
