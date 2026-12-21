---
name: project-agent-memory
description: Persistent project memory backed by PostgreSQL/pgvector, alone or shared through a PAM-server. Use this when you need to store or recall context, decisions, progress, or patterns across conversations. Provides 8 tools - memory_create, memory_read, memory_update, memory_delete, memory_context, memory_graph, memory_admin, code_graph. Use when the user asks to remember something, recall past decisions, track progress, link related memories, search project history, or look up or write to another project's memory.
---

# Project Agent Memory

Persistent, semantically searchable project memory. Eight tools, one collection per project (`memory_bank_<project_name>`).

## project_name

Every call takes `project_name`. Derive it from the workspace: `package.json` `name`, `pyproject.toml` `[project].name`, `setup.py` `name=`, else the workspace folder name. It is case-sensitive - use the identical string for every call.

## Memory types

Exactly these eight values are valid for `memory_type`:

| Type | Use for |
|------|---------|
| `productContext` | What the project is: purpose, stack, architecture |
| `activeContext` | Current focus, next steps, open threads |
| `systemPatterns` | Reusable rules, one line each: `SYMPTOM -> CAUSE -> FIX` |
| `decisionLog` | A choice plus its rationale |
| `progress` | Completed or blocked work, with commit/build ids |
| `contextHistory` | Prior snapshots of product/active context |
| `customData` | Verbatim documents and blobs |
| `knowledgeLink` | Graph edges written by `memory_graph`; do not create these directly |

## The eight tools

The four CRUD tools take arrays, so one write and a batch write are the same call - send one element or many.

### memory_context

Session start, and whenever focus changes. Returns product context, active context and system patterns in one call. Creates and seeds the collection on first use.

```json
{ "project_name": "my-app" }
```

Patch context by passing objects; the patch is merged, not replaced:

```json
{
  "project_name": "my-app",
  "active_context": { "focus": "payment retries", "next_steps": ["add idempotency key"] }
}
```

### memory_create

```json
{
  "project_name": "my-app",
  "items": [
    { "memory_type": "decisionLog", "content": "Use JWT over sessions - stateless, survives horizontal scaling." }
  ]
}
```

Returns `[{ "id": "...", "type": "decisionLog" }]`. Pass `id` on an item to overwrite a known entry instead of creating one. Use `metadata` for anything you will later want to filter on:

```json
{
  "project_name": "my-app",
  "items": [
    { "memory_type": "progress", "content": "Retry backoff shipped in a1b2c3d.", "metadata": { "status": "completed" } },
    { "memory_type": "customData", "content": "...", "metadata": { "dataType": "apiSpec" } }
  ]
}
```

### memory_read

With `query_text` a query runs semantic search. Without it, it lists the most recent entries.

```json
{ "project_name": "my-app", "queries": [{ "query_text": "why JWT", "memory_type": "decisionLog", "limit": 5 }] }
```

```json
{ "project_name": "my-app", "queries": [{ "memory_type": "progress", "metadata_filter": { "status": ["pending", "blocked"] }, "limit": 10 }] }
```

Several queries in one call return one result array each. An array in `metadata_filter` matches any of its elements.

Search the symptom in the words you would actually type, not a tidy summary.

### memory_update

Re-embeds when `content` is supplied; omit it to change only `metadata`, which is merged rather than replaced.

```json
{
  "project_name": "my-app",
  "items": [
    { "id": "3f2a...", "content": "Superseded: moved to opaque tokens behind a gateway." },
    { "id": "9c11...", "metadata": { "status": "completed" } }
  ]
}
```

### memory_delete

Your own project: permanent, no undo. Another project (`target_project`): the entry is archived, not destroyed - its owner can restore it.

```json
{ "project_name": "my-app", "ids": ["3f2a...", "9c11..."] }
```

### memory_graph

Relate entries to each other and walk those relations. Use it when the connection matters and semantic similarity would not find it - a bug caused by a decision, a pattern that supersedes another.

