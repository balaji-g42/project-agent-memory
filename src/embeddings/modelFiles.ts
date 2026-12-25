import { createHash, randomUUID } from "crypto";
import { createWriteStream } from "fs";
import { mkdir, rename, rm, stat } from "fs/promises";
import { dirname, join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import config from "../config.js";

const RELEASES_URL = "https://github.com/balaji-g42/project-agent-memory/releases/download";

export interface ModelFile { path: string; asset: string; size: number; sha256: string }
export interface ReleaseModel { id: string; tag: string; files: ModelFile[] }

export const EMBED_MODEL: ReleaseModel = {
    id: "nomic-ai/nomic-embed-text-v1.5",
    tag: "model-nomic-embed-text-v1.5",
    files: [
        { path: "config.json", asset: "config.json", size: 2538, sha256: "9ab00bd92cee80a569f708140b7b6c1661a65891ff3765b1519e181ba2f2c92b" },
        { path: "tokenizer.json", asset: "tokenizer.json", size: 711396, sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66" },
        { path: "tokenizer_config.json", asset: "tokenizer_config.json", size: 1191, sha256: "d7e0000bcc80134debd2222220427e6bf5fa20a669f40a0d0d1409cc18e0a9bc" },
        { path: "onnx/model_quantized.onnx", asset: "model_quantized.onnx", size: 137296292, sha256: "b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27" }
    ]
};

export const RERANK_MODEL: ReleaseModel = {
    id: "cross-encoder/ettin-reranker-68m-v1",
    tag: "model-ettin-reranker-68m-v1",
    files: [
        { path: "config.json", asset: "config.json", size: 1946, sha256: "de2d1d2f63fea40e28850f4b678c8e026ef399a72fbba2b157b391378e48f81a" },
        { path: "tokenizer.json", asset: "tokenizer.json", size: 3583327, sha256: "28c5e078e4c52aa37cf0e6de1a212878f3dbd58dd1c70466298efe0b6b86db35" },
        { path: "tokenizer_config.json", asset: "tokenizer_config.json", size: 488, sha256: "2b85302525d8c528a9e1fbaea2733472bd00d4755eae881441c8c52b90e2d600" },
        { path: "2_Dense/model.safetensors", asset: "2_Dense-model.safetensors", size: 1048664, sha256: "ee9b8a9186fffb05cea0cd73e2ccfc8a4bf641c075d8f304e5c4e4f5fe0716d0" },
        { path: "3_LayerNorm/model.safetensors", asset: "3_LayerNorm-model.safetensors", size: 4248, sha256: "3906f4be69408f4f370c7bfdc2de6ef825d4d1f4da4f01221d831336c0e3a91a" },
        { path: "4_Dense/model.safetensors", asset: "4_Dense-model.safetensors", size: 2196, sha256: "1a391820f020c8fc3efb1da894e1719cfdfb8a6c73d214f34f5b1802bac8b9dd" },
        { path: "onnx/model_quint8_avx2.onnx", asset: "onnx-model_quint8_avx2.onnx", size: 69276379, sha256: "32972293b8c229a906129aee4feb08fee3df993f9e5ed247179c94bcbbaae06a" }
    ]
};

async function isComplete(target: string, file: ModelFile): Promise<boolean> {
    return stat(target).then(s => s.size === file.size, () => false);
}

async function download(url: string, target: string, file: ModelFile): Promise<void> {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`Model download failed: ${file.asset}: HTTP ${res.status}`);
    await mkdir(dirname(target), { recursive: true });
    const part = `${target}.${randomUUID()}.part`;
    try {
        const hash = createHash("sha256");
        await pipeline(
            Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
            async function* (chunks: AsyncIterable<Buffer>) {
                for await (const chunk of chunks) {
                    hash.update(chunk);
                    yield chunk;
                }
            },
            createWriteStream(part)
        );
        if (hash.digest("hex") !== file.sha256) throw new Error(`Model download failed: ${file.asset}: SHA-256 does not match`);
        await rename(part, target).catch(async err => {
            if (!(await isComplete(target, file))) throw err;
        });
    } finally {
        await rm(part, { force: true });
    }
}

export async function fetchReleaseModel(model = EMBED_MODEL, cacheDir = config.ONNX_MODEL_CACHE_DIR): Promise<void> {
    for (const file of model.files) {
        const target = join(cacheDir, model.id, file.path);
        if (!(await isComplete(target, file))) await download(`${RELEASES_URL}/${model.tag}/${file.asset}`, target, file);
    }
}

export async function hasReleaseModel(model: ReleaseModel, cacheDir = config.ONNX_MODEL_CACHE_DIR): Promise<boolean> {
    return (await Promise.all(model.files.map(file => isComplete(join(cacheDir, model.id, file.path), file)))).every(Boolean);
}
