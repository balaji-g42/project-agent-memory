import EmbeddingProviderBase from "./providerBase.js";
import config from "../config.js";
import OpenAI from "openai";

class OpenRouterProvider extends EmbeddingProviderBase {
    private client: OpenAI;
    private model: string;

    constructor() {
        super();
        this.model = config.EMBEDDING_MODEL || "qwen/qwen3-embedding-8b";

        if (!config.OPENROUTER_API_KEY) {
            throw new Error("OPENROUTER_API_KEY is required for OpenRouter provider");
        }

        this.client = new OpenAI({
            baseURL: "https://openrouter.ai/api/v1",
            apiKey: config.OPENROUTER_API_KEY,
            defaultHeaders: {
                "HTTP-Referer": "https://github.com/balaji-g42/project-agent-memory",
                "X-Title": "Project-Agent-Memory",
            },
        });
    }

    async embedTexts(texts: string[]): Promise<number[][]> {
        const embeddings: number[][] = [];

        for (const text of texts) {
            embeddings.push(await this.callOpenRouterEmbedding(await this.preprocessText(text)));
        }

        return embeddings;
    }

    private async callOpenRouterEmbedding(text: string): Promise<number[]> {
        const response = await this.client.embeddings.create({
            model: this.model,
            input: text,
            encoding_format: "float"
        });

        if (response.data && response.data[0] && response.data[0].embedding) {
            return response.data[0].embedding;
        } else {
            throw new Error("Invalid response format from OpenRouter API");
        }
    }

    providerName(): string {
        return "OpenRouter";
    }
}

export default OpenRouterProvider;
