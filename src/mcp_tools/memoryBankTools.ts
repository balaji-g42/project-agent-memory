import { initMemoryBank, createMemoryBank, client } from "../init.js";
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { embeddingCache, queryCache, contextCache, patternCache, cacheKeys, cacheUtils } from "../cache.js";
import type { 
    MemoryType, 
    BatchLogEntry, 
    WorkspaceInfo,
    LinkDirection
} from "../types.js";

import { getEmbeddingProvider, embedTexts, withTask, type EmbedKind } from "../embeddings.js";
import { MAX_TEXT_LENGTH_FOR_EMBEDDING, MAX_ENTRY_LENGTH, tuning } from "../constants.js";
import config from "../config.js";
import {
    SESSION_ID,
    SETTINGS_TYPE,
    archiveName,
    bankName,
    minScoreForHeat
} from "../hiveConstants.js";
import {
    archiveDeleted,
    bankExists,
    casFilter,
    conflictMessage,
    foreignFilter,
    isVisibleToForeign,
    assertNoSecret,
    assertNoBulkShrink,
    stripPrivate,
    projectVisibility,
    scrollAll,
    snapshotOf,
    versionOf,
    visibilityFromFlag,
    type Visibility
} from "../hive.js";
import { currentUser, withChain } from "../identity.js";
import { route } from "../router.js";
import { KEYWORD_POOL, RERANK_POOL, rerank, rerankOn } from "../rerank.js";

interface ReadFilters {
    author?: string;
    since?: string;
}

function authorClauses(author?: string): any[] {
    return author ? [{ key: "written_by_user", match: { value: author } }] : [];
}

function sinceClauses(since?: string): any[] {
    return since ? [{ key: "timestamp", range: { gte: since } }] : [];
}

function expiredClause(): any {
    return { key: "metadata.expires_at", range: { lte: new Date().toISOString() } };
}

function checkWrite(content: string | undefined, metadata: Record<string, any> | undefined): void {
    if (content !== undefined && content.length > MAX_ENTRY_LENGTH) {
        throw new Error(`Content is ${content.length} characters; the limit is ${MAX_ENTRY_LENGTH}. Split it into smaller entries.`);
    }
    const expires = metadata?.expires_at;
    if (expires !== undefined && (typeof expires !== "string" || Number.isNaN(Date.parse(expires)))) {
        throw new Error("metadata.expires_at must be an ISO timestamp, e.g. 2026-12-31T00:00:00.000Z");
    }
}

/**
 * Cached embedding generation with performance optimization
 * @param texts - Array of texts to embed
 * @returns Array of embeddings
 */
async function getCachedEmbeddings(rawTexts: string[], kind: EmbedKind): Promise<number[][]> {
    const texts = withTask(rawTexts, kind);
    const provider = getEmbeddingProvider();
    const results: number[][] = [];
    const uncachedTexts: string[] = [];
    const uncachedIndices: number[] = [];

    // Check cache for each text
    texts.forEach((text, index) => {
        const cacheKey = cacheKeys.embedding(text);
        const cached = cacheUtils.getCached(embeddingCache, cacheKey);
        if (cached) {
            results[index] = cached;
        } else {
            uncachedTexts.push(text);
            uncachedIndices.push(index);
        }
    });

    // Generate embeddings for uncached texts
    if (uncachedTexts.length > 0) {
        const newEmbeddings = await provider.embedTexts(uncachedTexts);

        // Cache and store results
        uncachedTexts.forEach((text, i) => {
            const embedding = newEmbeddings[i];
            const cacheKey = cacheKeys.embedding(text);
            cacheUtils.setCached(embeddingCache, cacheKey, embedding);
            results[uncachedIndices[i]] = embedding;
        });
    }

    return results;
}

const MEMORY_TYPES: MemoryType[] = ["productContext", "activeContext", "systemPatterns", "decisionLog", "progress", "contextHistory", "customData", "knowledgeLink"];

// Context structured context types
const LIST_PAGE_SIZE = 256;
const PLACEHOLDER_PREFIX = "Initial placeholder for ";
const STRUCTURED_CONTEXT_TYPES:("productContext" | "activeContext")[] = ["productContext", "activeContext"];
const SYSTEM_PATTERN_TYPE: MemoryType = "systemPatterns";

// Interface definitions for return types
interface QueryResult {
    id: string | number;
    score: number;
    content: string;
    type: string;
    timestamp: string;
    metadata: Record<string, any>;
    version?: number;
    private?: boolean;
    previous?: Record<string, any>;
    project?: string;
    written_by?: string;
    written_by_user?: string;
    created_by_user?: string;
}

interface WriteStamp {
    writtenBy?: string;
    visibility?: Visibility;
}

interface UpdateOptions {
    caller?: string;
    expectedVersion?: number;
    isPrivate?: boolean;
    force?: boolean;
}

interface GraphEdgeInput {
    from_id: string;
    to_id: string;
    relation: string;
    description?: string;
}

interface NeighborResult {
    id: string;
    depth: number;
    via: string;
    content: string;
    type: string;
}

interface KnowledgeLink {
    id: string | number;
    sourceId: string;
    targetId: string;
    linkType: string;
    description: string;
    timestamp: string;
}

interface ContextHistoryEntry {
    id: string | number;
    contextType: string;
    changes: Record<string, any>;
    timestamp: string;
    pointId: string;
}

interface SystemPattern {
    id: string | number;
    pattern: string;
    timestamp: string;
}

interface WorkspaceStructure {
    projectName: string;
    detectedFiles: string[];
    detectedDirectories: string[];
    language: string;
    framework: string;
    timestamp: string;
}

interface InitializationResult {
    workspaceId: string | null;
    structure: WorkspaceStructure;
    initialized: boolean;
    error?: string;
}

interface ExportData {
    projectName: string;
    exportDate: string;
    sections: Record<string, any>;
}

interface ImportResult {
    imported: number;
    errors: string[];
    timestamp: string;
}

// ----- Log memory entry -----
async function logMemory(projectName: string, memoryType: MemoryType, content: string, topLevelId: string | null = null, metadata: Record<string, any> = {}, stamp: WriteStamp = {}, textToEmbed: string = content): Promise<string> {
    if (!MEMORY_TYPES.includes(memoryType)) {
        throw new Error(`Invalid memory type: ${memoryType}`);
    }
    await assertNoSecret(content, metadata);

    const collectionName = await initMemoryBank(projectName);

    // Embed content with caching
    const vectors = await getCachedEmbeddings([textToEmbed], "document");
    const vector = vectors[0];

    const pointId = topLevelId ? toPointId(topLevelId) : uuidv4();

    let version = 1;
    let visibility: Visibility | undefined = stamp.visibility;
    let existingPayload: Record<string, any> | undefined;
    if (topLevelId) {
        const [existing] = await client.retrieve(collectionName, { ids: [pointId], with_payload: true });
        if (existing) {
            existingPayload = existing.payload ?? {};
            version = versionOf(existing.payload) + 1;
            visibility = visibility ?? existing.payload?.visibility;
        }
    }

    const point = {
        id: pointId,
        vector,
        payload: withChain({
            type: memoryType,
            content,
            metadata,
            timestamp: new Date().toISOString(),
            project: projectName,
            version,
            written_by: stamp.writtenBy ?? projectName,
            written_by_session: SESSION_ID,
            written_by_user: currentUser(),
            created_by_user: existingPayload ? (existingPayload.created_by_user ?? existingPayload.written_by_user ?? currentUser()) : currentUser(),
            write_token: uuidv4(),
            ...(visibility ? { visibility } : {})
        }, existingPayload)
    };

    await client.upsert(collectionName, { wait: true, points: [point] });

    // Invalidate relevant caches
    cacheUtils.invalidateProjectCache(projectName);

    return pointId;
}

