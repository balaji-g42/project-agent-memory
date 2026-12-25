import config from "./config.js";
import OnnxProvider from "./embeddings/onnx.js";
import SharedOnnxProvider from "./embeddings/shared.js";
import OpenAICompatibleProvider from "./embeddings/openaiCompatible.js";
import GeminiVertexProvider from "./embeddings/geminiVertex.js";
import OpenRouterProvider from "./embeddings/openrouter.js";
import ClientVectorProvider from "./embeddings/clientVectors.js";
import type EmbeddingProviderBase from "./embeddings/providerBase.js";

const SUPPORTED_PROVIDERS = ["onnx", "openai", "gemini", "openrouter"] as const;

let embeddingProvider: EmbeddingProviderBase | undefined;
let clientVectors: ClientVectorProvider | undefined;
const sharedOnnx = new SharedOnnxProvider(localEmbeddingProvider);

function useClientVectors(): void {
    clientVectors = new ClientVectorProvider();
}

function localEmbeddingProvider(): EmbeddingProviderBase {
    if (!embeddingProvider) {
        const provider = config.EMBEDDING_PROVIDER.toLowerCase();

        switch (provider) {
            case "onnx":
                embeddingProvider = new OnnxProvider();
                break;
            case "openai":
                embeddingProvider = new OpenAICompatibleProvider();
                break;
            case "gemini":
                embeddingProvider = new GeminiVertexProvider();
                break;
            case "openrouter":
                embeddingProvider = new OpenRouterProvider();
                break;
            default:
                throw new Error(
                    `Unknown EMBEDDING_PROVIDER=${JSON.stringify(config.EMBEDDING_PROVIDER)}. ` +
                    `Supported: ${SUPPORTED_PROVIDERS.join(", ")}. ` +
                    `To use Ollama, set EMBEDDING_PROVIDER=openai and OPENAI_BASE_URL=http://localhost:11434/v1`
                );
        }

        console.error(
            `Embedding provider: ${provider} (model=${config.EMBEDDING_MODEL}, dim=${config.VECTOR_DIM})`
        );
    }
    return embeddingProvider;
}

function getEmbeddingProvider(): EmbeddingProviderBase {
    if (clientVectors) return clientVectors;
    return config.EMBEDDING_PROVIDER.toLowerCase() === "onnx" ? sharedOnnx : localEmbeddingProvider();
}

type EmbedKind = "query" | "document";

function withTask(texts: string[], kind: EmbedKind): string[] {
    if (!/nomic-embed-text/i.test(config.EMBEDDING_MODEL)) return texts;
    const prefix = kind === "query" ? "search_query: " : "search_document: ";
    return texts.map(text => prefix + text);
}

async function embedTexts(texts: string[], kind: EmbedKind): Promise<number[][]> {
    return getEmbeddingProvider().embedTexts(withTask(texts, kind));
}

async function embedText(text: string, kind: EmbedKind): Promise<number[]> {
    const vectors = await embedTexts([text], kind);
    return vectors[0];
}

export { embedText, embedTexts, withTask, getEmbeddingProvider, localEmbeddingProvider, useClientVectors, SUPPORTED_PROVIDERS };
export type { EmbedKind };
