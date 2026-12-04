#!/bin/bash
set -u
: "${PAM_REPO:?}" "${LLM_URL:?}" "${LLM_KEY_FILE:?}"
READER=${READER:-gpt-4.1-mini}
SIZE=${1:-100K}
export PAM_URL=http://127.0.0.1:18000 PAM_TOKEN_FILE=secrets/pam_token.txt LLM_URL LLM_KEY_FILE
OUT=$PWD/results/beam/$SIZE
mkdir -p "$OUT"
echo "start $(date -Is)"
convs=$(ls data/beam/repo/chats/$SIZE | grep -E '^[0-9]+$' | sort -n)
for n in $convs; do
    node "$PAM_REPO/bench/run.mjs" --format beam --data data/beam/repo/chats/$SIZE --out "$OUT" --convs $n --k 20 --reader "$READER" 2> "$OUT/run-$n.log" &
    while [ "$(jobs -rp | wc -l)" -ge 10 ]; do wait -n; done
done
wait
echo "answers: $(ls "$OUT"/*/pam.json 2>/dev/null | wc -l)/$(echo $convs | wc -w) $(date -Is)"
cd data/beam/repo
../../../beam-venv/bin/python -m src.evaluation.run_evaluation --input_directory "$OUT" --chat_size $SIZE --start_index 0 --end_index $(echo $convs | wc -w) --max_workers 10 --allowed_result_files pam.json
cd "$OUT"
python3 - <<EOF
import json, glob
keys = ["abstention", "contradiction_resolution", "event_ordering", "information_extraction", "instruction_following",
        "knowledge_update", "multi_session_reasoning", "preference_following", "summarization", "temporal_reasoning"]
per = {k: [] for k in keys}
for f in glob.glob("*/evaluation-pam.json"):
    d = json.load(open(f))
    for k in keys:
        per[k].append(sum(x["tau_norm"] if k == "event_ordering" else x["llm_judge_score"] for x in d[k]) / len(d[k]))
avg = {k: sum(v) / len(v) for k, v in per.items()}
for k in keys: print(f"{k}: {100*avg[k]:.1f}")
print(f"AVERAGE: {100*sum(avg.values())/len(avg):.1f}")
EOF
echo "DONE $(date -Is)"