// ----- Query memory -----
function metadataFilterClauses(metadataFilter: Record<string, any> | null): any[] {
    if (!metadataFilter) return [];
    return Object.entries(metadataFilter).map(([key, value]) => (
        Array.isArray(value)
            ? { key: `metadata.${key}`, match: { any: value } }
            : { key: `metadata.${key}`, match: { value } }
    ));
}

function toQueryResult(point: { id: string | number; score?: number; payload?: Record<string, any> | null }, project?: string): QueryResult {
    const payload = point.payload ?? {};
    return {
        id: point.id,
        score: point.score ?? 0,
        content: payload.content,
        type: payload.type,
        timestamp: payload.timestamp,
        metadata: payload.metadata ?? {},
        ...(payload.version !== undefined ? { version: payload.version } : {}),
        ...(payload.visibility === "private" ? { private: true } : {}),
        ...(payload.previous ? { previous: payload.previous } : {}),
        ...(payload.written_by ? { written_by: payload.written_by } : {}),
        ...(payload.written_by_user ? { written_by_user: payload.written_by_user } : {}),
        ...(payload.created_by_user ? { created_by_user: payload.created_by_user } : {}),
        ...(project ? { project } : {})
    };
}

async function searchPoints(collection: string, vector: number[], keywords: string | null, limit: number, filter: any) {
    const [{ points }, matched] = await Promise.all([
        client.query(collection, { with_payload: true, query: vector, limit, filter }),
        keywords
            ? client.searchText(collection, { text: keywords, query: vector, limit: KEYWORD_POOL, filter }).catch(err => {
                console.error(`Keyword search failed, using vector search only: ${(err as Error).message}`);
                return { points: [] };
            })
            : { points: [] }
    ]);
    const seen = new Set(points.map(point => point.id));
    return [...points, ...matched.points.filter(point => !seen.has(point.id))];
}

async function rankedMemory(projectName: string, queryText: string, memoryType: string | null, limit: number, metadataFilter: Record<string, any> | null, filters: ReadFilters): Promise<QueryResult[]> {
    const wide = await rerankOn();
    const hits = await queryMemory(projectName, queryText, memoryType, limit, metadataFilter, filters, wide);
    return wide ? rerank(queryText, hits, limit) : hits;
}

async function queryMemory(projectName: string, queryText: string, memoryType: string | null = null, topK: number = 5, metadataFilter: Record<string, any> | null = null, filters: ReadFilters = {}, wide = false): Promise<QueryResult[]> {
    // Check cache first
    const cacheKey = cacheKeys.query(projectName, queryText, memoryType || undefined, topK) + (wide ? ":wide" : "") + (metadataFilter ? `:${JSON.stringify(metadataFilter)}` : "") + (filters.author || filters.since ? `:${JSON.stringify(filters)}` : "");
    const cachedResult = cacheUtils.getCached(queryCache, cacheKey);
    if (cachedResult) {
        return cachedResult;
    }

    const collectionName = `memory_bank_${projectName}`;

    // Use cached embeddings
    const vectors = await getCachedEmbeddings([queryText], "query");
    const vector = vectors[0];

    // Build filter
    const mustFilter: any[] = [{ key: "project", match: { value: projectName } }];
    if (memoryType) mustFilter.push({ key: "type", match: { value: memoryType } });
    mustFilter.push(...metadataFilterClauses(metadataFilter), ...authorClauses(filters.author), ...sinceClauses(filters.since));

    const search = (must: any[]) => searchPoints(collectionName, vector, wide ? queryText : null, wide ? Math.max(topK, RERANK_POOL) : topK,
        { must, must_not: [{ key: "type", match: { value: SETTINGS_TYPE } }, expiredClause()] });
    const span: { from?: string; to?: string } = filters.since ? {} : route(queryText);
    const windowed = span.from
        ? await search([...mustFilter, { key: "timestamp", range: { gte: span.from, ...(span.to ? { lte: new Date(Date.parse(span.to) - 1).toISOString() } : {}) } }])
        : [];
    const results = windowed.length ? windowed : await search(mustFilter);

    const formattedResults: QueryResult[] = results.map((hit: any) => toQueryResult(hit));

    // Cache the results
    cacheUtils.setCached(queryCache, cacheKey, formattedResults);

    return formattedResults;
}

async function logMemoryChunked(projectName: string, memoryType: MemoryType, content: string, topLevelId: string | null = null, metadata: Record<string, any> = {}, stamp: WriteStamp = {}): Promise<string[]> {
    if (content.length <= MAX_TEXT_LENGTH_FOR_EMBEDDING) {
        return [await logMemory(projectName, memoryType, content, topLevelId, metadata, stamp)];
    }

    const chunks = getEmbeddingProvider().chunkText(content, Infinity);
    const headId = topLevelId ? toPointId(topLevelId) : uuidv4();
    const head = await logMemory(projectName, memoryType, chunks[0], headId, { ...metadata, chunkGroup: headId, chunkIndex: 0, chunkCount: chunks.length }, stamp);
    return appendChunks(projectName, memoryType, head, chunks, metadata, stamp);
}

async function appendChunks(projectName: string, memoryType: MemoryType, headId: string, chunks: string[], metadata: Record<string, any>, stamp: WriteStamp): Promise<string[]> {
    const ids = [headId];
    for (let i = 1; i < chunks.length; i++) {
        ids.push(await logMemory(projectName, memoryType, chunks[i], null, { ...metadata, chunkGroup: headId, chunkIndex: i, chunkCount: chunks.length }, stamp));
    }
    await createKnowledgeLink(projectName, ids.slice(1).map((toId, i) => ({
        from_id: ids[i],
        to_id: toId,
        relation: "next_chunk"
    })));
    return ids;
}

const CHUNK_KEYS = ["chunkGroup", "chunkIndex", "chunkCount"];

