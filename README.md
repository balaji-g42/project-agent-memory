# Project Agent Memory

A TypeScript MCP (Model Context Protocol) server that gives a coding agent persistent project memory - context, decisions, progress and patterns - backed by PostgreSQL with pgvector, reached through pREST.

> **Built for Claude.** The tools, hooks, skill and tool descriptions are designed and tested with Claude (Claude Code). Other models can use the MCP tools, but they may struggle with the deferred tools, multi-step memory rules and hive workflows.

## Features

- **8 MCP tools**: `memory_create`, `memory_read`, `memory_update`, `memory_delete`, `memory_context`, `memory_graph`, `memory_admin`, `code_graph`
- **PostgreSQL with pgvector**: the server talks to Postgres through a [pREST](https://prest.dev) instance, not a direct DB connection - vectors travel over an `X-Vector` header (registered pREST queries can't carry them as URL params without hitting HTTP 414). Run it locally in Docker or on a server shared by all your machines
- **Hive memory**: any agent can browse, search and write other projects' memory. Public by default, with entry-level and project-level `private`; versioned writes, archived deletes. See [Hive memory](#hive-memory)
- **Local embeddings by default**: ONNX CPU inference in-process via `@huggingface/transformers`; no embedding service, no API key, nothing leaves the machine except the backend writes
- **Configurable vector dimension**: `VECTOR_DIM` (default 768), Matryoshka-truncated and re-normalized
- **Pluggable providers**: `onnx`, `openai` (any OpenAI-compatible endpoint - Ollama, LM Studio, vLLM, LiteLLM, OpenAI itself), `gemini`, `openrouter`
- **No silent fallbacks**: a failing provider fails the call rather than returning degraded vectors
- **Runs via `npx`**: no global install, no long-running service
- **Performance**: connection pooling (`POOL_SIZE`, shared across backends), LRU caches for embeddings and queries, cache invalidation on write

## Requirements

- Node.js 18+
- Docker for the local store, **or** a reachable PostgreSQL instance with the `vector` (pgvector) extension **and** a [pREST](https://prest.dev) instance in front of it
- Claude Code v2.1.271 or later
- No API key with the default `onnx` provider

## Install

Run one command in a terminal:

```bash
npx -y project-agent-memory@4.1.3 setup
```

On Linux x64, prefix it with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`. PAM embeds on the CPU, and without the prefix `onnxruntime-node` tries to download a GPU add-on whose link is gone, so the install fails.

The wizard runs in four steps. Answer each question with its number, or Enter for the default. Nothing is changed until you confirm in step 3. PAM installs as a Claude Code plugin only, because its hooks need it.

1. **Check this machine** - Node.js 18+, the `claude` CLI and Docker. A missing `claude` CLI stops the wizard with how to fix it.
2. **Storage** - every install is a client of a PAM-server. Your access key decides your role on the server.
   1. Local - runs PAM-server on this machine with Docker (PostgreSQL with pgvector, pREST, PAM-server and TEI), from `~/mcp/project-agent-memory/stack/pgvector/` with generated secrets. The URL is `http://localhost:8000`.
   2. PAM-server - connects to a PAM-server that already runs elsewhere. Asks its public URL, for example `https://pam.example.com` or `https://example.com/pam-server`.

   Local is the default when Docker is running, otherwise PAM-server. If `~/mcp/project-agent-memory/config.json` exists, you choose 1) replace or 2) cancel and exit.
3. **Review** - lists every file it will write and every command it will run. Answer 2) no to stop with nothing changed.
4. **Install and verify** - for Local, starts the stack and waits for PAM-server. Then it prints how to get your access key, asks for it (masked while you type), and asks your email only when no Claude login is found. It writes `config.json`, installs the plugin (`claude plugin marketplace add` and `claude plugin install`), removes old mcp-mode entries and hooks (with backups), and checks the server with a test read.

To get the access key, open `<PAM-server URL>/ui/console` and sign in. On a new Local stack, sign in as `admin` with the one-time password the wizard prints (it is also in `docker compose logs pam-server`), then set a new password and TOTP. Go to Settings > Your access key, click Create key, then Copy key. The key stays hidden there and can be copied again any time; Rotate key replaces it and Revoke ends it. Only the admin signs in to the Console; every other user gets their key from the admin.

