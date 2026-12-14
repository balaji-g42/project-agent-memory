// Constants for the memory MCP server

// Chunking configuration for embedding providers
export const MAX_CHUNK_SIZE = 1500; // Characters per chunk (well under 2048 token limit)
export const CHUNK_OVERLAP = 200; // Characters of overlap between chunks
export const MAX_CHUNKS_PER_TEXT = 10; // Maximum number of chunks to generate

// Fallback configuration
export const MAX_TEXT_LENGTH_FOR_EMBEDDING = 3000; // Characters before chunking; keeps dense text under a 4096-token embedding context
export const MAX_ENTRY_LENGTH = 50000;
export const tuning = { autoLinkScore: 0.82, autoLinkCount: 3, duplicateScore: 0.95, maxHiveProjects: 5, hiveDefaultLimit: 3, hiveMaxLimit: 10, defaultHeat: 5 };
export type Tuning = typeof tuning;
export const TUNING_RANGE: Record<keyof Tuning, { min: number; max: number; whole: boolean }> = {
    autoLinkScore: { min: 0.5, max: 0.99, whole: false },
    autoLinkCount: { min: 0, max: 10, whole: true },
    duplicateScore: { min: 0.8, max: 1, whole: false },
    maxHiveProjects: { min: 1, max: 20, whole: true },
    hiveDefaultLimit: { min: 1, max: 50, whole: true },
    hiveMaxLimit: { min: 1, max: 50, whole: true },
    defaultHeat: { min: 1, max: 10, whole: true }
};
export const LINK_RELATIONS = ["fixes", "replaces", "implements", "explains", "related"] as const;
export const MAX_SUMMARY_LENGTH = 1000; // Target summary length