async function rewriteChunkGroup(projectName: string, caller: string, headId: string, oldGroup: string | undefined, memoryType: MemoryType, chunks: string[] | null, metadata: Record<string, any>, visibility: Visibility | undefined): Promise<void> {
    if (oldGroup) {
        const { points } = await client.scroll(bankName(projectName), { filter: { must: [{ key: "metadata.chunkGroup", match: { value: oldGroup } }] }, limit: 1000, with_payload: false, with_vector: false });
        const stale = points.map(point => String(point.id)).filter(id => id !== headId);
        if (stale.length > 0) await deleteMemory(projectName, stale, caller);
    }
    if (chunks) {
        const base = Object.fromEntries(Object.entries(metadata).filter(([key]) => !CHUNK_KEYS.includes(key)));
        await appendChunks(projectName, memoryType, headId, chunks, base, { writtenBy: caller, visibility });
    }
}

async function listMemory(projectName: string, memoryType: string | null = null, limit: number = 20, metadataFilter: Record<string, any> | null = null, filters: ReadFilters = {}): Promise<QueryResult[]> {
    const collectionName = await initMemoryBank(projectName);

    const mustFilter: any[] = [{ key: "project", match: { value: projectName } }];
    if (memoryType) mustFilter.push({ key: "type", match: { value: memoryType } });
    mustFilter.push(...metadataFilterClauses(metadataFilter), ...authorClauses(filters.author), ...sinceClauses(filters.since));

    const points: any[] = [];
    let offset: string | number | null | undefined;
    do {
        const page = await client.scroll(collectionName, {
            filter: { must: mustFilter, must_not: [{ key: "type", match: { value: SETTINGS_TYPE } }, expiredClause()] },
            limit: Math.max(limit, LIST_PAGE_SIZE),
            ...(offset != null ? { offset } : {}),
            with_payload: true,
            with_vector: false
        });
        points.push(...page.points);
        offset = page.next_page_offset;
        if (points.filter((point: any) => !String(point.payload?.content ?? "").startsWith(PLACEHOLDER_PREFIX)).length >= limit) break;
    } while (offset != null);

    return points
        .filter((point: any) => !String(point.payload?.content ?? "").startsWith(PLACEHOLDER_PREFIX))
        .map((point: any) => toQueryResult(point))
        .sort((a: QueryResult, b: QueryResult) => String(b.timestamp).localeCompare(String(a.timestamp)))
        .slice(0, limit);
}

interface HiveQuery {
    query_text?: string;
    memory_type?: string;
    metadata_filter?: Record<string, any>;
    limit?: number;
    heat?: number;
    author?: string;
    since?: string;
}

async function searchHive(caller: string, targets: string[], q: HiveQuery): Promise<QueryResult[]> {
    const projects = [...new Set(targets)];
    if (projects.length > tuning.maxHiveProjects) {
        throw new Error(`At most ${tuning.maxHiveProjects} projects per call; pick the most relevant from memory_admin op=list_projects.`);
    }
    const limit = Math.min(q.limit ?? tuning.hiveDefaultLimit, tuning.hiveMaxLimit);
    const minScore = (config.DISTANCE_METRIC || "Cosine") === "Cosine" ? minScoreForHeat(q.heat ?? tuning.defaultHeat) : -Infinity;
    const vector = q.query_text ? (await getCachedEmbeddings([q.query_text], "query"))[0] : null;
    const wide = Boolean(q.query_text) && await rerankOn();

    const perProject = await Promise.all(projects.map(async (project): Promise<QueryResult[]> => {
        if (project === caller) {
            const own = q.query_text
                ? await queryMemory(project, q.query_text, q.memory_type ?? null, limit, q.metadata_filter ?? null, { author: q.author, since: q.since }, wide)
                : await listMemory(project, q.memory_type ?? null, limit, q.metadata_filter ?? null, { author: q.author, since: q.since });
            return own.map(r => ({ ...r, project }));
        }
        if (!(await bankExists(project))) return [];
        const visibility = await projectVisibility(project);
        const extra = [
            ...(q.memory_type ? [{ key: "type", match: { value: q.memory_type } }] : []),
            ...metadataFilterClauses(q.metadata_filter ?? null),
            ...authorClauses(q.author),
            ...sinceClauses(q.since)
        ];
        const filter = foreignFilter(project, visibility, extra);
        filter.must_not.push(expiredClause());
        if (vector) {
            const points = await searchPoints(bankName(project), vector, wide ? q.query_text! : null, wide ? Math.max(limit, RERANK_POOL) : limit, filter);
            return points
                .filter(hit => hit.score >= minScore && isVisibleToForeign(hit.payload, visibility))
                .map(hit => toQueryResult(hit, project));
        }
        const page = await client.scroll(bankName(project), { filter, limit: Math.max(limit, LIST_PAGE_SIZE), with_payload: true, with_vector: false });
        return page.points
            .filter(point => isVisibleToForeign(point.payload, visibility))
            .map(point => toQueryResult(point, project))
            .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    }));

    const merged = perProject.flat();
    if (wide) return rerank(q.query_text!, merged, limit);
    return (vector
        ? merged.sort((a, b) => b.score - a.score)
        : merged.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    ).slice(0, limit);
}

interface NearEntry { id: string; type: string; score: number; preview: string }

async function createMemory(
    caller: string,
    target: string | undefined,
    memoryType: MemoryType,
    content: string,
    id: string | null,
    metadata: Record<string, any>,
    isPrivate?: boolean,
    links: { to_id: string; relation: string }[] = []
): Promise<{ ids: string[]; similar?: { id: string | number; score: number }; related: NearEntry[]; linked: { to: string; relation: string }[] }> {
    content = stripPrivate(content);
    checkWrite(content, metadata);
    await assertNoSecret(content, metadata);
    const project = target ?? caller;
    const visibility = visibilityFromFlag(isPrivate);
    if (project !== caller) {
        if (links.length) throw new Error("links can only be set when writing to your own project");
        if (!(await bankExists(project))) throw new Error(`Project ${project} not found or not shared`);
        const effective = visibility ?? await projectVisibility(project);
        if (effective !== "public") throw new Error(`Project ${project} not found or not shared`);
        if (id) {
            const [existing] = await client.retrieve(bankName(project), { ids: [toPointId(id)], with_payload: false });
            if (existing) throw new Error(`${id} already exists in ${project}; use memory_update with expected_version`);
        }
    }
    if (links.length) {
        const found = await client.retrieve(await initMemoryBank(project), { ids: links.map(l => toPointId(l.to_id)), with_payload: false });
        const have = new Set(found.map(p => String(p.id)));
        const missing = links.filter(l => !have.has(toPointId(l.to_id)));
        if (missing.length) throw new Error(`links point to entries that do not exist: ${missing.map(l => l.to_id).join(", ")}`);
    }
    const canCompare = project === caller && content.length <= MAX_TEXT_LENGTH_FOR_EMBEDDING && (config.DISTANCE_METRIC || "Cosine") === "Cosine";
    const near: NearEntry[] = canCompare ? (await client.query(bankName(project), {
        with_payload: true,
        query: (await getCachedEmbeddings([content], "document"))[0],
        limit: Math.max(3, tuning.autoLinkCount),
        filter: {
            must: [{ key: "project", match: { value: project } }],
            must_not: [{ key: "type", match: { value: SETTINGS_TYPE } }, { key: "type", match: { value: "knowledgeLink" } }, { key: "type", match: { value: "contextHistory" } }]
        }
    })).points.filter((hit: any) => Number.isFinite(hit.score)).map((hit: any) => ({ id: String(hit.id), type: String(hit.payload?.type), score: Number(hit.score.toFixed(3)), preview: String(hit.payload?.content ?? "").slice(0, 100) })) : [];
    const match = id ? undefined : near.find(n => n.type === memoryType && n.score >= tuning.duplicateScore);
    const ids = await logMemoryChunked(project, memoryType, content, id, metadata, { writtenBy: caller, visibility });
    const edges = links.length
        ? links.map(l => ({ from_id: ids[0], to_id: l.to_id, relation: l.relation }))
        : near.filter(n => n.score >= tuning.autoLinkScore && n.id !== ids[0]).slice(0, tuning.autoLinkCount).map(n => ({ from_id: ids[0], to_id: n.id, relation: "similar" }));
    if (edges.length) await createKnowledgeLink(project, edges);
    const linked = edges.map(e => ({ to: e.to_id, relation: e.relation }));
    const related = near.filter(n => n.id !== ids[0]);
    return match ? { ids, similar: { id: match.id, score: match.score }, related, linked } : { ids, related, linked };
}