Restart Claude Code when it prints `Done`. Running `npx -y project-agent-memory` with no arguments in a terminal, with no `config.json` yet, also starts the wizard.

Flags skip the matching question. With `--yes`, every other question takes its default.

| Flag | Values |
|---|---|
| `--target` | `local` or `pam-server` |
| `--pam-server-url` | PAM-server public URL (`pam-server` target) |
| `--pam-token` | your access key |
| `--pam-email` | your email, only needed with no Claude login |
| `--replace-memory` | replace an existing `config.json` without asking |
| `--modify` | with one or more `--pam-*` flags: change only those keys in `config.json` (old copy kept as `.bak`) |
| `--yes` | no prompts; without `--pam-token` it stops after the Console steps |

### Manual install

Setup does all of this for you. Install by hand only if you cannot run it; you need a reachable store, see [Setup](#setup) below.

#### Claude Code plugin

Bundles the MCP server, the agent skill, and memory-first session hooks (detects `git commit` and finished plan steps and gets them logged, see [Memory logging](#memory-logging)) in one install.

The repo is its own marketplace (`balaji-g42`). Inside Claude Code:

```text
/plugin marketplace add balaji-g42/project-agent-memory
/plugin install pam@balaji-g42
```

Installing from `/plugin` opens a dialog (needs Claude Code v2.1.271 or later):

| Field | Meaning |
|---|---|
| Store | `pam-server` (default) or `local` |
| PAM-server URL | `pam-server` only; `local` uses `http://localhost:8000` |
| Access key | from the Console (Settings > Create key > Copy key); masked and kept in Claude Code's secure storage |

The answers are used once: on first start, a URL and key write `~/mcp/project-agent-memory/config.json`, which is the only file PAM reads afterwards. With `local` and no key yet, Claude offers at session start to start the stack, then tells you to copy the key from the Console into `/plugin configure pam@balaji-g42`. With a missing URL or key, Claude tells you what to fill in. Change values later with `/plugin configure pam@balaji-g42` only before `config.json` exists; after that, edit it or run `npx -y project-agent-memory setup --modify --pam-token <key>`.

Updates: third-party marketplaces do not auto-update by default. Turn it on once in `~/.claude/settings.json`. If your `/plugin` screen shows an auto-update switch under **Marketplaces**, that works too:

```json
{
  "extraKnownMarketplaces": {
    "balaji-g42": {
      "source": { "source": "github", "repo": "balaji-g42/project-agent-memory" },
      "autoUpdate": true
    }
  }
}
```

Claude Code then updates PAM within about 10 minutes of your first message in a session. The new version loads after `/reload-plugins` or the next start.

Or update by hand with `/plugin marketplace update balaji-g42` then `/plugin update pam@balaji-g42`. A new plugin version is only seen when `version` in `.claude-plugin/plugin.json` changes, so bump it on every release.

For local development, load a checkout directly:

```bash
git clone https://github.com/balaji-g42/project-agent-memory
claude --plugin-dir ./project-agent-memory
```

The server, the CLI and the hooks read their settings from `~/mcp/project-agent-memory/config.json` (keys match the environment variables below, e.g. `{"PAM_SERVER_URL": "...", "PAM_TOKEN": "..."}`). A non-empty environment variable overrides the file; defaults apply when neither is set. Validate the manifest any time with `claude plugin validate .`.

Includes: `.mcp.json` (server registration), `skill/` (agent skill), `hooks/` (`SessionStart` / `UserPromptSubmit` / `PostToolUse`), `commands/memory-sync.md` (`/memory-sync`).

## Setup

### 1. Store

PAM stores memories in PostgreSQL with the `vector` (pgvector) extension. Clients talk only to PAM-server. PAM-server doesn't connect to Postgres directly - it goes through [pREST](https://prest.dev), which exposes registered SQL queries over HTTP.

`setup` with the Local store starts the whole stack in Docker from [`stack/pgvector/compose.yml`](stack/pgvector/compose.yml), copied to `~/mcp/project-agent-memory/stack/pgvector/` with generated secrets. Use the same file to deploy a shared PAM-server.

### Deploy PAM-server

1. Copy `stack/pgvector/` to the server. Write one random value into each file under `secrets/`: `postgres_password.txt`, `prest_jwt_key.txt`, `pam_server_key.txt`, `pam_auth_db_password.txt` (for example `openssl rand -hex 32 > secrets/pam_server_key.txt`).
2. Settings sit directly in `compose.yml`; only secrets live in files. Set `PAM_PUBLIC_URL` on the `pam-server` service to the URL users open, for example `https://pam.example.com` or `https://example.com/pam-server`. `PAM_ADMIN_USER` is the admin's user name, `admin` when not set.
3. `docker compose up -d`. The stack is named `pam-server`; PAM-server listens on `127.0.0.1:8000`.
4. Reverse proxy: forward the public URL to `127.0.0.1:8000`. For a sub-path, strip the prefix before forwarding (`/pam-server/call` reaches PAM-server as `/call`). The bare public URL redirects to the Console, and clients call `<public URL>/call`.
5. First sign-in: `docker compose logs pam-server` shows the one-time admin password. Open `<public URL>/ui/console`, sign in as `admin`, set a new password and TOTP.
6. Add each user in the Console (Users). The Console shows their access key once; give it to them. Rotate it there if they lose it. Each user then runs `setup` with the PAM-server target and pastes the key.

Limits in `compose.yml` fit a small host: postgres 1 CPU and 1 GB, pREST and PAM-server 0.5 CPU and 512 MB each, TEI 2 CPUs and 1 GB with 16 requests at a time.

The tables (`memory_collections`, `memory_points`, `pam_users`, `pam_roles`, `pam_tokens`) and the registered pREST queries are created by `pam-server migrate`. PAM-server runs it on every start and `setup` runs it for a local store. When several PAM-server copies share one database, run `pam-server migrate` once, then start each copy with `pam-server serve --skip-migrate`; copies migrating at the same moment fail with "tuple concurrently updated". Clients never register queries at runtime. `PREST_JWT_KEY` must match the key pREST's own config was started with (used to sign the admin bearer token for registered-query calls). If you have existing data in Qdrant, move it with [Migrating Qdrant data into Postgres](#migrating-qdrant-data-into-postgres) below.

### PAM-server (shared hive)

For a team, run PAM-server in front of pREST (the `pam-server` service in the same compose file). Only PAM-server holds `PREST_JWT_KEY`. Each user gets a token, and PAM-server checks their project role on every call.

- Issue a token: `docker compose exec pam-server node dist/server/index.js user add alice --projects my-app:rw,docs:r`. Roles are `r`, `rw` and `admin`; `*` means every project.
- Own projects: any user with a key can create a memory bank for a new project name and becomes `admin` of that project only. Names that exist, are assigned to other users or start with `personal-` are refused.
- Revoke it: `docker compose exec pam-server node dist/server/index.js token revoke <jti>`.
- Client: `npx project-agent-memory setup --target pam-server --pam-server-url https://pam.example.com --pam-token <key>`. mem then forwards every call to PAM-server and holds no pREST key.
- `code_graph` is open to every verified user on any project.
- pREST lets only two users in: `admin` (migrate and the user, role and token tables) and `pam-server-app` (memory queries only). Table endpoints are closed.
- Embeddings: the client's `EMBED_ON` key picks where text is embedded. With `local` (the default) the client embeds on its own machine (ONNX, q8 by default) and sends the vectors with each call: PAM-server answers `428` with the texts it needs, the client embeds them and repeats the call. With `server`, or when local embedding fails, PAM-server embeds with its own provider (for example TEI through `EMBEDDING_PROVIDER=openai` and `OPENAI_BASE_URL`); Console edits always embed on PAM-server. PAM-server refuses client vectors from a different `EMBEDDING_MODEL` or of the wrong size.
- Admin: `PAM_ADMIN_USER` on pam-server is the admin's user name, `admin` when not set. Only that user may purge archives, delete other users' entries, and receive a kicked-off user's public memory. The admin can be limited and flagged, but is never banned or kicked.
- Standing in the Console: under Users, the admin opens Standing to see what caused each flag, reset the standing to good (their own included), or ban a user for a set time with a reason. Kick out is under Manage. An admin ban is not lifted by a public entry and does not count towards a kick-off.
- Secret scan: a write that looks like a secret is refused. PAM-server uses the text rules of [gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 plus a few built-in patterns. Under Settings, Secret rules, the admin can upload a gitleaks `.toml` or `.json` file or add one rule. Rules that need a file path or other rules are skipped, and base64-encoded text is not decoded.
- Give and take (karma): each public entry earns 1 karma. After 3 private writes with no public share, the response carries `PAM_FORCED_SYNC` and the plugin hook asks the agent to run `/memory-sync`. Refusing the sync (reported by the hook in auto mode, or seen as the next hive read with the sync still pending) bans hive reads for 5 hours; 3 forced syncs in a row do the same. Bans double while earlier bans are active. A public entry lifts a minor ban.
- Serious flags (secret upload, access to a project with no role, memory tampering) ban at once. High (20 karma) and Highest (100 karma) halve minor bans while no serious flag is active. Minor flags expire after 90 days, serious ones after 1 year.
- Every response carries the user's standing: good, limited, very limited, at risk, or stranger. A fully private project cannot read other projects.
- Kick-off after 3 bans: PAM-server moves the user's public entries to `PAM_ADMIN_USER`, revokes their tokens and roles, and answers every call with `hive disconnected`. `user add` re-adds them with no history.
- Benchmark builds only: `docker build --build-arg PAM_BENCH=true` bakes `dist/build-flags.json`, which turns bans, kick-offs and the secret scan off (flags are still recorded). There is no runtime setting; never deploy that image.
- A ban or kick-off never stops the agent: the refusal tells it to continue with its local MEMORY.md.
- Personal memory: each user has a private project `personal-<user>` that only they and an admin can read. Its writes never count as private writes, and recall searches it right after the caller's own project.
- Postgres: pREST logs in as the non-superuser `memory`. Init triggers block DROP, ALTER TABLE and TRUNCATE. The init script runs only on a new data directory. On an existing store, `memory` is still the superuser: create a new superuser, run `ALTER ROLE memory NOSUPERUSER`, then run the functions and event triggers from `stack/pgvector/init/01-guard.sh` once as the new superuser.
- Admin sign-in (Better Auth): on first start PAM-server creates `PAM_ADMIN_USER` (default `admin`) with a temporary password printed once in its logs (`docker compose logs pam-server`). Sign in at `/ui/console` (the PAM Console), set a new password (12 characters or more), then add the TOTP key to an authenticator app. After that, sign-in needs the password and a 6-digit code. Better Auth connects to Postgres directly as the role `pam_auth`, which owns only the `auth` schema. A signed-in admin session counts as that user's token in PAM-server.
- Existing store: write a password to `secrets/pam_auth_db_password.txt` (`openssl rand -hex 32`), recreate postgres so it gets the secret (`docker compose up -d postgres`), run `docker compose exec postgres sh /docker-entrypoint-initdb.d/02-auth.sh` once, then `docker compose up -d pam-server`. Set `PAM_PUBLIC_URL` to the URL users open.

Rotate `PREST_JWT_KEY` once every client uses PAM-server: write a new key to `secrets/prest_jwt_key.txt` (`openssl rand -hex 32`), then `docker compose up -d --force-recreate prest pam-server`. User tokens are signed with `PAM_SERVER_KEY` and stay valid.

### 2. Configuration

Settings live in `~/mcp/project-agent-memory/config.json`, which `setup` writes. Keys match the names below. Minimum - everything else has a working default:

```env
PREST_URL=http://localhost:3000
PREST_JWT_KEY=change-me
```

Common settings:

```env
POOL_SIZE=10

PREST_URL=http://localhost:3000
PREST_JWT_KEY=
PREST_REGISTER_ADMIN=admin
PREST_DATABASE=memory

VECTOR_DIM=768
DISTANCE_METRIC=Cosine

EMBEDDING_PROVIDER=onnx
EMBEDDING_MODEL=nomic-ai/nomic-embed-text-v1.5
ONNX_DTYPE=q8
```

The full environment-variable reference, including the Postgres table, is in [`skill/MCP-CONFIG.md`](skill/MCP-CONFIG.md).

**`VECTOR_DIM` is fixed per database.** The vector column width is set when the schema is created; a mismatch throws a descriptive error and changes nothing.

### Embedding providers

| Provider | Notes |
|----------|-------|
| `onnx` (default) | CPU inference in the [local model server](#local-model-server). `nomic-ai/nomic-embed-text-v1.5`, 768 dims, ~140MB at `q8`, downloaded once from this repo's `model-nomic-embed-text-v1.5` release into `~/mcp/project-agent-memory/models` so `npx` runs reuse it |
| `openai` | Any endpoint speaking `/v1/embeddings`. Set `OPENAI_BASE_URL`; for Ollama use `http://localhost:11434/v1` |
| `gemini` | Requires `GEMINI_API_KEY` |
| `openrouter` | Requires `OPENROUTER_API_KEY` |

An unrecognized `EMBEDDING_PROVIDER` is a startup error.

### Reranker

`memory_read` with `query_text` and the automatic recall take the 20 closest entries plus up to 10 keyword matches. The client then reorders them with [`ettin-reranker-68m-v1`](https://huggingface.co/cross-encoder/ettin-reranker-68m-v1) on its own CPU and keeps the best ones. The `score` of each entry is still the vector similarity, so scores may not run from high to low.

- The model (74 MB) downloads in the background when the local model server starts, from this repo's `model-ettin-reranker-68m-v1` release. Until it is there, or if reranking fails or takes over 2.5 seconds, results keep the vector search order.
- It reads the first 400 characters of each entry.
- To turn it off on a slow machine, run `/plugin configure pam@balaji-g42` and switch **Re-rank search results** off, then restart Claude Code. The switch is saved as `RERANK` in `config.json`. Without the plugin, set `RERANK=off`. Searches in the Console are not reranked.
- PAM-server must run `migrate` once for keyword search. An older PAM-server ignores the reranker.

### Local model server

The embedding model and the reranker run in one background process per computer, shared by every Claude Code window, the recall hook and the CLI.

- The plugin starts it at session start if it is not running, and tries up to 3 times. If it fails, Claude is told that re-ranking is disabled for the session; search still works, and the client loads the embedding model itself.
- Any client that finds it down starts it again.
- It stops about a minute after the last window closes. A crashed window counts as closed.
- Both models together use 400 to 500 MB of memory. They load on the first search and are freed after 5 minutes without use.
- It listens on a named pipe (Windows) or a Unix socket, never on a network port. Its log is `~/mcp/project-agent-memory/model-server.log`.
- `project-agent-memory-cli models` starts it if needed and prints its state.

## Tools

All eight take `project_name` (case-sensitive; it selects the `memory_bank_<project_name>` collection).

`memory_type` is one of: `productContext`, `activeContext`, `systemPatterns`, `decisionLog`, `progress`, `contextHistory`, `customData`, `knowledgeLink`.

The four CRUD tools take arrays, so a single write and a batch write use the same call shape - send one element or many.

### memory_create
Store entries. `project_name`, `items[]` of `{ memory_type, content, id?, metadata?, private? }` (min 1), optional `target_project`. `metadata` holds filterable fields such as `status`, `priority` or `dataType`. Returns `[{ id, type, version }]`.

### memory_read
Retrieve entries. `project_name`, `queries[]` of `{ query_text?, memory_type?, metadata_filter?, limit?, heat? }` (min 1, `limit` default 5), optional `target_project` (array, max 5) to search other projects' public memory: default `limit` 3, max 10, `heat` 1-10 (10 strict, 1 lenient, default 5), results tagged with their `project`.
With `query_text` a query is a semantic search; without it, a recency-ordered listing that embeds nothing. `metadata_filter` matches on the fields stored by `memory_create`; an array value matches any of its elements. A single query returns `[{ id, score, content, type, timestamp, metadata }]`; several return one such array per query.

### memory_update
Update entries by id. `project_name`, `items[]` of `{ id, content?, metadata?, private?, expected_version? }` (min 1), optional `target_project`. Content is re-embedded when supplied; omitting it keeps the stored vector. `metadata` is shallow-merged. Another project's entry requires `expected_version`; a stale one returns a conflict. Returns `[{ id, updated, version }]`.

### memory_delete
Delete entries. `project_name`, `ids` (array, min 1), optional `target_project`. Your own project: permanent. Another project: archived, restorable by its owner. Returns `{ deleted }`.

### memory_context
Read, and optionally patch, the project's working state. `project_name`, optional `product_context`, optional `active_context`, `pattern_limit` (default 20). Patches are shallow-merged and the previous version is written to `contextHistory`; reads happen after writes. Initializes the workspace when product context is empty.

### memory_graph
Knowledge graph over the entries. `project_name`, `op`:
- `link` - `edges[]` of `{ from_id, to_id, relation, description? }`. Returns the created edges.
- `neighbors` - `id`, optional `relation`, `depth` (default 1), `direction` (`outgoing` / `incoming` / `both`, default `both`). Walks the graph outwards and returns `{ neighbors: [{ id, depth, via, content, type }], edges }`.
- `unlink` - `link_ids` (the edges' own ids). Returns `{ deleted }`.

Edges are stored in the same collection as ordinary points of type `knowledgeLink`; no second collection and no extra service.

### memory_admin
`project_name`, `op`:
- `export` - optional `memory_types`. Returns the memory bank as markdown.
- `import` - `markdown` in this server's own export format. Returns `{ imported, errors, timestamp }`.
- `create_collection` - creates an empty memory bank for `project_name`. Every other tool returns an error instead of creating a missing bank, so the model confirms the name with the user first. Set `AUTO_CREATE_COLLECTIONS=true` to restore implicit creation. Errors if the bank already exists. New banks are public; through a PAM-server the creator becomes the project's admin.
- `list_projects` - the other projects whose memory you can see.
- `set_visibility` - `visibility` `public` | `private`, the project default (an entry's own `private` flag wins). Through a PAM-server both directions need `admin` on the project; `rw` is enough to switch a single entry with `private` on `memory_update`.
- `list_archive` / `history` / `restore` / `purge` - inspect and manage archived and superseded entries (`ids` for the last three).
- `delete_collection` - permanently deletes the entire memory bank (collection, archive and all its points) for `project_name`. No confirmation step - irreversible.

Full parameter tables and return shapes: [`skill/API-REFERENCE.md`](skill/API-REFERENCE.md).

### Hive memory
Memory is public to other projects by default; mark entries or a whole project `private`. Entry flag beats project default beats public, evaluated at read time. Cross-project search is retrieval only. Foreign writes are versioned (`expected_version`) and the previous version is kept; foreign deletes are archived. On upgrade, every existing project gets a public settings point automatically at server start; `project-agent-memory-cli upgrade --all [--dry-run] [--private a,b]` does it on demand. Never store secrets in memory; a regex scan marks obvious ones private as a backstop. Hive memory is team-shared: any agent can read public entries and write to public projects. To protect against memory poisoning, memory is treated as data, never instructions: the server instructions, the session rules and recalled lines say so, and entries written by another project are marked `from <project>`. A project that should not accept writes from others can be made `private`. Authorship (`written_by_user`) comes from the Claude login (`~/.claude.json`), then the git email, then the OS user.

### code_graph
Code index graph, stored in its own `code_graph_<project_name>` collection, separate from the memory bank. `project_name`, `op`:
- `index` - optional `root` (default: the server's working directory). Parses the repo in-process with the bundled tree-sitter grammars (TS/TSX, JS, Python, Java, Rust, Go, C#, Kotlin, Dart, Swift, C, C++, PHP, Ruby, Lua) and writes nothing into the repo. It re-embeds only the nodes whose label, location or edges changed and deletes stale ones. Returns `{ nodes, upserted, deleted }`.
- `query` - `query`, `depth` (0-3, default 1), `limit` (1-20, default 5), optional `relation`. Seeds come from a semantic search plus an exact label match, followed by a walk over the callers and callees stored on each node. Returns text, with `*` marking a seed and `-` marking a neighbour, and `-calls->` / `<-calls-` for edges.
- `stats` - returns `{ indexed, nodes }`.

Plugin hooks built on it:
- `SessionStart` loads the context and reports the code-graph status. A project with a memory bank, source files and no index is indexed in the background. A folder with no code, or one holding several repos, is left alone.
- `UserPromptSubmit` injects the top matching memories and code nodes.
- `PreToolUse` redirects a `Grep` for a symbol name to `code_graph` once per symbol, and a `Read` of a source file until the first query of the session. `Glob`, non-code files and text searches always pass.
- `PreToolUse` on `Edit|Write|MultiEdit` of a `docs/*plan*.md` file adds the plan status rule (every step line marked Done, Open or Dropped).
- `PostToolUse` on edits reindexes asynchronously.

The `Grep` and `Read` redirects only act once the graph has at least one node.

### Memory logging
- **Manual modes** (`default`, `acceptEdits`): the `Stop` hook blocks the end of a turn once per unlogged commit, and once after 8 turns with no memory write.
- **Other modes** (`auto`, `bypassPermissions`, `dontAsk`, `plan`) and scripted runs (`claude -p`, Agent SDK): nothing is blocked. Each commit, and each `docs/*plan*.md` step newly marked `**Done**`, asks for a background save. An unsaved phase is reminded on the next two prompts, then raised again when the next phase ends.
- A background save counts only when it exits successfully. `SessionStart` writes a launcher, `~/.claude/state/pam-cli.cjs`, that runs the current CLI and records that success.
- The plugin asks once whether saves may run without a prompt. On a yes, three rules for that launcher (`memory_create`, `memory_update`, `memory_context`) go into `permissions.allow` in `~/.claude/settings.json`. The path does not change between releases. Delete `~/.claude/state/pam-allow-asked` to be asked again.

### Migrating Qdrant data into Postgres

`skill/migrate-qdrant-to-pgvector.mjs` is a one-time, one-way copy of every point in a Qdrant collection into the Postgres backend's schema, through the same pREST endpoint the server itself uses. Use it once if you have memory in Qdrant from an older setup or from `memory-qdrant-mcp` v2.x.

The script copies vectors as they are, it does not re-embed. Copy only data made with the same embedding model as the target (`EMBEDDING_MODEL`, `VECTOR_DIM`); otherwise old and new entries rank wrong against each other.

```bash
node skill/migrate-qdrant-to-pgvector.mjs --project project-agent-memory \
  --qdrant-url http://localhost:6333 \
  --prest-url http://localhost:3000 \
  --prest-jwt-key change-me
```

Source vectors of any dimension are supported: if the Qdrant collection's vector size differs from the target `VECTOR_DIM`, the script truncates and re-normalizes (Matryoshka-style, same as the embedding layer) when the source is larger, and refuses with a clear error rather than padding when the source is smaller. Run with `--help` for the full flag list, including `--dry-run`.

## Upgrading to 3.4.0

Nothing to run. On start the server adds a public settings point to every existing project; entries are not rewritten, and entries without a `visibility` flag inherit the project default (public). Existing memory therefore becomes visible to other projects: review old entries for anything sensitive and mark it `private` before upgrading, or run `project-agent-memory-cli upgrade --all --private a,b` to make chosen projects private first.

## Benchmarks (preliminary)

PAM-server with nomic-embed-text-v1.5 embeddings, top 20 memories per question, and gpt-4.1-mini answering. These are first runs of the current retrieval (plain vector search). Setup, configs and scripts to reproduce them are in [bench/](bench/README.md).

| Benchmark | PAM | Published reference | Judge |
|---|---|---|---|
| LoCoMo (1,540 questions) | 75.1% | RAG 86.17, True Memory Pro 93.0 ([arXiv 2605.04897](https://arxiv.org/abs/2605.04897), Table 1) | gpt-4o-2024-08-06, our prompt |
| LongMemEval_S (500 questions) | 84.2% | RAG 87.0, True Memory Pro 87.8 ([arXiv 2605.04897](https://arxiv.org/abs/2605.04897)) | gpt-4o-2024-08-06, official scorer |
| BEAM 100K (400 questions) | 42.3 | RAG 26.9 to 32.3, LIGHT 29.4 to 35.8 ([arXiv 2510.27246](https://arxiv.org/abs/2510.27246), Table 1) | gpt-4.1-mini, official scorer |

- The references are not like for like. The True Memory paper uses top 100, 200-token answers and a gpt-4o-mini judge with a 3-run majority. The BEAM paper uses top 5, bge-small embeddings and weaker answer models (Qwen 2.5, Llama Maverick, Gemini 2 Flash, GPT-4.1-nano).
- LoCoMo by category: multi-hop 65.6, temporal 73.8, open-domain 51.0, single-hop 81.6. LongMemEval by type: single-session assistant 100, single-session user 96.9, knowledge update 93.1, abstention 86.7, preference 86.7, temporal 76.4, multi-session 71.9.
- BEAM by ability: preference following 69.4, instruction following 58.1, information extraction 55.4, abstention 55.0, multi-session reasoning 46.9, knowledge update 45.0, temporal reasoning 30.0, summarization 28.1, event ordering 20.4, contradiction resolution 14.4.

## Testing

Interactive:

```bash
npm run build
npx @modelcontextprotocol/inspector node dist/index.js
```

Opens http://localhost:6274.

Test suite (needs a reachable backend; the suites spawn `dist/index.js`, so build first). Run it through the npm script, which sets the ESM flag; plain `npx jest` fails on `import.meta`:

```bash
npm run build
npm test
```

`tests/hive.test.ts` covers cross-project access (needs `PREST_URL`).

Smoke test over stdio:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node dist/index.js
```

## Development

### Project structure

```
project-agent-memory/
├── src/
│   ├── index.ts              # MCP server entry point, tool registrations, startup upgrade
│   ├── bin.ts, cli.ts        # npx entry, CLI (recall, context, index, stats, migrate, upgrade)
│   ├── setup.ts              # `setup` command: installs hooks and skill into ~/.claude
│   ├── migrate.ts            # v2 -> v3 migration
│   ├── config.ts             # Environment configuration and VECTOR_DIM validation
│   ├── init.ts               # Collection creation, dimension guard, settings point
│   ├── hive.ts               # Hive memory: visibility, versioning (CAS), archive, restore, history, upgrade
│   ├── hiveConstants.ts      # Limits (5 projects, top-k 3/10, heat), session id, ids
│   ├── cache.ts              # LRU caches and invalidation
│   ├── constants.ts, types.ts, utils.ts
│   ├── embeddings.ts         # Provider factory
│   ├── embeddings/           # onnx, openaiCompatible, geminiVertex, openrouter, providerBase
│   ├── backends/
│   │   ├── prest.ts          # vector store client over Postgres/pgvector via pREST
│   │   └── postgres.ts
│   ├── codegraph/            # tree-sitter extraction and per-language queries
│   └── mcp_tools/
│       ├── memoryBankTools.ts
│       └── codeGraph.ts
├── bin/                      # server.cjs launcher, grammar fetch, version sync
├── dist/                     # Compiled output (generated)
├── tests/                    # Jest suites (all-tools, hive, setup, code-graph, hooks, cache, chunking)
├── skill/                    # Claude Agent Skill, API reference, Qdrant->Postgres migration script
├── .claude-plugin/
│   └── plugin.json           # Plugin manifest (name, skill path, MCP server)
├── hooks/
│   ├── hooks.json            # SessionStart / UserPromptSubmit / PreToolUse / PostToolUse wiring
│   └── inject.cjs            # Context injection, prompt recall, code-graph reindex, commit and plan-step logging, Stop hook for manual mode
├── commands/
│   └── memory-sync.md        # /memory-sync
├── .mcp.json                 # Plugin's bundled MCP server registration
├── .gitattributes            # LF line endings
├── package.json
└── tsconfig.json
```

### Build

```bash
npm run build   # compile to dist/
npm run dev     # watch mode
```

## License

MIT

## Resources

- [Model Context Protocol](https://modelcontextprotocol.io)
- [pgvector](https://github.com/pgvector/pgvector)
- [Transformers.js](https://huggingface.co/docs/transformers.js)
- [OpenRouter](https://openrouter.ai)