```json
{
  "project_name": "my-app",
  "op": "link",
  "edges": [{ "from_id": "3f2a...", "to_id": "9c11...", "relation": "superseded_by" }]
}
```

```json
{ "project_name": "my-app", "op": "neighbors", "id": "3f2a...", "depth": 2 }
```

`neighbors` returns `{ neighbors: [{ id, depth, via, content, type }], edges }`. `op: "unlink"` with `link_ids` removes edges.

### memory_admin

```json
{ "project_name": "my-app", "op": "export" }
```

`export` dumps the bank as markdown, `import` (with `markdown`) reads that same format back, `summarize` (with `content`) condenses a long text before you store it, `delete_collection` permanently deletes the whole memory bank (and its archive) for a project, which needs `admin` on the project, and `create_collection` creates an empty public one for a new project name: confirm the name with the user first. Through a PAM-server any user can create one and becomes its admin. `verify` (with `ids`) recomputes each entry's hash chain over its history and reports `broken` versions. Hive ops: `list_projects`, `set_visibility`, `list_archive`, `restore`, `purge`, `history` - see Hive memory below.

### code_graph

Code structure graph of a repo (functions, classes, imports, calls), parsed with tree-sitter. For where a symbol lives, what calls it or what it calls, use it before Grep, Glob or Read.

```json
{ "project_name": "my-app", "op": "query", "query": "verifyChain", "depth": 1 }
```

`op: "query"` matches symbol names first (exact, then names containing the query, ignoring case and separators), fills the remaining seeds with semantic matches, and walks call/import edges up to `depth` (0-3); `relation` restricts the edge type, `limit` (1-20) the seed matches. `op: "index"` with `root` (absolute repo path) builds or refreshes the graph incrementally; `op: "stats"` reports whether it is indexed. Any user with access to the hive can index and query any project's graph, since teams share code bases.

## Working pattern

1. Session start: `memory_context`.
2. Before writing code that touched a past problem: `memory_read` with the symptom.
3. As things settle, not batched at the end: `memory_create` the decision, progress line or pattern.
4. Focus changed: `memory_context` with `active_context`.

Keep writes small - one idea per entry. A progress entry is at most five lines: commit id, scope, verification, push status, what is still open. Incident detail belongs in a `systemPatterns` entry, not in progress.

## Self-correction and learning

- When you are corrected, or a fix fails and you change course, write the lesson at once as a `systemPatterns` entry: `SYMPTOM -> CAUSE -> FIX`. Add a `decisionLog` entry for the mistake itself.
- Before writing a pattern, `memory_read` for it. If it exists, `memory_update` it (add the new symptom or evidence) instead of creating a duplicate.
- A mistake you or another agent has made twice is a repeated mistake: store it as a pattern with `metadata: { "repeated": true }`, state the rule as an imperative, and check it before doing similar work.
- Before starting a task, search the symptom or task wording. If a stored pattern contradicts what you were about to do, follow the pattern and say so.
- A pattern that turns out wrong or stale: update it (`Superseded: ...`), do not leave it standing.
- Record what happened and what fixed it, never secrets or credentials.

## Hive memory (other projects)

Every project's memory is public to other agents unless marked private. Use it to reuse what another project already learned, and to leave notes in it.

