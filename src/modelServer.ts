import "dotenv/config";
import { rmSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import config from "./config.js";
import { localEmbeddingProvider } from "./embeddings.js";
import { fetchReleaseModel, RERANK_MODEL } from "./embeddings/modelFiles.js";
import { MODEL_SOCKET, type RerankState } from "./modelClient.js";
import { scoreJob } from "./rerankModel.js";

const LINGER_MS = 60_000;
const DOWNLOAD_ATTEMPTS = 3;

let rerank: RerankState = config.RERANK === "on" ? "downloading" : "off";
let connections = 0;
let linger: NodeJS.Timeout | undefined;

function stopWhenUnused(): void {
    clearTimeout(linger);
    if (connections === 0) linger = setTimeout(() => process.exit(0), LINGER_MS);
}

async function fetchReranker(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
        try {
            await fetchReleaseModel(RERANK_MODEL);
            rerank = "ready";
            return;
        } catch (error) {
            console.error(`Reranker download failed: ${(error as Error).message}`);
            if (attempt === DOWNLOAD_ATTEMPTS) {
                rerank = `failed: ${(error as Error).message}`;
                return;
            }
            await new Promise(resolve => setTimeout(resolve, attempt * 5000));
        }
    }
}

async function readJson(req: IncomingMessage): Promise<any> {
    req.setEncoding("utf8");
    let text = "";
    for await (const chunk of req) text += chunk;
    return JSON.parse(text);
}

async function answer(req: IncomingMessage): Promise<unknown> {
    if (req.url === "/health") return { pid: process.pid, rerank };
    if (req.url === "/embed") return localEmbeddingProvider().embedTexts((await readJson(req)).texts);
    if (req.url === "/score") {
        const { job, budgetMs } = await readJson(req);
        return scoreJob(job, budgetMs);
    }
    throw new Error(`Unknown path: ${req.url}`);
}

const server = createServer((req, res) => {
    if (req.url === "/hold") {
        res.writeHead(200).flushHeaders();
        return;
    }
    answer(req).then(
        result => res.writeHead(200).end(JSON.stringify(result)),
        error => {
            console.error(`${req.url}: ${(error as Error).message}`);
            res.writeHead(500).end((error as Error).message);
        }
    );
});

server.on("connection", socket => {
    connections++;
    stopWhenUnused();
    socket.on("close", () => {
        connections--;
        stopWhenUnused();
    });
});

let reclaimed = false;
server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") {
        console.error(error.message);
        process.exit(1);
    }
    const probe = request({ socketPath: MODEL_SOCKET, path: "/health", agent: false }, () => process.exit(0));
    probe.on("error", () => {
        if (reclaimed || process.platform === "win32") {
            console.error(`${MODEL_SOCKET} is taken but does not answer`);
            process.exit(1);
        }
        reclaimed = true;
        rmSync(MODEL_SOCKET, { force: true });
        server.listen(MODEL_SOCKET);
    });
    probe.end();
});

server.listen(MODEL_SOCKET, () => {
    stopWhenUnused();
    if (rerank === "downloading") fetchReranker();
});
