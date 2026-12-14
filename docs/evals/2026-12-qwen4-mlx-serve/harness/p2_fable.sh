#!/bin/bash
# Fable-5 distill vs base Qwen4 (Unsloth UD-Q4_K_M) on llama.cpp b12973, same flags and sampling.
R=$HOME/.dispatch/mlxserve-eval
H=$R/harness
BASE=$R/models/unsloth-gguf/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf
ENGRAM=$R/models/unsloth-gguf/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf
FABLE=$R/models/fable-gguf/Qwen4-35B-A3B-Fable-5-Coding-Distilled-GGUF-Q4_K_M.gguf
OUT=$R/results/fable_coding.jsonl
export SAMPLING='{"temperature":0.7,"top_p":0.95,"top_k":20}'
source "$H/quiet.sh"
code() { # TAG then extra args
  quiet
  local tag=$1; shift
  echo "=== $(date +%T) load=$(sysctl -n vm.loadavg) coding $tag"
  $R/llama/llama-b12973/llama-server "$@" --host 127.0.0.1 --port 18251 --ctx-size 32768 --jinja -ngl 99 \
    --flash-attn on --parallel 1 --no-ui > $R/logs/coding-$tag.log 2>&1 &
  local pid=$!
  for i in $(seq 1 600); do kill -0 $pid 2>/dev/null || { echo "server exited"; return; }
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18251/health)" = 200 ] && break; sleep 1; done
  python3 -I $H/coding_eval.py http://127.0.0.1:18251 $tag $OUT --samples 2 --max-tokens 16384
  kill $pid; wait $pid 2>/dev/null; sleep 5
}
code base-ud-q4km --model $BASE
code fable-q4km --model $FABLE --ple $ENGRAM
quiet; echo "=== $(date +%T) needle 128k"
GGUF=$BASE $H/run_cell2.sh llama 128k p2-base-ud 2>&1 | grep -E '^(load|\{"engine)'
quiet; GGUF=$FABLE $H/run_cell2.sh llama 128k p2-fable --ple $ENGRAM 2>&1 | grep -E '^(load|\{"engine)'
quiet; echo "=== $(date +%T) 32 GB candidate: lazy engram, 8-bit KV, 128K"
GGUF=$BASE $H/run_cell2.sh llama 128k p2-base-lazy-q8 -lzm on --cache-type-k q8_0 --cache-type-v q8_0 2>&1 | grep -E '^(load|\{"engine)'
echo "=== done $(date +%T)"
