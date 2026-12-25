import { AsyncLocalStorage } from "node:async_hooks";
import type EmbeddingProviderBase from "./embeddings/providerBase.js";

export type RerankJob = { query: string; docs: Record<string, string> };
export type RerankScores = Record<string, number>;

export type VectorRequest = {
    vectors: Map<string, number[]>;
    missing: Set<string>;
    dry: boolean;
    fallback: EmbeddingProviderBase | null;
    rerank: boolean;
    scores: Map<string, RerankScores>;
    unscored: RerankJob[];
};

export const vectorRequest = new AsyncLocalStorage<VectorRequest>();

export function pending(): boolean {
    const req = vectorRequest.getStore();
    return Boolean(req && (req.dry || req.missing.size > 0));
}
