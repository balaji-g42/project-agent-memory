import config from "./config.js";
import { claudeLoginEmail } from "./identity.js";

export function isRemote(): boolean {
    return Boolean(config.PAM_SERVER_URL);
}

const MAX_EMBED_ROUNDS = 4;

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
    for (let round = 0; round < MAX_EMBED_ROUNDS; round++) {
        const res = await fetch(`${config.PAM_SERVER_URL!.replace(/\/$/, "")}/call`, {
            method: "POST",
            headers: { Authorization: `Bearer ${config.PAM_TOKEN}`, "Content-Type": "application/json", "X-PAM-Email": claudeLoginEmail() ?? config.PAM_EMAIL ?? "" },
            body: JSON.stringify({ tool, args: body, vectors, model: config.EMBEDDING_MODEL, embed_on_server: onServer })
        });
        const text = await res.text();
        if (res.status !== 428) return answer(res, text);
        const { embed } = JSON.parse(text) as { embed: string[] };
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

function answer(res: Response, text: string): { text: string; isError: boolean; notices: string[] } {
    if (res.status !== 200 && res.status !== 422) throw new Error(`PAM-server ${res.status}: ${text}`);
    let notices: string[] = [];
    try { notices = JSON.parse(res.headers.get("x-pam-notice") ?? "[]"); } catch {}
    return { text, isError: res.status === 422, notices: Array.isArray(notices) ? notices.map(String) : [] };
}