async function updateMemory(projectName: string, memoryId: string, content?: string, metadata?: Record<string, any>, options: UpdateOptions = {}): Promise<{ version: number; private?: boolean }> {
    const caller = options.caller ?? projectName;
    const foreign = caller !== projectName;
    const notFound = () => new Error(`Memory ${memoryId} not found in project ${projectName}`);
    if (content !== undefined) content = stripPrivate(content);
    checkWrite(content, metadata);
    await assertNoSecret(content, metadata);

    let visibilityDefault: Visibility = "public";
    if (foreign) {
        if (!(await bankExists(projectName))) throw notFound();
        if (options.isPrivate !== undefined) throw new Error("Only the owning project can change an entry's visibility");
        if (options.expectedVersion === undefined) {
            throw new Error("expected_version is required when updating another project's entry; read the entry first and pass its version");
        }
        visibilityDefault = await projectVisibility(projectName);
    }
    const collectionName = foreign ? bankName(projectName) : await initMemoryBank(projectName);

    const pointId = toPointId(memoryId);
    const attempts = options.expectedVersion === undefined ? 3 : 1;
    const chunks = content !== undefined && content.length > MAX_TEXT_LENGTH_FOR_EMBEDDING ? getEmbeddingProvider().chunkText(content, Infinity) : null;
    const vectorOfNewContent = content !== undefined ? (await getCachedEmbeddings(chunks ?? [content], "document"))[0] : null;

    for (let attempt = 1; ; attempt++) {
        const [previous] = await client.retrieve(collectionName, { ids: [pointId], with_payload: true, with_vector: true });
        if (!previous || (foreign && !isVisibleToForeign(previous.payload, visibilityDefault))) throw notFound();

        const previousPayload = previous.payload ?? {};
        if (options.expectedVersion !== undefined && options.expectedVersion !== versionOf(previousPayload)) {
            throw new Error(conflictMessage(memoryId, previousPayload));
        }

        const nextContent = chunks ? chunks[0] : content ?? String(previousPayload.content ?? "");
        if (content !== undefined) assertNoBulkShrink(String(previousPayload.content ?? ""), content, options.force);
        const vector = vectorOfNewContent ?? previous.vector as number[];
        const nextMetadata: Record<string, any> = metadata
            ? { ...(previousPayload.metadata as Record<string, any> ?? {}), ...metadata }
            : { ...(previousPayload.metadata ?? {}) };
        const oldGroup = (previousPayload.metadata as Record<string, any> | undefined)?.chunkGroup;
        const regroup = content !== undefined && (chunks !== null || oldGroup !== undefined);
        if (regroup) {
            for (const key of CHUNK_KEYS) delete nextMetadata[key];
            if (chunks) Object.assign(nextMetadata, { chunkGroup: String(pointId), chunkIndex: 0, chunkCount: chunks.length });
        }

        let visibility: Visibility | undefined = options.isPrivate !== undefined ? visibilityFromFlag(options.isPrivate) : previousPayload.visibility;

        const token = uuidv4();
        const { previous: _superseded, ...basePayload } = previousPayload;
        const payload = withChain({
            ...basePayload,
            content: nextContent,
            metadata: nextMetadata,
            timestamp: new Date().toISOString(),
            version: versionOf(previousPayload) + 1,
            written_by: caller,
            written_by_session: SESSION_ID,
            written_by_user: currentUser(),
            created_by_user: previousPayload.created_by_user ?? previousPayload.written_by_user ?? currentUser(),
            write_token: token,
            ...(visibility ? { visibility } : {}),
            ...(foreign ? { previous: snapshotOf(previousPayload) } : {})
        }, previousPayload);

        await client.upsert(collectionName, {
            wait: true,
            update_mode: "update_only",
            update_filter: casFilter(previousPayload),
            points: [{ id: pointId, vector, payload }]
        });

        const [written] = await client.retrieve(collectionName, { ids: [pointId], with_payload: true });
        if (!written) throw notFound();
        if (written.payload?.write_token === token) {
            if (regroup) await rewriteChunkGroup(projectName, caller, String(pointId), oldGroup, previousPayload.type as MemoryType, chunks, nextMetadata, visibility);
            cacheUtils.invalidateProjectCache(projectName);
            return { version: payload.version, ...(visibility === "private" ? { private: true } : {}) };
        }
        if (attempt >= attempts) {
            throw new Error(options.expectedVersion !== undefined
                ? conflictMessage(memoryId, written.payload ?? {})
                : `Could not update ${memoryId}: it kept changing. Re-read and retry.`);
        }
    }
}

function assertCanDelete(records: Array<{ id: string | number; payload?: Record<string, any> | null }>): void {
    if (currentUser() === config.PAM_ADMIN_USER) return;
    const refused = records.filter(record => {
        const author = record.payload?.created_by_user ?? record.payload?.written_by_user;
        return author && author !== currentUser();
    });
    if (refused.length > 0) {
        throw new Error(`Only the author or admin can delete ${refused.map(record => record.id).join(", ")}; use memory_update instead.`);
    }
}

