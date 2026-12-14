#!/bin/sh
# Runs effort_levels.py against the shipped mlx-serve release, then llama-server b12973.
set -u
ROOT=$HOME/.dispatch/mlxserve-eval
H=$ROOT/harness
KEY=$(python3 -I -c 'import secrets; print(secrets.token_hex(16))')
export K="$KEY"
$ROOT/release/x/mlx-serve-macos-arm64/mlx-serve --model $ROOT/models/qwen4-oq4e-mtp --host 127.0.0.1 --port 18631 \
  --ctx-size 32768 --max-concurrent 1 --timeout 3600 --api-key-env K --api-key-strict > $ROOT/logs/effort-mlx.log 2>&1 &
PID=$!
for i in $(seq 1 120); do curl -sf http://127.0.0.1:18631/health >/dev/null && break; sleep 2; done
echo "### mlx-serve"
python3 -I $H/effort_levels.py mlx http://127.0.0.1:18631 "$KEY"
kill $PID; wait $PID 2>/dev/null
$ROOT/llama/llama-b12973/llama-server --model $ROOT/models/qwen4-gguf/Qwen4-35B-A3B-Q4_K_M.gguf \
  --host 127.0.0.1 --port 18632 --ctx-size 32768 --jinja -ngl 99 --flash-attn on --parallel 1 \
  --cache-reuse 256 --cache-ram 4096 --no-ui > $ROOT/logs/effort-llama.log 2>&1 &
PID=$!
for i in $(seq 1 120); do curl -sf http://127.0.0.1:18632/health >/dev/null && break; sleep 2; done
echo "### llama-server"
python3 -I $H/effort_levels.py llama http://127.0.0.1:18632
kill $PID; wait $PID 2>/dev/null
echo done
