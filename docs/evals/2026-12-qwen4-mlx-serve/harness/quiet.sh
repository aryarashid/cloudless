# Sourced by the Phase 2 scripts. bench.lock pauses new cells while another GPU test runs. A quiet Mac: 1-min load under 12 and GPU under 10% busy, 4 checks in a row 15 s apart.
gpu_busy() { ioreg -r -d 1 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"=[0-9]*' | head -1 | cut -d= -f2; }
quiet() {
  local ok=0
  while [ $ok -lt 4 ]; do
    l=$(sysctl -n vm.loadavg | awk '{print int($2)}'); g=$(gpu_busy); g=${g:-0}
    if [ "$l" -lt ${LOAD_MAX:-12} ] && [ "$g" -lt ${GPU_MAX:-10} ] && [ ! -e "$HOME/.dispatch/mlxserve-eval/bench.lock" ]; then ok=$((ok + 1)); else ok=0; fi
    sleep 15
  done
  echo "--- quiet $(date +%T) load=$l gpu=$g%"
}