async function dropLinksTo(collection: string, ids: Array<string | number>): Promise<void> {
    const link = { key: "type", match: { value: "knowledgeLink" } };
    const match = { any: ids.map(String) };
    const found = (await Promise.all(["metadata.sourceId", "metadata.targetId"].map(key => scrollAll(collection, { must: [link, { key, match }] }, false)))).flat();
    if (found.length > 0) await client.delete(collection, { wait: true, points: [...new Set(found.map(point => point.id))] });
}

async function deleteMemory(projectName: string, memoryIds: string[], caller: string = projectName): Promise<number> {
    if (caller !== projectName) {
        if (!(await bankExists(projectName))) return 0;
        const visibility = await projectVisibility(projectName);
        const records = await client.retrieve(bankName(projectName), { ids: memoryIds.map(toPointId), with_payload: true, with_vector: true });
        const visible = records.filter(record => isVisibleToForeign(record.payload, visibility));
        assertCanDelete(visible);
        for (const record of visible) {
            await archiveDeleted(projectName, caller, record.id, record.vector as number[], record.payload ?? {});
        }
        if (visible.length > 0) {
            await client.delete(bankName(projectName), { wait: true, points: visible.map(record => record.id) });
            await dropLinksTo(bankName(projectName), visible.map(record => record.id));
            cacheUtils.invalidateProjectCache(projectName);
        }
        return visible.length;
    }

    const collectionName = await initMemoryBank(projectName);

    const existing = await client.retrieve(collectionName, { ids: memoryIds.map(toPointId), with_payload: true });
    if (existing.length === 0) {
        return 0;
    }
    assertCanDelete(existing);

    await client.delete(collectionName, { wait: true, points: existing.map((point: { id: string | number }) => point.id) });
    await dropLinksTo(collectionName, existing.map((point: { id: string | number }) => point.id));
    cacheUtils.invalidateProjectCache(projectName);
    return existing.length;
}

async function createCollection(projectName: string): Promise<string> {
    const collectionName = `memory_bank_${projectName}`;
    const existing = await client.getCollections();
    if (existing.collections.some((c: { name: string }) => c.name === collectionName)) {
        throw new Error(`Memory bank ${collectionName} already exists. Nothing was changed.`);
    }
    return createMemoryBank(projectName);
}

async function deleteCollection(projectName: string): Promise<boolean> {
    const collectionName = `memory_bank_${projectName}`;
    const result = await client.deleteCollection(collectionName);
    await client.deleteCollection(archiveName(projectName)).catch(() => undefined);
    cacheUtils.invalidateProjectCache(projectName);
    return result;
}

// ----- Log structured memory entry (for ConPort contexts) -----
const STRUCTURED_CONTEXT_NAMESPACE = "6f9b6c1e-4c4e-5a2f-9a7c-0d1f2e3a4b5c";
const EXTERNAL_ID_NAMESPACE = "1b4d7c8a-9e2f-5b3c-8d6a-7f0e1c2b3a4d";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toPointId(externalId: string): string {
    if (UUID_RE.test(externalId)) return externalId;
    if (/^\d+$/.test(externalId)) return externalId;
    return uuidv5(externalId, EXTERNAL_ID_NAMESPACE);
}

function structuredContextId(projectName: string, contextType: string): string {
    return uuidv5(`${projectName}:${contextType}`, STRUCTURED_CONTEXT_NAMESPACE);
}

async function logStructuredMemory(projectName: string, contextType: "productContext" | "activeContext", content: string | Record<string, any>, topLevelId: string | null = null): Promise<string> {
    if (!STRUCTURED_CONTEXT_TYPES.includes(contextType)) {
        throw new Error(`Invalid structured context type: ${contextType}`);
    }
    await assertNoSecret(content);

    const collectionName = await initMemoryBank(projectName);

    // Embed content - convert to string for embedding
    const contentString = typeof content === 'string' ? content : JSON.stringify(content);
    const vector = (await embedTexts([contentString], "document"))[0];

    const pointId = topLevelId || structuredContextId(projectName, contextType);

    const point = {
        id: pointId,
        vector,
        payload: {
            type: contextType,
            content: typeof content === 'string' ? content : JSON.stringify(content),
            structured: true,
            timestamp: new Date().toISOString(),
            project: projectName
        }
    };

    await client.upsert(collectionName, { wait: true, points: [point] });
    contextCache.getCache().delete(cacheKeys.structuredContext(projectName, contextType));
    return pointId;
}

// ----- Get structured context -----
async function getStructuredContext(projectName: string, contextType: "productContext" | "activeContext"): Promise<Record<string, any>> {
    if (!STRUCTURED_CONTEXT_TYPES.includes(contextType)) {
        throw new Error(`Invalid structured context type: ${contextType}`);
    }

    // Check cache first
    const cacheKey = cacheKeys.structuredContext(projectName, contextType);
    const cachedResult = cacheUtils.getCached(contextCache, cacheKey);
    if (cachedResult) {
        return cachedResult;
    }

    const collectionName = `memory_bank_${projectName}`;

    // Get the most recent entry for this context type
    let results: Array<{ payload?: Record<string, any> | null }> = await client.retrieve(collectionName, {
        ids: [structuredContextId(projectName, contextType)],
        with_payload: true,
        with_vector: false
    });

    if (results.length === 0) {
        results = (await client.query(collectionName, {
            query: (await getCachedEmbeddings([`context type: ${contextType}`], "query"))[0],
            limit: 1,
            filter: {
                must: [
                    { key: "project", match: { value: projectName } },
                    { key: "type", match: { value: contextType } },
                    { key: "structured", match: { value: true } }
                ]
            },
            with_payload: true,
            with_vector: false
        })).points;
    }

    let contextResult: Record<string, any>;
    if (results.length === 0) {
        contextResult = {}; // Return empty object if no context exists
    } else {
        const payload = results[0].payload;
        try {
            contextResult = typeof payload?.content === 'string' ? JSON.parse(payload.content) : payload?.content;
        } catch (e) {
            contextResult = payload?.content || {}; // Return as string if not valid JSON
        }
    }

    // Cache the result
    cacheUtils.setCached(contextCache, cacheKey, contextResult);

    return contextResult;
}

// ----- Update structured context with patch -----
async function updateStructuredContext(projectName: string, contextType: "productContext" | "activeContext", patchContent: Record<string, any>): Promise<string> {
    if (!STRUCTURED_CONTEXT_TYPES.includes(contextType)) {
        throw new Error(`Invalid structured context type: ${contextType}`);
    }

    // Get current context
    const currentContext = await getStructuredContext(projectName, contextType);

    // Apply patch - merge objects
    const updatedContext = { ...currentContext, ...patchContent };

    // Handle special delete sentinel
    Object.keys(patchContent).forEach(key => {
        if (patchContent[key] === "__DELETE__") {
            delete updatedContext[key];
        }
    });

    // Log the updated context with history tracking
    const pointId = await logStructuredMemory(projectName, contextType, updatedContext);

    // Store history entry
    const historyEntry = {
        contextType,
        changes: patchContent,
        timestamp: new Date().toISOString(),
        pointId
    };

    await logMemory(projectName, "contextHistory", JSON.stringify(historyEntry), null, {}, {}, JSON.stringify({ contextType, changes: patchContent }));

    // Invalidate context cache
    const cacheKey = cacheKeys.structuredContext(projectName, contextType);
    contextCache.getCache().delete(cacheKey);

    return pointId;
}

