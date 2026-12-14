#!/bin/bash
# Usage: run_cell.sh ENGINE LABEL TAG [extra server args...]
# Starts a fresh server sized to LABEL's window, measures load, runs bench.py, stops the server.
set -u
ENGINE=$1; LABEL=$2; TAG=$3; shift 3
ROOT=$HOME/.dispatch/mlxserve-eval
H=$ROOT/harness
PROMPT=$ROOT/prompts/$LABEL.json
OUT=$ROOT/results/results.jsonl
mkdir -p $ROOT/results $ROOT/logs
WINDOW=$(python3 -I -c "import json,sys; print(json.load(open(sys.argv[1]))['window'])" "$PROMPT")
PORT=18234
export BASE_USED=$(python3 -I -c "import sys; sys.path.insert(0, '$H'); from bench import sys_used_bytes; print(sys_used_bytes())")
LOG=$ROOT/logs/$ENGINE-$LABEL-$TAG.log
if [ "$ENGINE" = mlx-serve ]; then
  $ROOT/src/zig-out/bin/mlx-serve --model $ROOT/models/qwen4-oq4e-mtp --host 127.0.0.1 --port $PORT \
    --ctx-size $WINDOW --max-concurrent 1 --warmup-full --timeout 3600 --metrics --log-file $LOG "$@" > $LOG.stdout 2>&1 &
else
  # Cloudless's buildServerArgs for Metal b12973, workstation tier, no mmproj (so its ngram-mod flags apply;
  # with the catalog's mmproj Cloudless turns ngram-mod off, so it is left off here: see NOTE below).
  $ROOT/llama/llama-b12973/llama-server --model $ROOT/models/qwen4-gguf/Qwen4-35B-A3B-Q4_K_M.gguf \
    --host 127.0.0.1 --port $PORT --ctx-size $WINDOW --jinja -ngl 99 --flash-attn on --parallel 1 \
    --cache-reuse 256 --cache-ram 4096 --no-ui "$@" > $LOG 2>&1 &
fi
PID=$!
T0=$(python3 -c 'import time; print(time.time())')
READY=0
for i in $(seq 1 1800); do
  if ! kill -0 $PID 2>/dev/null; then echo "server exited during load"; break; fi
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/health)
  if [ "$code" = 200 ]; then READY=1; break; fi
  sleep 1
done
T1=$(python3 -c 'import time; print(time.time())')
LOAD=$(python3 -c "print(round($T1-$T0,1))")
echo "{\"engine\":\"$ENGINE\",\"tag\":\"$TAG\",\"label\":\"$LABEL\",\"event\":\"load\",\"ready\":$READY,\"load_s\":$LOAD,\"args\":\"$*\"}" >> $OUT
echo "load $ENGINE $LABEL ready=$READY ${LOAD}s"
if [ $READY = 1 ]; then
  curl -s http://127.0.0.1:$PORT/v1/models | head -c 600; echo
  python3 -I $H/bench.py $ENGINE http://127.0.0.1:$PORT $PROMPT $PID $OUT --tag "$TAG" ${TURNS:+--turns $TURNS}
fi
if [ "$ENGINE" = mlx-serve ] && [ $READY = 1 ]; then curl -s http://127.0.0.1:$PORT/metrics.json > $ROOT/logs/$ENGINE-$LABEL-$TAG.metrics.json; fi
kill $PID 2>/dev/null; for i in $(seq 1 60); do kill -0 $PID 2>/dev/null || break; sleep 1; done; kill -9 $PID 2>/dev/null
wait $PID 2>/dev/null
sleep 5
