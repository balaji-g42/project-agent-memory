import { createHash } from "crypto";
import { readFileSync } from "fs";
import { basename, isAbsolute, join, normalize, relative, resolve } from "path";
import { v5 as uuidv5 } from "uuid";
import config from "../config.js";
import { client } from "../init.js";
import { embedTexts } from "../embeddings.js";
import { extractCodeGraph } from "../codegraph/extract.js";

const CODE_NODE_NAMESPACE = "3c1e8f2a-7b4d-5e6f-9a0b-1c2d3e4f5a6b";
const MAX_CODE_NODES = 100000;
const EMBED_BATCH = 64;
const UPSERT_BATCH = 256;
const MAX_QUERY_NODES = 40;
const NAME_SCAN_FACTOR = 10;
const MAX_EDGES_SHOWN = 12;
const MAX_SEED_EDGES_SHOWN = 40;
const MAX_OUTPUT_CHARS = 6000;
const MARKER_NODE = "__code_base__";

interface CodeEdge {
    id: string;
    relation: string;
    confidence?: string;
}

interface CodeNode {
    node_id: string;
    label: string;
    source_file: string;
    source_location: string;
    out: CodeEdge[];
    in: CodeEdge[];
    unresolved?: string[];
    hash: string;
}

interface IndexResult {
    nodes: number;
    upserted: number;
    deleted: number;
}

function codeCollection(projectName: string): string {
    return `code_graph_${projectName}`;
}

function codePointId(projectName: string, nodeId: string): string {
    return uuidv5(`${projectName}:${nodeId}`, CODE_NODE_NAMESPACE);
}

async function ensureCodeCollection(projectName: string): Promise<string> {
    const name = codeCollection(projectName);
    const { collections } = await client.getCollections();
    if (!collections.some((c) => c.name === name)) {
        await client.createCollection(name, {
            vectors: { size: config.VECTOR_DIM as number, distance: config.DISTANCE_METRIC || "Cosine" }
        });
    }
    return name;
}

function toRelativePath(root: string, file: string): string {
    if (!file) return "";
    const rel = isAbsolute(file) ? relative(root, file) : file;
    return rel.replace(/\\/g, "/");
}

function nodeHash(node: Omit<CodeNode, "hash">): string {
    return createHash("sha256").update(JSON.stringify(node)).digest("hex");
}

