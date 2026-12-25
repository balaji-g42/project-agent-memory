import { readFile } from "fs/promises";
import { join } from "path";
import config from "./config.js";
import { idleModel, LOW_MEMORY_SESSION } from "./embeddings/idleModel.js";
import { hasReleaseModel, RERANK_MODEL } from "./embeddings/modelFiles.js";
import type { RerankJob, RerankScores } from "./vectorRequest.js";

const BATCH = 6;
const BUDGET_MS = 2500;
const MAX_TOKENS = 192;
const THREADS = 4;

type Scorer = (query: string, docs: string[]) => Promise<number[]>;

export async function rerankReady(): Promise<boolean> {
    return config.RERANK === "on" && await hasReleaseModel(RERANK_MODEL);
}

function erf(x: number): number {
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return x < 0 ? -y : y;
}

async function tensors(module: string): Promise<{ weight: Float32Array; bias?: Float32Array }> {
    const file = await readFile(join(config.ONNX_MODEL_CACHE_DIR, RERANK_MODEL.id, module, "model.safetensors"));
    const start = 8 + Number(file.readBigUInt64LE(0));
    const header = JSON.parse(file.subarray(8, start).toString()) as Record<string, { data_offsets?: [number, number] }>;
    const read = (suffix: string) => {
        const range = Object.entries(header).find(([name]) => name.endsWith(suffix))?.[1].data_offsets;
        return range && new Float32Array(new Uint8Array(file.subarray(start + range[0], start + range[1])).buffer);
    };
    return { weight: read("weight")!, bias: read("bias") };
}

async function scoringHead(): Promise<(cls: Float32Array) => number> {
    const [dense, norm, out] = await Promise.all(["2_Dense", "3_LayerNorm", "4_Dense"].map(tensors));
    return cls => {
        const size = cls.length;
        const hidden = Array.from({ length: size }, (_, row) => {
            let sum = dense.bias?.[row] ?? 0;
            for (let i = 0; i < size; i++) sum += dense.weight[row * size + i] * cls[i];
            return sum * 0.5 * (1 + erf(sum / Math.SQRT2));
        });
        const mean = hidden.reduce((a, b) => a + b, 0) / size;
        const deviation = Math.sqrt(hidden.reduce((a, b) => a + (b - mean) ** 2, 0) / size + 1e-5);
        return hidden.reduce(
            (sum, x, i) => sum + ((x - mean) / deviation * norm.weight[i] + (norm.bias?.[i] ?? 0)) * out.weight[i],
            out.bias?.[0] ?? 0
        );
    };
}

const withScorer = idleModel(async () => {
    const { AutoModel, AutoTokenizer, env } = await import("@huggingface/transformers");
    env.cacheDir = config.ONNX_MODEL_CACHE_DIR;
    const [tokenizer, model, head] = await Promise.all([
        AutoTokenizer.from_pretrained(RERANK_MODEL.id),
        AutoModel.from_pretrained(RERANK_MODEL.id, { dtype: "fp32", model_file_name: "model_quint8_avx2", session_options: { intraOpNumThreads: THREADS, ...LOW_MEMORY_SESSION } }),
        scoringHead()
    ]);
    const score: Scorer = async (query, docs) => {
        const inputs = tokenizer(new Array(docs.length).fill(query), { text_pair: docs, padding: true, truncation: true, max_length: MAX_TOKENS });
        const { data, dims } = (await model(inputs)).last_hidden_state as { data: Float32Array; dims: number[] };
        const [, length, size] = dims;
        return docs.map((_, row) => head(data.subarray(row * length * size, row * length * size + size)));
    };
    return { model: score, dispose: () => model.dispose() };
});

export async function scoreJob(job: RerankJob, budgetMs = BUDGET_MS): Promise<RerankScores> {
    const started = Date.now();
    return withScorer(async score => {
        const docs = Object.entries(job.docs).sort((a, b) => a[1].length - b[1].length);
        const scores: RerankScores = {};
        for (let i = 0; i < docs.length; i += BATCH) {
            if (Date.now() - started > budgetMs) throw new Error(`reranking took over ${budgetMs} ms`);
            const batch = docs.slice(i, i + BATCH);
            (await score(job.query, batch.map(([, text]) => text))).forEach((value, row) => { scores[batch[row][0]] = value; });
        }
        return scores;
    });
}
