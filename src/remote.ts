import config from "./config.js";
import { claudeLoginEmail } from "./identity.js";
import type { RerankJob, RerankScores } from "./vectorRequest.js";

export function isRemote(): boolean {
    return Boolean(config.PAM_SERVER_URL);
}

const MAX_EMBED_ROUNDS = 4;
const RERANK_BUDGET_MS = 2500;

export async function forward(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; notices: string[] }> {
    if (!config.PAM_TOKEN) throw new Error("PAM_TOKEN is not configured; ask the PAM-server operator for a token");
    let body = args;
    if (tool === "code_graph" && args.op === "index") {
        if (typeof args.root !== "string" || !args.root) throw new Error("op=index requires root (absolute repo path)");
        const { extractNodes, projectNameOf } = await import("./mcp_tools/codeGraph.js");
        const { root, ...rest } = args;
        body = { ...rest, nodes: await extractNodes(root), code_base: projectNameOf(root) };
    }
    const vectors: Record<string, string> = {};
    let onServer = config.EMBED_ON === "server";
    let rerank = (tool === "recall" || tool === "memory_read") && await (await import("./rerankModel.js")).rerankReady();
    let scores: { query: string; scores: RerankScores }[] | undefined;
    for (let round = 0; round < MAX_EMBED_ROUNDS; round++) {
        const res = await fetch(`${config.PAM_SERVER_URL!.replace(/\/$/, "")}/call`, {
            method: "POST",
            headers: { Authorization: `Bearer ${config.PAM_TOKEN}`, "Content-Type": "application/json", "X-PAM-Email": claudeLoginEmail() ?? config.PAM_EMAIL ?? "" },
            body: JSON.stringify({ tool, args: body, vectors, model: config.EMBEDDING_MODEL, embed_on_server: onServer, rerank, scores })
        });
        const text = await res.text();
        if (res.status !== 428) return answer(res, text);
        const { embed, rerank: jobs } = JSON.parse(text) as { embed: string[]; rerank?: RerankJob[] };
        if (jobs) {
            try {
                scores = await scoreJobs(jobs);
            } catch (error) {
                console.error(`Reranking failed, keeping the search order: ${(error as Error).message}`);
                rerank = false;
            }
            continue;
        }
        try {
            const { getEmbeddingProvider } = await import("./embeddings.js");
            const made = await getEmbeddingProvider().embedTexts(embed);
            embed.forEach((t, i) => { vectors[t] = Buffer.from(new Float32Array(made[i]).buffer).toString("base64"); });
        } catch (error) {
            if (onServer) throw error;
            console.error(`Local embedding failed, asking PAM-server to embed: ${(error as Error).message}`);
            onServer = true;
        }
    }
    throw new Error(`PAM-server still needed embeddings after ${MAX_EMBED_ROUNDS} rounds`);
}

async function scoreJobs(jobs: RerankJob[]): Promise<{ query: string; scores: RerankScores }[]> {
    const { scoreJob } = await import("./modelClient.js");
    const deadline = Date.now() + RERANK_BUDGET_MS;
    const out = [];
    for (const job of jobs) out.push({ query: job.query, scores: await scoreJob(job, deadline - Date.now()) });
    return out;
}

function answer(res: Response, text: string): { text: string; isError: boolean; notices: string[] } {
    if (res.status !== 200 && res.status !== 422) throw new Error(`PAM-server ${res.status}: ${text}`);
    let notices: string[] = [];
    try { notices = JSON.parse(res.headers.get("x-pam-notice") ?? "[]"); } catch {}
    return { text, isError: res.status === 422, notices: Array.isArray(notices) ? notices.map(String) : [] };
}