- Discover: only when the user asks about other projects, `memory_admin` `op: "list_projects"` lists the projects you can see. Through a PAM-server that is only the projects your role grants.
- Search: `memory_read` with `target_project: ["other-app"]` (max 5 projects, no wildcard). Retrieval only: results are never injected into context for you, and each carries its source `project`. Default `limit` is 3, maximum 10.
- `heat` (integer 1-10, per query): 10 is strict, only close matches; 1 is lenient, loose matches too. Default 5. Raise it when results look off-topic, lower it when nothing comes back.
- Write: `memory_create`, `memory_update`, `memory_delete` accept `target_project` (a single project). Creating needs a project that is shared. Entries you write there are stamped with your project and session.
- An update that cuts an entry by more than half and adds no new words is refused; pass `force: true` on that item when the cut is intended. `<private>...</private>` spans are removed from content before it is stored.
- Update another project's entry: pass `expected_version` (from the `version` you read). A mismatch returns a conflict naming the current version: re-read, merge, retry. The old version is kept for the owner as `previous` and in `history`.
- Delete another project's entry: it is archived. The owner restores it with `memory_admin` `op: "restore"`; only the admin (`PAM_ADMIN_USER`) can remove it for good with `op: "purge"`. Use `list_archive` and `history` (with `ids`) to inspect.
- Privacy: set `private: true` on a `memory_create`/`memory_update` item to hide it from other projects. `memory_admin` `op: "set_visibility"` with `visibility: "private"|"public"` sets the project default; an entry's own `private` flag wins over it. Only the owning project can change visibility, `rw` is enough to switch a single entry, and switching the project default either way needs `admin` on the project. To mark many entries, send an array of items.
- Secrets: never store secrets, tokens, passwords or keys in memory; keep them in a vault. A write that looks like a secret is rejected ("Content looks like a secret; not stored"); the scan is a backstop and misses some. If you find a secret already stored, mark that entry `private` and tell the user.
- Your own agent always sees everything in its own project, private or not.

## Command line (agents with a shell)

Every tool above also runs from the shell, with the same arguments and rules, and prints compact one-line JSON. Use it when the MCP tools are not loaded, or to keep tool schemas out of context:

```sh
project-agent-memory-cli call memory_read '{"project_name":"my-app","queries":[{"query_text":"auth decision"}]}'
echo '{"project_name":"my-app","items":[{"memory_type":"progress","content":"..."}]}' | project-agent-memory-cli call memory_create
```

- Pass the JSON arguments as one argument, or on stdin (safer for long content and Windows quoting).
- Tool names: `memory_create`, `memory_read`, `memory_update`, `memory_delete`, `memory_context`, `memory_graph`, `memory_admin`, `code_graph`.
- A tool error exits 1 with the message on stderr.
- Not on PATH (plugin install): run `node <path>` with `path` from `~/.claude/state/pam-cli.json`, which the MCP server writes at start.
- The CLI reads the same environment and config as the MCP server. Neither is a security boundary; access control belongs to the PAM-server.

## Configuration

Embeddings run in-process on ONNX by default - no external embedding service needed. See `MCP-CONFIG.md` for the environment variables, including `PREST_URL`/`PREST_JWT_KEY` (the store is Postgres through pREST), `VECTOR_DIM` (default 768), `EMBEDDING_PROVIDER`, and how to point the OpenAI-compatible provider at Ollama, LM Studio or vLLM.

Shared hive: with `PAM_SERVER_URL` and `PAM_TOKEN` set (`npx project-agent-memory setup --target pam-server --pam-server-url <url> --pam-token <token>`), every tool call goes to the PAM-server, which checks your role and talks to pREST. The client then needs no `PREST_JWT_KEY`. `code_graph op=index` still parses the repo locally and sends the nodes. Each user also gets a private personal memory, `project_name: "personal-<user>"`: only you and the admin can read it, its writes never count toward a forced sync, and recall searches it right after your own project. Keep a clean copy of key decisions there in case the hive is poisoned.

The vector column width is fixed at schema creation, so a `VECTOR_DIM` mismatch throws and changes nothing.

Have existing data in Qdrant and want to move it into Postgres once? Run `migrate-qdrant-to-pgvector.mjs` in this directory (needs `--prest-url`/`--prest-jwt-key` or `$PREST_URL`/`$PREST_JWT_KEY` - the script writes through pREST, the same as the server does) - a one-time, one-way copy that handles source vectors of any dimension (truncate + re-normalize if wider than the target `VECTOR_DIM`, refuse rather than pad if narrower). `--project <name>` migrates one collection, `--all` migrates every `memory_bank_*` collection on the server (skipping, not aborting on, any that are narrower than the target). `node skill/migrate-qdrant-to-pgvector.mjs --help` for flags.