// ----- Knowledge graph linking -----
const MAX_GRAPH_EDGES = 10000;

async function createKnowledgeLink(projectName: string, edges: GraphEdgeInput[]): Promise<KnowledgeLink[]> {
    await assertNoSecret(edges);
    const collectionName = await initMemoryBank(projectName);

    const timestamp = new Date().toISOString();
    const contents = edges.map(edge =>
        edge.description || `${edge.from_id} ${edge.relation} ${edge.to_id}`
    );
    const vectors = await getCachedEmbeddings(edges.map(edge => edge.description || edge.relation), "document");

    const points = edges.map((edge, i) => ({
        id: uuidv4(),
        vector: vectors[i],
        payload: {
            type: "knowledgeLink",
            content: contents[i],
            metadata: {
                sourceId: toPointId(edge.from_id),
                targetId: toPointId(edge.to_id),
                linkType: edge.relation
            },
            timestamp,
            project: projectName
        }
    }));

    await client.upsert(collectionName, { wait: true, points });
    cacheUtils.invalidateProjectCache(projectName);

    return points.map(point => ({
        id: point.id,
        sourceId: point.payload.metadata.sourceId,
        targetId: point.payload.metadata.targetId,
        linkType: point.payload.metadata.linkType,
        description: point.payload.content,
        timestamp
    }));
}

async function getAllKnowledgeLinks(projectName: string, linkType: string | null = null): Promise<KnowledgeLink[]> {
    const collectionName = await initMemoryBank(projectName);

    const mustFilter: any[] = [
        { key: "project", match: { value: projectName } },
        { key: "type", match: { value: "knowledgeLink" } }
    ];
    if (linkType) mustFilter.push({ key: "metadata.linkType", match: { value: linkType } });

    const response = await client.scroll(collectionName, {
        filter: { must: mustFilter },
        limit: MAX_GRAPH_EDGES,
        with_payload: true,
        with_vector: false
    });

    return response.points.map((point: any) => ({
        id: point.id,
        sourceId: point.payload?.metadata?.sourceId,
        targetId: point.payload?.metadata?.targetId,
        linkType: point.payload?.metadata?.linkType,
        description: point.payload?.content,
        timestamp: point.payload?.timestamp
    }));
}

async function getKnowledgeLinks(projectName: string, entityId: string, linkType: string | null = null, direction: LinkDirection = "both"): Promise<KnowledgeLink[]> {
    const links = await getAllKnowledgeLinks(projectName, linkType);
    const nodeId = toPointId(entityId);
    return links.filter(link =>
        (direction !== "incoming" && link.sourceId === nodeId) ||
        (direction !== "outgoing" && link.targetId === nodeId)
    );
}

async function getNeighbors(projectName: string, entityId: string, linkType: string | null = null, depth: number = 1, direction: LinkDirection = "both"): Promise<NeighborResult[]> {
    const links = await getAllKnowledgeLinks(projectName, linkType);

    const nodeId = toPointId(entityId);
    const reached = new Map<string, { depth: number; via: string }>();
    let frontier = [nodeId];
    const seen = new Set<string>([nodeId]);

    for (let level = 1; level <= depth && frontier.length > 0; level++) {
        const next: string[] = [];
        for (const link of links) {
            const hops: [string, string][] = [];
            if (direction !== "incoming" && frontier.includes(link.sourceId)) {
                hops.push([link.targetId, link.linkType]);
            }
            if (direction !== "outgoing" && frontier.includes(link.targetId)) {
                hops.push([link.sourceId, link.linkType]);
            }
            for (const [id, relation] of hops) {
                if (seen.has(id)) continue;
                seen.add(id);
                reached.set(id, { depth: level, via: relation });
                next.push(id);
            }
        }
        frontier = next;
    }

    if (reached.size === 0) return [];

    const collectionName = await initMemoryBank(projectName);
    const points = await client.retrieve(collectionName, {
        ids: [...reached.keys()],
        with_payload: true,
        with_vector: false
    });

    return points.map((point: any) => ({
        id: String(point.id),
        depth: reached.get(String(point.id))!.depth,
        via: reached.get(String(point.id))!.via,
        content: point.payload?.content,
        type: point.payload?.type
    })).sort((a: { depth: number }, b: { depth: number }) => a.depth - b.depth);
}

async function deleteKnowledgeLinks(projectName: string, linkIds: string[]): Promise<number> {
    const collectionName = await initMemoryBank(projectName);
    await client.delete(collectionName, { points: linkIds });
    cacheUtils.invalidateProjectCache(projectName);
    return linkIds.length;
}

// ----- Get context history -----
async function getContextHistory(projectName: string, contextType: "productContext" | "activeContext", limit: number = 10): Promise<ContextHistoryEntry[]> {
    if (!STRUCTURED_CONTEXT_TYPES.includes(contextType)) {
        throw new Error(`Invalid structured context type: ${contextType}`);
    }

    const collectionName = `memory_bank_${projectName}`;

    const { points: results } = await client.query(collectionName, {
        with_payload: true,
        query: (await embedTexts(["context history"], "query"))[0],
        limit: limit * 4,
        filter: {
            must: [
                { key: "project", match: { value: projectName } },
                { key: "type", match: { value: "contextHistory" } }
            ]
        }
    });

    return results.map((hit: any) => {
        try {
            const historyData = JSON.parse(hit.payload?.content);
            if (historyData.contextType !== contextType) return null;
            return {
                id: hit.id,
                contextType: historyData.contextType,
                changes: historyData.changes,
                timestamp: historyData.timestamp,
                pointId: historyData.pointId
            };
        } catch (e) {
            return null;
        }
    }).filter((item: any): item is ContextHistoryEntry => item !== null).slice(0, limit);
}

// ----- Batch operations -----

/**
 * Batch log multiple memory entries
 * @param projectName - Name of the project
 * @param entries - Array of {memoryType, content, topLevelId} objects
 * @returns Array of logged entry IDs
 */
async function batchLogMemory(projectName: string, entries: BatchLogEntry[]): Promise<string[]> {
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error("Entries must be a non-empty array");
    }
    await assertNoSecret(entries);

    const collectionName = await initMemoryBank(projectName);
    const points: any[] = [];

    // Process all entries in parallel for embedding
    const embedPromises = entries.map(entry => {
        if (!MEMORY_TYPES.includes(entry.memoryType)) {
            throw new Error(`Invalid memory type: ${entry.memoryType}`);
        }
        return getCachedEmbeddings([entry.content], "document");
    });

    const vectors = await Promise.all(embedPromises);

    // Create points
    entries.forEach((entry, index) => {
        const pointId = entry.topLevelId ? toPointId(entry.topLevelId) : uuidv4();
        const point = {
            id: pointId,
            vector: vectors[index][0],
            payload: {
                type: entry.memoryType,
                content: entry.content,
                timestamp: new Date().toISOString(),
                project: projectName
            }
        };
        points.push(point);
    });

    await client.upsert(collectionName, { wait: true, points });
    return points.map(point => point.id);
}

