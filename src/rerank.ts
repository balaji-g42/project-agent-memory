import { vectorRequest, type RerankJob, type RerankScores } from "./vectorRequest.js";

export const RERANK_POOL = 20;
export const KEYWORD_POOL = 10;
const MAX_DOCS = RERANK_POOL + KEYWORD_POOL;
const MAX_QUERY_CHARS = 200;
const MAX_DOC_CHARS = 400;

export async function rerankOn(): Promise<boolean> {
    const req = vectorRequest.getStore();
    if (req) return req.rerank;
    return (await import("./rerankModel.js")).rerankReady();
}

async function scoresFor(job: RerankJob): Promise<RerankScores | undefined> {
    const req = vectorRequest.getStore();
    if (req) {
        const known = req.scores.get(job.query);
        if (!known) req.unscored.push(job);
        return known;
    }
    try {
        return await (await import("./modelClient.js")).scoreJob(job);
    } catch (error) {
        console.error(`Reranking failed, keeping the search order: ${(error as Error).message}`);
        return undefined;
    }
}

export async function rerank<T extends { id: string | number; score: number; content?: unknown }>(query: string, hits: T[], limit: number): Promise<T[]> {
    const sorted = [...hits].sort((a, b) => b.score - a.score);
    const head = sorted.slice(0, MAX_DOCS);
    if (head.length < 2) return sorted.slice(0, limit);
    const scores = await scoresFor({
        query: query.slice(0, MAX_QUERY_CHARS),
        docs: Object.fromEntries(head.map(hit => [String(hit.id), String(hit.content ?? "").slice(0, MAX_DOC_CHARS)]))
    });
    if (!scores) return sorted.slice(0, limit);
    const scoreOf = (hit: T) => scores[String(hit.id)] ?? -Number.MAX_VALUE;
    head.sort((a, b) => scoreOf(b) - scoreOf(a));
    return [...head, ...sorted.slice(MAX_DOCS)].slice(0, limit);
}

export function parseScores(raw: unknown): Map<string, RerankScores> | string {
    const scores = new Map<string, RerankScores>();
    if (raw === undefined) return scores;
    if (!Array.isArray(raw)) return "scores must be a list of { query, scores }";
    for (const item of raw) {
        const values = item?.scores;
        if (typeof item?.query !== "string" || !values || typeof values !== "object" || !Object.values(values).every(Number.isFinite)) {
            return "each scores item needs a query and a finite number per entry id";
        }
        scores.set(item.query, { ...scores.get(item.query), ...values });
    }
    return scores;
}
