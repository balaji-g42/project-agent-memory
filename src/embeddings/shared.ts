import EmbeddingProviderBase from "./providerBase.js";
import { embedOnModelServer } from "../modelClient.js";

class SharedOnnxProvider extends EmbeddingProviderBase {
    constructor(private readonly local: () => EmbeddingProviderBase) {
        super();
    }

    async embedTexts(texts: string[]): Promise<number[][]> {
        try {
            return await embedOnModelServer(texts);
        } catch (error) {
            console.error(`Loading the embedding model in this process: ${(error as Error).message}`);
            return this.local().embedTexts(texts);
        }
    }

    providerName(): string {
        return "SharedOnnxProvider";
    }
}

export default SharedOnnxProvider;