// ----- System patterns management -----

/**
 * Get all system patterns for a project
 * @param projectName - Name of the project
 * @param limit - Maximum number of patterns to return
 * @returns Array of system patterns
 */
async function getSystemPatterns(projectName: string, limit: number = 50): Promise<SystemPattern[]> {
    // Check cache first
    const cacheKey = cacheKeys.systemPatterns(projectName, limit);
    const cachedResult = cacheUtils.getCached(patternCache, cacheKey);
    if (cachedResult) {
        return cachedResult;
    }

    const collectionName = `memory_bank_${projectName}`;

    const { points: results } = await client.query(collectionName, {
        with_payload: true,
        query: (await getCachedEmbeddings(["system patterns and conventions"], "query"))[0],
        limit: limit,
        filter: {
            must: [
                { key: "project", match: { value: projectName } },
                { key: "type", match: { value: SYSTEM_PATTERN_TYPE } }
            ]
        }
    });

    const formattedResults: SystemPattern[] = results.map((hit: any) => ({
        id: hit.id,
        pattern: hit.payload?.content,
        timestamp: hit.payload?.timestamp
    }));

    // Cache the results
    cacheUtils.setCached(patternCache, cacheKey, formattedResults);

    return formattedResults;
}

// ----- Progress tracking with status updates -----

// ----- Custom data storage -----

/**
 * Initialize workspace and detect project structure
 * @param projectName - Name of the project
 * @param workspaceInfo - Workspace information (optional)
 * @returns Initialization result with detected workspace structure
 */
async function initializeWorkspace(projectName: string, workspaceInfo: WorkspaceInfo = {}): Promise<InitializationResult> {
    try {
        const collectionName = await initMemoryBank(projectName);

        // Detect workspace structure
        const workspaceStructure: WorkspaceStructure = {
            projectName,
            detectedFiles: workspaceInfo.files || [],
            detectedDirectories: workspaceInfo.directories || [],
            language: detectProjectLanguage(workspaceInfo),
            framework: detectFramework(workspaceInfo),
            timestamp: new Date().toISOString()
        };

        // Store workspace detection result
        const workspaceData = JSON.stringify(workspaceStructure);
        const vector = (await embedTexts([JSON.stringify({ ...workspaceStructure, timestamp: undefined })], "document"))[0];

        const pointId = uuidv4();
        const point = {
            id: pointId,
            vector,
            payload: {
                type: "workspaceInit",
                content: workspaceData,
                project: projectName,
                timestamp: new Date().toISOString()
            }
        };

        await client.upsert(collectionName, { wait: true, points: [point] });

        // Initialize basic memory contexts if they don't exist
        await initializeBasicContexts(projectName);

        return {
            workspaceId: pointId,
            structure: workspaceStructure,
            initialized: true
        };
    } catch (error) {
        // Fallback: return workspace structure without storing when the database is unavailable
        const workspaceStructure: WorkspaceStructure = {
            projectName,
            detectedFiles: workspaceInfo.files || [],
            detectedDirectories: workspaceInfo.directories || [],
            language: detectProjectLanguage(workspaceInfo),
            framework: detectFramework(workspaceInfo),
            timestamp: new Date().toISOString()
        };

        return {
            workspaceId: null,
            structure: workspaceStructure,
            initialized: false,
            error: "memory database unavailable"
        };
    }
}

/**
 * Detect project language from file extensions
 * @param workspaceInfo - Workspace information
 * @returns Detected language
 */
function detectProjectLanguage(workspaceInfo: WorkspaceInfo): string {
    const files = workspaceInfo.files || [];
    const extensions = files.map(f => f.split('.').pop()).filter((ext): ext is string => !!ext);

    const languageMap: Record<string, string> = {
        'js': 'JavaScript',
        'ts': 'TypeScript',
        'py': 'Python',
        'java': 'Java',
        'cpp': 'C++',
        'c': 'C',
        'cs': 'C#',
        'php': 'PHP',
        'rb': 'Ruby',
        'go': 'Go',
        'rs': 'Rust'
    };

    for (const ext of extensions) {
        if (languageMap[ext]) {
            return languageMap[ext];
        }
    }

    return 'Unknown';
}

/**
 * Detect framework from common files/directories
 * @param workspaceInfo - Workspace information
 * @returns Detected framework
 */
function detectFramework(workspaceInfo: WorkspaceInfo): string {
    const files = workspaceInfo.files || [];
    const directories = workspaceInfo.directories || [];

    // Node.js frameworks
    if (files.includes('package.json')) {
        if (files.includes('next.config.js') || directories.includes('pages') || directories.includes('app')) {
            return 'Next.js';
        }
        if (files.includes('nuxt.config.js')) {
            return 'Nuxt.js';
        }
        if (directories.includes('src') && files.includes('angular.json')) {
            return 'Angular';
        }
        if (files.includes('vue.config.js') || directories.includes('src') && files.some(f => f.includes('vue'))) {
            return 'Vue.js';
        }
        return 'Node.js';
    }

    // Python frameworks
    if (files.includes('requirements.txt') || files.includes('setup.py')) {
        if (directories.includes('migrations') && files.includes('manage.py')) {
            return 'Django';
        }
        if (files.includes('app.py') && directories.includes('templates')) {
            return 'Flask';
        }
        return 'Python';
    }

    // .NET
    if (files.some(f => f.endsWith('.csproj'))) {
        return '.NET';
    }

    return 'Unknown';
}

/**
 * Initialize basic memory contexts for a new project
 * @param projectName - Name of the project
 */
async function initializeBasicContexts(projectName: string): Promise<void> {
    // Check if contexts already exist
    const existingProductContext = await getStructuredContext(projectName, 'productContext');
    const existingActiveContext = await getStructuredContext(projectName, 'activeContext');

    if (!existingProductContext || Object.keys(existingProductContext).length === 0) {
        await logStructuredMemory(projectName, 'productContext', {
            projectName,
            description: `Project ${projectName} initialized`,
            goals: [],
            features: [],
            technologies: [],
            status: 'initialized'
        });
    }

    if (!existingActiveContext || Object.keys(existingActiveContext).length === 0) {
        await logStructuredMemory(projectName, 'activeContext', {
            currentFocus: `Project ${projectName} workspace initialized`,
            recentChanges: ['Workspace detection completed'],
            openQuestions: [],
            nextSteps: ['Configure project settings', 'Set up development environment']
        });
    }
}

