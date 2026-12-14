import {
    MAX_TEXT_LENGTH_FOR_EMBEDDING,
    MAX_CHUNK_SIZE,
    CHUNK_OVERLAP,
    MAX_CHUNKS_PER_TEXT
} from "../constants.js";

abstract class EmbeddingProviderBase {
    abstract embedTexts(texts: string[]): Promise<number[][]>;
    abstract providerName(): string;

    async preprocessText(text: string): Promise<string> {
        return text.length > MAX_TEXT_LENGTH_FOR_EMBEDDING ? this.chunkText(text, 1)[0] : text;
    }

    // Intelligent text chunking with sentence boundary detection
    chunkText(text: string, maxChunks: number = MAX_CHUNKS_PER_TEXT): string[] {
        const chunks: string[] = [];
        let start = 0;

        while (start < text.length && chunks.length < maxChunks) {
            let end = start + MAX_CHUNK_SIZE;

            // If we're not at the end, try to find a good breaking point
            if (end < text.length) {
                // Look for sentence endings within the last 200 characters
                const searchStart = Math.max(start, end - 200);
                let breakPoint = end;

                // Look for period, exclamation, or question mark followed by space or newline
                for (let i = end - 1; i >= searchStart; i--) {
                    if ((text[i] === '.' || text[i] === '!' || text[i] === '?') &&
                        (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
                        breakPoint = i + 1;
                        break;
                    }
                }

                // If no sentence ending found, look for other good break points
                if (breakPoint === end) {
                    // Look for spaces, newlines, or other natural breaks
                    for (let i = end - 1; i >= searchStart; i--) {
                        if (/\s/.test(text[i])) {
                            breakPoint = i;
                            break;
                        }
                    }
                }

                end = breakPoint;
            }

            const chunk = text.slice(start, end).trim();
            if (chunk.length > 0) {
                chunks.push(chunk);
            }

            // Move start position with overlap
            start = Math.max(start + 1, end - CHUNK_OVERLAP);
        }

        return chunks;
    }
}

export default EmbeddingProviderBase;
