// Type definitions for the project-agent-memory project

export interface Config {
    PORT: number;
    VECTOR_DIM: number;
    DISTANCE_METRIC: string;
    EMBEDDING_PROVIDER: string;
    EMBEDDING_MODEL: string;
    SUMMARIZER_PROVIDER: string;
    SUMMARIZER_MODEL: string;
    GEMINI_API_KEY: string;
    OPENROUTER_API_KEY: string;
    OLLAMA_API_URL: string;
    OLLAMA_API_KEY: string;
    ONNX_MODEL_CACHE_DIR: string;
    ONNX_DTYPE: string;
    OPENAI_BASE_URL: string;
    OPENAI_API_KEY: string;
    POOL_SIZE: number;
    PREST_URL: string | null;
    PREST_JWT_KEY: string | null;
    PREST_REGISTER_ADMIN: string;
    PREST_APP_USER: string;
    PAM_SERVER_URL: string | null;
    PAM_TOKEN: string | null;
    PAM_EMAIL: string | null;
    EMBED_ON: "local" | "server";
    RERANK: "on" | "off";
    PAM_ADMIN_USER: string;
    PREST_DATABASE: string;
    CACHE_TTL_SECONDS: number;
    EMBEDDING_CACHE_SIZE: number;
    QUERY_CACHE_SIZE: number;
    AUTO_CREATE_COLLECTIONS: boolean;
}

export interface CacheItem<T> {
    value: T;
    expiry: number;
}

type FilterClause = { key: string; match?: { value?: any; any?: any[]; text?: string }; range?: { gte?: string; lte?: string } };

export type VectorFilter = { must?: FilterClause[]; must_not?: FilterClause[] } | null | undefined;

export interface VectorPoint {
    id: string | number;
    vector: number[];
    payload?: Record<string, any> | null;
}

export interface VectorClient {
    getCollections(): Promise<{ collections: Array<{ name: string }> }>;
    getCollection(name: string): Promise<any>;
    countByType(collection: string): Promise<Record<string, number>>;
    createCollection(name: string, options: { vectors: { size: number; distance: string } }): Promise<any>;
    deleteCollection(name: string): Promise<any>;
    upsert(
        name: string,
        options: { wait?: boolean; points: VectorPoint[]; update_mode?: "upsert" | "insert_only" | "update_only"; update_filter?: VectorFilter }
    ): Promise<any>;
    retrieve(
        name: string,
        options: { ids: Array<string | number>; with_payload?: boolean; with_vector?: boolean }
    ): Promise<Array<{ id: string | number; payload?: Record<string, any>; vector?: number[] }>>;
    query(
        name: string,
        options: { query: number[]; limit?: number; filter?: VectorFilter; with_payload?: boolean; with_vector?: boolean }
    ): Promise<{ points: Array<{ id: string | number; score: number; payload?: Record<string, any> }> }>;
    searchText(
        name: string,
        options: { text: string; query: number[]; limit?: number; filter?: VectorFilter }
    ): Promise<{ points: Array<{ id: string | number; score: number; payload?: Record<string, any> }> }>;
    scroll(
        name: string,
        options: { filter?: VectorFilter; limit?: number; offset?: string | number; with_payload?: boolean; with_vector?: boolean }
    ): Promise<{ points: Array<{ id: string | number; payload?: Record<string, any> }>; next_page_offset?: string | number | null }>;
    delete(name: string, options: { wait?: boolean; points: Array<string | number> }): Promise<any>;
}

export interface SearchResult {
    id: string | number;
    score: number;
    payload?: Record<string, any>;
}

export interface MemoryEntry {
    id: string;
    type: string;
    content: string;
    timestamp: string;
    project: string;
    topLevelId?: string;
}

export type MemoryType = 
    | "productContext" 
    | "activeContext" 
    | "systemPatterns" 
    | "decisionLog" 
    | "progress" 
    | "contextHistory"
    | "customData"
    | "knowledgeLink";

export interface BatchLogEntry {
    memoryType: MemoryType;
    content: string;
    topLevelId?: string;
}

export interface BatchQuery {
    queryText: string;
    memoryType?: string;
    topK?: number;
}

export interface BatchContextUpdate {
    contextType: "productContext" | "activeContext";
    patchContent: Record<string, any>;
}

export interface SyncSource {
    name: string;
    type: string;
    config?: Record<string, any>;
}

export interface ConversationMetadata {
    conversationId?: string;
    participants?: string[];
    source?: string;
}

export interface WorkspaceInfo {
    files?: string[];
    directories?: string[];
}

export type ProgressStatus = "pending" | "in_progress" | "completed" | "blocked";
export type Priority = "low" | "medium" | "high" | "critical";
export type LinkDirection = "incoming" | "outgoing" | "both";

export interface RetryConfig {
    maxRetries: number;
    baseDelay: number;
    maxDelay: number;
    backoffFactor: number;
}

export type ErrorCategory = 
    | "AUTHENTICATION_ERROR" 
    | "QUOTA_ERROR" 
    | "NETWORK_ERROR" 
    | "RATE_LIMIT" 
    | "UNKNOWN_ERROR";