/**
 * Export memory data to markdown format
 * @param projectName - Name of the project
 * @param memoryTypes - Types of memory to export
 * @returns Markdown formatted export
 */
async function exportMemoryToMarkdown(projectName: string, memoryTypes: MemoryType[] | null = null): Promise<string> {
    try {
        const exportData: ExportData = {
            projectName,
            exportDate: new Date().toISOString(),
            sections: {}
        };

        const typesToExport = memoryTypes || ['productContext', 'activeContext', 'systemPatterns', 'decisionLog', 'progress'] as MemoryType[];

        for (const type of typesToExport) {
            if (STRUCTURED_CONTEXT_TYPES.includes(type as any)) {
                const context = await getStructuredContext(projectName, type as "productContext" | "activeContext");
                exportData.sections[type] = context;
            } else {
                // For non-structured types, get recent entries
                const results = await queryMemory(projectName, type, type, 50);
                exportData.sections[type] = results.map(r => ({
                    content: r.content,
                    timestamp: r.timestamp
                }));
            }
        }

        // Convert to markdown
        return convertToMarkdown(exportData);
    } catch (error) {
        // Fallback: return basic markdown when the database is unavailable
        const exportData: ExportData = {
            projectName,
            exportDate: new Date().toISOString(),
            sections: {
                error: "memory database unavailable for export"
            }
        };

        return convertToMarkdown(exportData);
    }
}

/**
 * Import memory data from markdown
 * @param projectName - Name of the project
 * @param markdownContent - Markdown content to import
 * @returns Import results
 */
async function importMemoryFromMarkdown(projectName: string, markdownContent: string): Promise<ImportResult> {
    const importResults: ImportResult = {
        imported: 0,
        errors: [],
        timestamp: new Date().toISOString()
    };

    let parsedData: { sections: Record<string, Array<{ heading: string; content: string }>> };
    try {
        parsedData = parseMarkdownToMemory(markdownContent);
    } catch (error) {
        importResults.errors.push((error as Error).message);
        return importResults;
    }

    for (const [type, entries] of Object.entries(parsedData.sections)) {
        if (!ALL_MEMORY_TYPES.includes(type as MemoryType)) {
            importResults.errors.push(`Unknown section, skipped: ${type}`);
            continue;
        }

        try {
            if (STRUCTURED_CONTEXT_TYPES.includes(type as any)) {
                const context = entriesToStructuredObject(entries);
                if (Object.keys(context).length === 0) continue;
                await updateStructuredContext(projectName, type as "productContext" | "activeContext", context);
                importResults.imported++;
            } else {
                for (const entry of entries) {
                    const content = entry.content.replace(/\n?\*[^*\n]*\*$/, '').trim();
                    if (!content) continue;
                    await logMemoryChunked(projectName, type as MemoryType, content);
                    importResults.imported++;
                }
            }
        } catch (error) {
            importResults.errors.push(`${type}: ${(error as Error).message}`);
        }
    }

    return importResults;
}

/**
 * Convert memory data to markdown format
 * @param exportData - Data to convert
 * @returns Markdown string
 */
function convertToMarkdown(exportData: ExportData): string {
    let markdown = `# Memory Export - ${exportData.projectName}\n\n`;
    markdown += `**Export Date:** ${new Date(exportData.exportDate).toLocaleString()}\n\n`;

    for (const [section, data] of Object.entries(exportData.sections)) {
        markdown += `## ${section.charAt(0).toUpperCase() + section.slice(1)}\n\n`;

        if (Array.isArray(data)) {
            data.forEach((item: any, index: number) => {
                markdown += `### Entry ${index + 1}\n`;
                markdown += `${item.content}\n\n`;
                if (item.timestamp) {
                    markdown += `*${new Date(item.timestamp).toLocaleString()}*\n\n`;
                }
            });
        } else if (typeof data === 'object') {
            for (const [key, value] of Object.entries(data)) {
                markdown += `### ${key}\n`;
                if (Array.isArray(value)) {
                    markdown += value.map(v => `- ${v}`).join('\n') + '\n\n';
                } else {
                    markdown += `${value}\n\n`;
                }
            }
        }

        markdown += '---\n\n';
    }

    return markdown;
}

/**
 * Parse markdown back to memory structure
 * @param markdown - Markdown content
 * @returns Parsed memory data
 */
const ALL_MEMORY_TYPES: MemoryType[] = [
    "productContext",
    "activeContext",
    "systemPatterns",
    "decisionLog",
    "progress",
    "contextHistory",
    "customData"
];

function canonicalMemoryType(heading: string): MemoryType | null {
    const normalized = heading.trim().toLowerCase().replace(/\s+/g, '');
    return ALL_MEMORY_TYPES.find(t => t.toLowerCase() === normalized) ?? null;
}

function parseMarkdownToMemory(markdown: string): { sections: Record<string, Array<{ heading: string; content: string }>> } {
    const sections: Record<string, Array<{ heading: string; content: string }>> = {};
    const lines = markdown.split('\n');
    let currentSection: string | null = null;
    let currentEntry: { heading: string; content: string } | null = null;

    for (const line of lines) {
        if (line.startsWith('## ')) {
            const type = canonicalMemoryType(line.substring(3));
            currentSection = type ?? line.substring(3).trim();
            currentEntry = null;
            sections[currentSection] = [];
        } else if (line.startsWith('### ') && currentSection) {
            currentEntry = { heading: line.substring(4).trim(), content: '' };
            sections[currentSection].push(currentEntry);
        } else if (currentEntry && line.trim()) {
            currentEntry.content = currentEntry.content
                ? currentEntry.content + '\n' + line
                : line;
        }
    }

    return { sections };
}

function entriesToStructuredObject(entries: Array<{ heading: string; content: string }>): Record<string, any> {
    const result: Record<string, any> = {};
    for (const entry of entries) {
        const lines = entry.content.split('\n').filter(l => l.trim());
        if (lines.length > 0 && lines.every(l => l.trimStart().startsWith('- '))) {
            result[entry.heading] = lines.map(l => l.trimStart().slice(2));
        } else {
            result[entry.heading] = entry.content;
        }
    }
    return result;
}

export {
    logMemory,
    queryMemory,
    rankedMemory,
    getCachedEmbeddings,
    listMemory,
    logMemoryChunked,
    searchHive,
    createMemory,
    toPointId,
    updateMemory,
    deleteMemory,
    deleteCollection,
    createCollection,
    logStructuredMemory,
    getStructuredContext,
    updateStructuredContext,
    createKnowledgeLink,
    getKnowledgeLinks,
    getNeighbors,
    deleteKnowledgeLinks,
    getContextHistory,
    batchLogMemory,
    getSystemPatterns,
    initializeWorkspace,
    exportMemoryToMarkdown,
    importMemoryFromMarkdown
};
