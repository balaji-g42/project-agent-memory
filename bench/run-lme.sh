#!/bin/bash
set -u
: "${PAM_REPO:?}" "${LLM_URL:?}" "${LLM_KEY_FILE:?}"
READER=${READER:-gpt-4.1-mini}
OUT=${1:-results/lme.jsonl}
export PAM_URL=http://127.0.0.1:18000 PAM_TOKEN_FILE=secrets/pam_token.txt LLM_URL LLM_KEY_FILE
mkdir -p results
echo "start $(date -Is) out=$OUT"
ok=0
for try in 1 2 3; do
    if node "$PAM_REPO/bench/run.mjs" --format longmemeval --data data/longmemeval/longmemeval_s_cleaned.json --out "$OUT" --concurrency "${CONCURRENCY:-8}"--reader "$READER"; then ok=1; break; fi
    echo "runner failed (try $try) $(date -Is)"; sleep 60
done
[ "$ok" = 1 ] || { echo "FAILED: runner gave up, scorer not started $(date -Is)"; exit 1; }
echo "answers done: $(wc -l < "$OUT") lines $(date -Is)"
rm -f "$OUT.eval-results-gpt-4o"
OPENAI_BASE_URL="$LLM_URL/v1" OPENAI_API_KEY="$(cat "$LLM_KEY_FILE")" \
    .venv/bin/python data/longmemeval/repo/src/evaluation/evaluate_qa.py gpt-4o "$OUT" data/longmemeval/longmemeval_s_cleaned.json 2>&1 | grep -vE '^\{'
echo "DONE $(date -Is) scorer exit=${PIPESTATUS[0]}"
