#!/bin/bash
# Re-runs the matrix, starting each cell only after the Mac has been quiet (1-min load < LIMIT) for a minute.
# Every record carries the load average, so a cell that got busy mid-run can be spotted and redone.
H=$HOME/.dispatch/mlxserve-eval/harness
LIMIT=${LIMIT:-10}
quiet() {
  local ok=0
  while [ $ok -lt 4 ]; do
    l=$(sysctl -n vm.loadavg | awk '{print int($2)}')
    if [ "$l" -lt "$LIMIT" ]; then ok=$((ok + 1)); else ok=0; fi
    sleep 15
  done
}
run() { quiet; echo "=== $(date +%T) load=$(sysctl -n vm.loadavg) $*"; "$H/run_cell.sh" "$@" 2>&1 | grep --line-buffered -E '^(load|\{"engine)'; }
NAXOFF="MLX_SERVE_DIAG=force-gpu-family-fallback=1"
cell() {  # cell NAME LABEL
  case $1 in
    A) run mlx-serve $2 q-main ;;
    B) run mlx-serve $2 q-no-mtp --no-mtp ;;
    C) run llama $2 q-cloudless ;;
    D) MLX_SERVE_DIAG=force-gpu-family-fallback=1 run mlx-serve $2 q-nax-off ;;
    E) run llama $2 q-draft-mtp --spec-type draft-mtp ;;
  esac
}
for x in A C B D E E D B C A; do cell $x 32k; done
for x in A C E C A; do cell $x 128k; done
cell B 128k; cell D 128k
for L in 256k 512k; do cell A $L; cell C $L; done
cell A 1m
cell B 512k
cell C 1m
echo "=== done $(date +%T)"
