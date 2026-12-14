#!/bin/bash
set -u
: "${PAM_REPO:?}" "${LLM_URL:?}" "${LLM_KEY_FILE:?}"
READER=${READER:-gpt-4.1-mini} JUDGE=${JUDGE:-gpt-4o-2024-08-06}
export PAM_URL=http://127.0.0.1:18000 PAM_TOKEN_FILE=secrets/pam_token.txt LLM_URL LLM_KEY_FILE
mkdir -p results
echo "start $(date -Is)"
for i in 0 1 2 3 4 5 6 7 8 9; do
    node "$PAM_REPO/bench/run.mjs" --data data/locomo/locomo10.json --out results/locomo-$i.jsonl --convs $i --reader "$READER" --judge "$JUDGE" > results/locomo-$i.sum 2> results/locomo-$i.log &
done
fail=0
for job in $(jobs -p); do wait $job || fail=$((fail+1)); done
echo "convs failed: $fail $(date -Is)"
python3 - <<EOF
import json, collections
t = collections.defaultdict(lambda: [0, 0, 0.0])
for i in range(10):
    for l in open(f"results/locomo-{i}.jsonl"):
        d = json.loads(l)
        for k in (d["category"], "ALL"):
            t[k][0] += 1; t[k][1] += d["correct"]; t[k][2] += d["f1"]
for k, (n, c, f) in sorted(t.items(), key=str):
    print(f"category {k}: n={n} judge={100*c/n:.1f}% f1={100*f/n:.1f}")
EOF
echo "DONE $(date -Is)"
