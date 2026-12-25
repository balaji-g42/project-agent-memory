import EmbeddingProviderBase from "./providerBase.js";
import config from "../config.js";
import { idleModel, LOW_MEMORY_SESSION } from "./idleModel.js";
import { EMBED_MODEL, fetchReleaseModel } from "./modelFiles.js";

type FeatureExtractor = (
    texts: string[],
    options: { pooling: "mean"; normalize: boolean }
) => Promise<{ tolist(): number[][] }>;

const withExtractor = idleModel(async () => {
    const { pipeline, env } = await import("@huggingface/transformers");
    if (config.ONNX_MODEL_CACHE_DIR) {
        env.cacheDir = config.ONNX_MODEL_CACHE_DIR;
    }
    console.error(
        `Loading ONNX embedding model ${config.EMBEDDING_MODEL} (dtype=${config.ONNX_DTYPE}); first run downloads the model.`
    );
    if (config.EMBEDDING_MODEL === EMBED_MODEL.id && config.ONNX_DTYPE === "q8") await fetchReleaseModel();
    const extractor = await pipeline("feature-extraction", config.EMBEDDING_MODEL, {
        dtype: config.ONNX_DTYPE as "q8",
        session_options: LOW_MEMORY_SESSION
    });
    console.error(`ONNX embedding model ready: ${config.EMBEDDING_MODEL}`);
    return { model: extractor as unknown as FeatureExtractor, dispose: () => extractor.dispose() };
});

function truncateToConfiguredDim(vector: number[]): number[] {
    const target = config.VECTOR_DIM;
    if (vector.length === target) return vector;
    if (vector.length < target) {
        throw new Error(
            `VECTOR_DIM=${target} exceeds the ${vector.length} dimensions produced by ${config.EMBEDDING_MODEL}. ` +
            `Lower VECTOR_DIM or choose a larger model.`
        );
    }
    const sliced = vector.slice(0, target);
    const magnitude = Math.sqrt(sliced.reduce((sum, val) => sum + val * val, 0));
    return magnitude === 0 ? sliced : sliced.map(val => val / magnitude);
}

class OnnxProvider extends EmbeddingProviderBase {
    async embedTexts(texts: string[]): Promise<number[][]> {
        return withExtractor(async extractor => {
            const results: number[][] = [];

            for (const text of texts) {
                const output = await extractor([await this.preprocessText(text)], { pooling: "mean", normalize: true });
                results.push(truncateToConfiguredDim(output.tolist()[0]));
            }

            return results;
        });
    }

    providerName(): string {
        return "OnnxProvider";
    }
}

export default OnnxProvider;