function parseGraph(raw: any, root: string): CodeNode[] {
    const nodes = new Map<string, Omit<CodeNode, "hash">>();
    for (const n of raw?.nodes ?? []) {
        if (n?.id === undefined || n.id === null) continue;
        const id = String(n.id);
        nodes.set(id, {
            node_id: id,
            label: String(n.label ?? id),
            source_file: toRelativePath(root, String(n.source_file ?? "")),
            source_location: String(n.source_location ?? ""),
            out: [],
            in: [],
            ...(Array.isArray(n.unresolved) && n.unresolved.length ? { unresolved: n.unresolved.map(String) } : {})
        });
    }

    const seen = new Set<string>();
    for (const e of raw?.edges ?? raw?.links ?? []) {
        const source = String(e?.source ?? e?._src ?? "");
        const target = String(e?.target ?? e?._tgt ?? "");
        const from = nodes.get(source);
        const to = nodes.get(target);
        if (!from || !to || source === target) continue;
        const relation = String(e.relation ?? "related");
        const key = `${source}\u0000${target}\u0000${relation}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const confidence = e.confidence ? String(e.confidence) : undefined;
        from.out.push({ id: target, relation, ...(confidence ? { confidence } : {}) });
        to.in.push({ id: source, relation, ...(confidence ? { confidence } : {}) });
    }

    return [...nodes.values()].map((n) => ({ ...n, hash: nodeHash(n) }));
}

function embedText(node: CodeNode): string {
    return `${node.label} ${node.source_file}`.trim();
}

async function extractNodes(rootDir: string): Promise<CodeNode[]> {
    const root = resolve(rootDir);
    return parseGraph(await extractCodeGraph(root), root);
}

function checkNodes(raw: unknown): CodeNode[] {
    if (!Array.isArray(raw) || raw.length > MAX_CODE_NODES) throw new Error(`nodes must be an array of at most ${MAX_CODE_NODES}`);
    const edges = (list: unknown) => (Array.isArray(list) ? list : []).map((e: any) => ({
        id: String(e?.id ?? ""),
        relation: String(e?.relation ?? "related"),
        ...(e?.confidence ? { confidence: String(e.confidence) } : {})
    }));
    return raw.map((n: any) => {
        if (typeof n?.node_id !== "string" || !n.node_id) throw new Error("every node needs a node_id");
        const node = {
            node_id: n.node_id,
            label: String(n.label ?? n.node_id),
            source_file: String(n.source_file ?? ""),
            source_location: String(n.source_location ?? ""),
            out: edges(n.out),
            in: edges(n.in),
            ...(Array.isArray(n.unresolved) && n.unresolved.length ? { unresolved: n.unresolved.slice(0, 20).map(String) } : {})
        };
        return { ...node, hash: nodeHash(node) };
    });
}

function matchIn(file: string, regex: RegExp): string | null {
    try {
        const m = readFileSync(file, "utf8").trim().match(regex);
        return m ? m[1].trim() : null;
    } catch {
        return null;
    }
}

function jsonName(file: string): string | null {
    try {
        const data = JSON.parse(readFileSync(file, "utf8"));
        return typeof data.name === "string" && data.name ? data.name : null;
    } catch {
        return null;
    }
}

function projectNameOf(rootDir: string): string {
    const root = normalize(rootDir);
    return (
        matchIn(join(root, "pyproject.toml"), /^\s*name\s*=\s*["']([^"']+)["']/m) ||
        matchIn(join(root, "setup.py"), /name\s*=\s*["']([^"']+)["']/) ||
        matchIn(join(root, "setup.cfg"), /^\s*name\s*=\s*(.+)$/m) ||
        jsonName(join(root, "package.json")) ||
        matchIn(join(root, "pubspec.yaml"), /^name:\s*(\S+)/m) ||
        basename(root) ||
        "default"
    );
}

async function indexCodeGraph(projectName: string, rootDir: string): Promise<IndexResult> {
    return storeCodeGraph(projectName, await extractNodes(rootDir), projectNameOf(rootDir));
}

async function storeCodeGraph(projectName: string, nodes: CodeNode[], codeBase: string | undefined): Promise<IndexResult> {
    if (!codeBase) throw new Error("code_graph index needs the code base's project name; update the PAM plugin");
    if (codeBase !== projectName) {
        throw new Error(`the code base is project "${codeBase}", not "${projectName}". Wrong project name? Check the code base or the project name.`);
    }
    const collectionName = await ensureCodeCollection(projectName);

    const markerId = codePointId(projectName, MARKER_NODE);
    const [marker] = await client.retrieve(collectionName, { ids: [markerId], with_payload: true });
    const stored = marker?.payload?.code_base;
    if (stored && stored !== codeBase) {
        throw new Error(`the code graph of "${projectName}" was built from code base "${stored}", not "${codeBase}". Wrong project name? Check the code base or the project name.`);
    }
    if (!stored) {
        const [vector] = await embedTexts([codeBase], "document");
        await client.upsert(collectionName, {
            wait: true,
            points: [{ id: markerId, vector, payload: { type: "codeGraphMarker", code_base: codeBase, timestamp: new Date().toISOString() } }]
        });
    }

    const { points: existing } = await client.scroll(collectionName, {
        filter: { must: [{ key: "project", match: { value: projectName } }] },
        limit: MAX_CODE_NODES,
        with_payload: true,
        with_vector: false
    });
    const existingHash = new Map<string, string>();
    for (const p of existing) existingHash.set(String(p.id), p.payload?.metadata?.hash);

    const changed = nodes.filter((n) => existingHash.get(codePointId(projectName, n.node_id)) !== n.hash);
    const liveIds = new Set(nodes.map((n) => codePointId(projectName, n.node_id)));
    const stale = [...existingHash.keys()].filter((id) => !liveIds.has(id));

    const timestamp = new Date().toISOString();
    for (let i = 0; i < changed.length; i += EMBED_BATCH) {
        const batch = changed.slice(i, i + EMBED_BATCH);
        const vectors = await embedTexts(batch.map(embedText), "document");
        const points = batch.map((node, j) => ({
            id: codePointId(projectName, node.node_id),
            vector: vectors[j],
            payload: {
                type: "codeNode",
                content: embedText(node),
                metadata: node,
                timestamp,
                project: projectName
            }
        }));
        for (let k = 0; k < points.length; k += UPSERT_BATCH) {
            await client.upsert(collectionName, { wait: true, points: points.slice(k, k + UPSERT_BATCH) });
        }
    }

    if (stale.length > 0) {
        await client.delete(collectionName, { wait: true, points: stale });
    }

    return { nodes: nodes.length, upserted: changed.length, deleted: stale.length };
}

async function hasCodeGraph(projectName: string): Promise<boolean> {
    const { collections } = await client.getCollections();
    return collections.some((c) => c.name === codeCollection(projectName));
}

async function codeGraphStats(projectName: string): Promise<{ indexed: boolean; nodes: number }> {
    if (!(await hasCodeGraph(projectName))) return { indexed: false, nodes: 0 };
    const name = codeCollection(projectName);
    const [info, markers] = await Promise.all([
        client.getCollection(name),
        client.retrieve(name, { ids: [codePointId(projectName, MARKER_NODE)], with_payload: false })
    ]);
    return { indexed: true, nodes: Number(info.points_count ?? 0) - markers.length };
}

function location(node: CodeNode): string {
    return node.source_location ? `${node.source_file}:${node.source_location}` : node.source_file;
}

function renderEdges(edges: CodeEdge[], arrow: string, nodes: Map<string, CodeNode>, max: number): string[] {
    const lines = edges.slice(0, max).map((e) => {
        const other = nodes.get(e.id);
        const name = other ? `${other.label} (${location(other)})` : e.id;
        return `${e.confidence === "INFERRED" ? "~ " : "  "}${arrow.replaceAll("%", e.relation)} ${name}`;
    });
    if (edges.length > max) lines.push(`  ... ${edges.length - max} more`);
    return lines;
}

const TRUST_HEADER =
    "Static code graph from a full tree-sitter parse of every source file in the repo. " +
    "Unmarked edges are exact and complete for statically resolvable calls and imports: <-calls- lines are all callers, -calls-> lines all callees. " +
    "Edges marked ~ are inferred from a guessed receiver type. " +
    "unresolved: lists call sites that match a repo symbol name but could not be bound to one definition; grep only for those and for dynamic dispatch. " +
    "Answer from this directly; Read a file only to see code.\n";

function renderCodeGraph(seeds: string[], nodes: Map<string, CodeNode>, named: Set<string>, expand: Set<string> = new Set(seeds), offset: number = 0): string {
    if (!seeds.length) return "No matching code nodes.";
    const order = [...seeds, ...[...nodes.keys()].filter((id) => !seeds.includes(id))].filter((id) => nodes.has(id));
    const semantic = seeds.some((id) => !named.has(id));
    let out = TRUST_HEADER;
    if (semantic) out += named.size
        ? "= lines contain the name; * lines are the closest semantic matches.\n"
        : "No symbol name contains this text; * lines are the closest semantic matches.\n";
    for (let i = offset; i < order.length; i++) {
        const node = nodes.get(order[i])!;
        const seed = seeds.includes(node.node_id);
        const callers = node.in.filter((e) => e.relation === "calls").length;
        const head = `${seed ? (named.has(node.node_id) ? "=" : "*") : "-"} ${node.label}  ${location(node)}${seed ? `  (${callers} caller${callers === 1 ? "" : "s"})` : ""}`;
        const max = seed ? MAX_SEED_EDGES_SHOWN : MAX_EDGES_SHOWN;
        const block = (expand.has(node.node_id) ? [
            head,
            ...renderEdges(node.out, "-%->", nodes, max),
            ...renderEdges(node.in, "<-%-", nodes, max),
            ...(seed && node.unresolved?.length ? [`  unresolved: ${node.unresolved.join(", ")}`] : [])
        ] : [head]).join("\n") + "\n";
        if (i > offset && out.length + block.length > MAX_OUTPUT_CHARS) {
            out += `... ${order.length - i} more nodes not shown; repeat the query with offset=${i}\n`;
            break;
        }
        out += block;
    }
    return out;
}

async function queryCodeGraph(
    projectName: string,
    query: string,
    depth: number = 1,
    limit: number = 5,
    relation: string | null = null,
    offset: number = 0
): Promise<string> {
    if (!(await hasCodeGraph(projectName))) {
        return "No code graph for this project. Run code_graph with op=index first.";
    }
    const collectionName = codeCollection(projectName);
    const projectFilter = { key: "project", match: { value: projectName } };

    const byLabel = (match: { any: string[] } | { text: string }, n: number) => client.scroll(collectionName, {
        filter: { must: [projectFilter, { key: "metadata.label", match }] },
        limit: n,
        with_payload: true,
        with_vector: false
    });
    const [byExact, bySubstring] = await Promise.all([
        byLabel({ any: [query, `${query}()`, `.${query}()`] }, limit),
        /[\p{L}\p{N}]/u.test(query) ? byLabel({ text: query }, limit * NAME_SCAN_FACTOR) : Promise.resolve({ points: [] })
    ]);
    const substringHits = bySubstring.points
        .map((p) => p.payload?.metadata as CodeNode | undefined)
        .filter((n): n is CodeNode => !!n)
        .sort((a, b) => a.label.length - b.label.length);

    const nodes = new Map<string, CodeNode>();
    const seeds: string[] = [];
    const addSeeds = (found: Array<CodeNode | undefined>) => {
        for (const node of found) {
            if (seeds.length >= limit) return;
            if (!node || nodes.has(node.node_id)) continue;
            nodes.set(node.node_id, node);
            seeds.push(node.node_id);
        }
    };
    addSeeds([...byExact.points.map((p) => p.payload?.metadata as CodeNode | undefined), ...substringHits]);
    const named = new Set(seeds);
    if (seeds.length < limit) {
        const [vector] = await embedTexts([query], "query");
        const byVector = await client.query(collectionName, { query: vector, limit, filter: { must: [projectFilter] }, with_payload: true });
        addSeeds(byVector.points.map((p) => p.payload?.metadata as CodeNode | undefined));
    }

    let frontier = [...seeds];
    const expand = new Set(seeds);
    for (let d = 0; d < depth && frontier.length > 0 && nodes.size < MAX_QUERY_NODES; d++) {
        for (const id of frontier) expand.add(id);
        const next = new Set<string>();
        for (const id of frontier) {
            const node = nodes.get(id)!;
            for (const e of [...node.out, ...node.in]) {
                if (relation && e.relation !== relation) continue;
                if (!nodes.has(e.id)) next.add(e.id);
            }
        }
        const wanted = [...next].slice(0, MAX_QUERY_NODES - nodes.size);
        if (wanted.length === 0) break;
        const fetched = await client.retrieve(collectionName, {
            ids: wanted.map((id) => codePointId(projectName, id)),
            with_payload: true
        });
        frontier = [];
        for (const p of fetched) {
            const node = p.payload?.metadata as CodeNode | undefined;
            if (!node || nodes.has(node.node_id)) continue;
            nodes.set(node.node_id, node);
            frontier.push(node.node_id);
        }
    }

    return renderCodeGraph(seeds, nodes, named, expand, offset);
}

async function searchCodeNodes(projectName: string, query: string, limit: number = 3, queryVector?: number[]): Promise<Array<{ score: number; label: string; location: string }>> {
    if (!(await hasCodeGraph(projectName))) return [];
    const vector = queryVector ?? (await embedTexts([query], "query"))[0];
    const { points } = await client.query(codeCollection(projectName), {
        query: vector,
        limit,
        filter: { must: [{ key: "project", match: { value: projectName } }] },
        with_payload: true
    });
    return points
        .filter((p) => p.payload?.metadata)
        .map((p) => ({ score: p.score, label: p.payload!.metadata.label, location: location(p.payload!.metadata) }));
}

export { parseGraph, renderCodeGraph, indexCodeGraph, extractNodes, projectNameOf, checkNodes, storeCodeGraph, queryCodeGraph, codeGraphStats, searchCodeNodes };
export type { CodeNode };
