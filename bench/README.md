# Benchmarks

PAM on three long-term memory benchmarks: LoCoMo, LongMemEval_S and BEAM. Each conversation is loaded into its own PAM project through PAM-server. For each question, PAM retrieves memories (`memory_read`), and an LLM answers from them. Scoring uses each benchmark's own scorer, except LoCoMo, where `run.mjs` judges with its own prompt.

Results are in the main [README](../README.md#benchmarks-preliminary).

## Requirements

- Linux or WSL2 with Docker Compose and an NVIDIA GPU with the NVIDIA Container Toolkit. TEI embeds on the GPU; the image tag `86-1.10` is for compute capability 8.6 GPUs (RTX 30xx). For other GPUs or CPU only, pick the matching tag from the [TEI README](https://github.com/huggingface/text-embeddings-inference).
- Node.js 20 or newer, Python 3.12 with `venv`, `git`, `openssl`.
- An OpenAI-compatible chat endpoint and key. `run.mjs` calls `$LLM_URL/v1/chat/completions`. Our runs used [Requesty](https://requesty.ai), where model names need the `openai/` prefix (for example `openai/gpt-4.1-mini`).

## 1. Working folder

Keep data, secrets and results outside the repo.

```bash
export PAM_REPO=/path/to/project-agent-memory
mkdir -p ~/pam-bench/secrets ~/pam-bench/data && cd ~/pam-bench
cp $PAM_REPO/bench/{compose.yml,nginx.conf,run-locomo.sh,run-lme.sh,run-beam.sh} .
for s in postgres_password prest_jwt_key pam_server_key; do openssl rand -hex 32 > secrets/$s.txt; done
printf '%s' 'YOUR_LLM_KEY' > secrets/llm_key.txt
chmod 600 secrets/*
```

## 2. Data

```bash
mkdir -p data/locomo data/longmemeval
curl -L -o data/locomo/locomo10.json https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json
curl -L -o data/longmemeval/longmemeval_s_cleaned.json https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json
git clone https://github.com/xiaowu0162/LongMemEval data/longmemeval/repo   # scorer; we used commit 9e0b455
git clone https://github.com/mohammadtavakoli78/BEAM data/beam/repo          # chats and scorer; we used commit b2da22e
```

## 3. Stack

The image is built with `PAM_BENCH=true`, which turns bans, kick-offs and the secret scan off. Never deploy it.

```bash
docker compose up -d postgres prest tei
pam() { docker compose run --rm --no-deps --entrypoint sh pam-server -c "export PREST_JWT_KEY=\$(cat /run/secrets/prest_jwt_key) PAM_SERVER_KEY=\$(cat /run/secrets/pam_server_key); node dist/server/index.js $*"; }
pam migrate
pam user add bench --projects '*:rw' | sed -n 's/^token: //p' > secrets/pam_token.txt
docker compose up -d
```

- `migrate` runs once; the three PAM-server copies start with `serve --skip-migrate`.
- Optional, for faster loading: `docker compose exec postgres psql -U postgres -d memory -c 'DROP INDEX IF EXISTS memory_points_embedding_idx'`. Searches inside one project do not use the HNSW index, and it only costs insert time. A later `migrate` creates it again.
- Postgres runs with `synchronous_commit=off`: fast, but a crash can lose the last writes. Fine for a benchmark; do not copy it to production.

## 4. Scorers

LongMemEval:

```bash
python3 -m venv .venv && .venv/bin/pip install openai backoff tqdm numpy
```

The scorer asks for `gpt-4o-2024-08-06` with `max_tokens` 10. For Requesty, change the model name in `model_zoo` (src/evaluation/evaluate_qa.py) to `openai/gpt-4o-2024-08-06` and `max_tokens` to 16, because Requesty's minimum is 16.

BEAM:

```bash
python3 -m venv beam-venv
beam-venv/bin/pip install --index-url https://download.pytorch.org/whl/cpu torch
beam-venv/bin/pip install langchain-openai sentence-transformers nltk rouge_score scipy json_repair pandas
```

The BEAM scorer judges with `gpt-4.1-mini` through `src/llm.py`, and it builds clients for llama and qwen at import time even though it never calls them. In `data/beam/repo`:

- `src/llm.py`: set the `gpt_llm_obj` `model_url` to your endpoint (for example `https://router.requesty.ai/v1`) and `model_name` to the name it expects (`openai/gpt-4.1-mini` on Requesty).
- `src/llms_config.json`: set `gpt.api_key` to your key. Give `llama` and `qwen` any non-empty `api_key`, `model_url` and `model_name`, or the import fails.

## 5. Run

All three scripts run from the working folder and need `PAM_REPO`, `LLM_URL` and `LLM_KEY_FILE`. `READER` and `JUDGE` set the model names.

```bash
export LLM_URL=https://router.requesty.ai LLM_KEY_FILE=secrets/llm_key.txt
READER=openai/gpt-4.1-mini JUDGE=openai/gpt-4o-2024-08-06 bash run-locomo.sh
READER=openai/gpt-4.1-mini bash run-lme.sh results/lme.jsonl
READER=openai/gpt-4.1-mini bash run-beam.sh 100K
```

- Long runs: start them with `setsid nohup bash run-....sh > results/x.log 2>&1 < /dev/null &`. Plain `nohup` inside `wsl -e` dies when the WSL call returns.
- All three resume: LoCoMo skips answered questions, LongMemEval skips answered question ids, and BEAM skips conversations that already have `pam.json`. BEAM writes a conversation's answers only when that conversation finishes.
- Each run sends every question to a paid model. Our costs on Requesty were about $1 for LoCoMo, $1.05 for the LongMemEval answers plus under $0.70 for its gpt-4o scoring, and $1.18 for the BEAM 100K answers.

## Settings used for the published numbers

| | LoCoMo | LongMemEval_S | BEAM 100K |
|---|---|---|---|
| Questions | 1,540 (category 5 excluded) | 500 | 400 (20 chats) |
| Memory unit | one turn, with session date | one turn, with session date | one message, with its time anchor |
| Embeddings | nomic-embed-text-v1.5 on TEI, no task prefix | same | same |
| Retrieved | top 20 | top 20, sorted by time | top 20, in conversation order |
| Answer model | gpt-4.1-mini | gpt-4.1-mini | gpt-4.1-mini |
| Answer prompt | short answer, `run.mjs` | the LongMemEval step-by-step prompt | the official BEAM RAG prompt |
| Judge | gpt-4o-2024-08-06, `run.mjs` prompt | gpt-4o-2024-08-06, official `evaluate_qa.py` | gpt-4.1-mini, official `run_evaluation` |
