import EmbeddingProviderBase from "./providerBase.js";
import config from "../config.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import type { GenerativeModel } from "@google/generative-ai";

class GeminiVertexProvider extends EmbeddingProviderBase {
    private genAI: GoogleGenerativeAI;
    private embeddingModel: GenerativeModel;

    constructor() {
        super();
        if (!config.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not set in .env");
        this.genAI = new GoogleGenerativeAI(config.GEMINI_API_KEY);
        const modelName = config.EMBEDDING_MODEL || "models/gemini-embedding-001";
        this.embeddingModel = this.genAI.getGenerativeModel({ model: modelName });
    }

    async embedTexts(texts: string[]): Promise<number[][]> {
        const results: number[][] = [];

        for (const txt of texts) {
            const result = await this.embeddingModel.embedContent(await this.preprocessText(txt));
            results.push(result.embedding.values);
        }
        return results;
    }

    providerName(): string {
        return "GeminiVertexProvider";
    }
}

export default GeminiVertexProvider;
