#!/bin/bash
# Phase 2 cells: the per-tier settings Cloudless will ship, with Cloudless's sampling.
# Each cell waits for a quiet Mac (1-min load < LIMIT for a minute).
H=$HOME/.dispatch/mlxserve-eval/harness
M=$HOME/.dispatch/mlxserve-eval/models
LIMIT=${LIMIT:-12}
export SAMPLING='{"temperature":0.7,"top_p":0.95,"top_k":20}'
source "$H/quiet.sh"
run() { quiet; echo "=== $(date +%T) load=$(sysctl -n vm.loadavg) $*"; "$H/run_cell2.sh" "$@" 2>&1 | grep --line-buffered -E '^(load|\{"engine)'; }
Q4=$M/qwen4-oq4e-mtp
Q6=$M/qwen4-oq6e-mtp
# 64 GB tier (GPU limit 48 GiB): automatic 256K unquantized, maximum 512K with 8-bit KV.
[ -n "$SKIP_FIRST" ] || MLXMODEL=$Q4 run mlx-serve 128k p2-q4-kvoff
MLXMODEL=$Q4 run mlx-serve 128k p2-q4-kv8 --kv-quant 8
MLXMODEL=$Q4 run mlx-serve 256k p2-q4-64gb --gpu-ceiling-gib 48 --kv-quant off
MLXMODEL=$Q4 run mlx-serve 512k p2-q4-64gb-kv8 --gpu-ceiling-gib 48 --kv-quant 8
# 96 GB tier (80 GiB): automatic 512K unquantized, maximum 1M with 8-bit KV.
MLXMODEL=$Q6 run mlx-serve 128k p2-q6-kvoff
MLXMODEL=$Q6 run mlx-serve 512k p2-q6-96gb --gpu-ceiling-gib 80 --kv-quant off
MLXMODEL=$Q6 run mlx-serve 1m p2-q6-96gb-kv8 --gpu-ceiling-gib 80 --kv-quant 8
# 128 GB tier: 1M unquantized.
MLXMODEL=$Q6 run mlx-serve 1m p2-q6-kvoff --kv-quant off
# llama.cpp fallback with 8-bit KV (Mac App Store, older macOS).
run llama 256k p2-llama-q8kv --cache-type-k q8_0 --cache-type-v q8_0
run llama 512k p2-llama-q8kv --cache-type-k q8_0 --cache-type-v q8_0
# Reference again, to measure drift in the background load over the run.
MLXMODEL=$Q4 run mlx-serve 128k p2-q4-kvoff-ref-end
echo "=== done $(date +%T)"
