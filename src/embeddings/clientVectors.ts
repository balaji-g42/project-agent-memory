import config from "../config.js";
import { cacheKeys, cacheUtils, embeddingCache } from "../cache.js";
import { vectorRequest } from "../vectorRequest.js";
import EmbeddingProviderBase from "./providerBase.js";

function placeholder(): number[] {
    const v = new Array(config.VECTOR_DIM).fill(0);
    v[0] = 1;
    return v;
}

class ClientVectorProvider extends EmbeddingProviderBase {
    providerName(): string {
        return "client";
    }

    async embedTexts(texts: string[]): Promise<number[][]> {
        const req = vectorRequest.getStore();
        if (!req) throw new Error("PAM-server runs no embedding model; vectors come from the client call");
        const lookup = (text: string) => req.vectors.get(text) ?? cacheUtils.getCached(embeddingCache, cacheKeys.embedding(text));
        const unknown = [...new Set(texts.filter(text => !lookup(text)))];
        if (unknown.length && req.fallback && !req.dry) {
            const made = await req.fallback.embedTexts(unknown);
            unknown.forEach((text, i) => {
                req.vectors.set(text, made[i]);
                cacheUtils.setCached(embeddingCache, cacheKeys.embedding(text), made[i]);
            });
        }
        return texts.map(text => {
            const known = lookup(text);
            if (known) return known;
            req.missing.add(text);
            return placeholder();
        });
    }
}

export default ClientVectorProvider;
