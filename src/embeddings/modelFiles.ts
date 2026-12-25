import { createHash, randomUUID } from "crypto";
import { createWriteStream } from "fs";
import { mkdir, rename, rm, stat } from "fs/promises";
import { dirname, join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import config from "../config.js";

export const RELEASE_MODEL = "nomic-ai/nomic-embed-text-v1.5";
const RELEASE_URL = "https://github.com/balaji-g42/project-agent-memory/releases/download/model-nomic-embed-text-v1.5";

export interface ModelFile { path: string; size: number; sha256: string }

const FILES: ModelFile[] = [
    { path: "config.json", size: 2538, sha256: "9ab00bd92cee80a569f708140b7b6c1661a65891ff3765b1519e181ba2f2c92b" },
    { path: "tokenizer.json", size: 711396, sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66" },
    { path: "tokenizer_config.json", size: 1191, sha256: "d7e0000bcc80134debd2222220427e6bf5fa20a669f40a0d0d1409cc18e0a9bc" },
    { path: "onnx/model_quantized.onnx", size: 137296292, sha256: "b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27" }
];

async function isComplete(target: string, file: ModelFile): Promise<boolean> {
    return stat(target).then(s => s.size === file.size, () => false);
}

async function download(target: string, file: ModelFile): Promise<void> {
    const name = file.path.split("/").pop()!;
    const res = await fetch(`${RELEASE_URL}/${name}`);
    if (!res.ok || !res.body) throw new Error(`Embedding model download failed: ${name}: HTTP ${res.status}`);
    await mkdir(dirname(target), { recursive: true });
    // Written beside the target and renamed, so another process never loads a half-downloaded model.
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
        if (hash.digest("hex") !== file.sha256) throw new Error(`Embedding model download failed: ${name}: SHA-256 does not match`);
        await rename(part, target).catch(async err => {
            // Windows refuses to replace a file another process has open; that process already has the full file.
            if (!(await isComplete(target, file))) throw err;
        });
    } finally {
        await rm(part, { force: true });
    }
}

/** Puts the default model's files into the cache from this project's GitHub release; other models still come from Hugging Face. */
export async function fetchReleaseModel(cacheDir = config.ONNX_MODEL_CACHE_DIR, files = FILES): Promise<void> {
    for (const file of files) {
        const target = join(cacheDir, RELEASE_MODEL, file.path);
        if (!(await isComplete(target, file))) await download(target, file);
    }
}
