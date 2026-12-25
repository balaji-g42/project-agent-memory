import axios from "axios";
import config from "../config.js";
import type { VectorClient } from "../types.js";
import { pending } from "../vectorRequest.js";
import {
    toVectorHeaderValue,
    parseVector,
    distance,
    signPrestAdminJwt,
    registerPrestQuery,
    type Point,
    type Filter
} from "./postgres.js";

function baseUrl(): string {
    if (!config.PREST_URL) throw new Error("PREST_URL is not configured");
    return config.PREST_URL;
}

function authHeader(location: string): Record<string, string> {
    if (!config.PREST_JWT_KEY) throw new Error("PREST_JWT_KEY is not configured");
    const user = location === "memory" ? config.PREST_APP_USER : config.PREST_REGISTER_ADMIN;
    const token = signPrestAdminJwt(config.PREST_JWT_KEY, user);
    return { Authorization: `Bearer ${token}` };
}

const MAX_PARAM_CHARS = 6000;
const UPSERT_CONCURRENCY = 8;
const MAX_SEARCH_WORDS = 30;
const CHUNK_SQL = `substr({{sqlVal "chunk"}}::text, 2, length({{sqlVal "chunk"}}::text) - 2)`;

function encodedLength(text: string): number {
    return new URLSearchParams({ v: text }).toString().length - 2;
}

function splitForUrl(text: string, max: number): string[] {
    const chunks: string[] = [];
    let chunk = "";
    let size = 0;
    for (const ch of text) {
        const n = encodedLength(ch);
        if (size + n > max && chunk) {
            chunks.push(chunk);
            chunk = "";
            size = 0;
        }
        chunk += ch;
        size += n;
    }
    if (chunk) chunks.push(chunk);
    return chunks;
}

function buildParams(params: Record<string, string | number | string[] | undefined>): URLSearchParams {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const v of value) qs.append(key, v);
        } else {
            qs.append(key, String(value));
        }
    }
    return qs;
}

async function execRead(
    location: string,
    name: string,
    params: Record<string, string | number | string[] | undefined>,
    extraHeaders?: Record<string, string>
): Promise<any[]> {
    const qs = buildParams(params);
    const { data } = await axios.get(
        `${baseUrl()}/_QUERIES/${config.PREST_DATABASE}/${location}/${name}?${qs.toString()}`,
        { headers: { ...authHeader(location), ...extraHeaders } }
    );
    return data as any[];
}

async function execWrite(
    location: string,
    name: string,
    params: Record<string, string | number | string[] | undefined>,
    extraHeaders?: Record<string, string>
): Promise<any> {
    if (pending()) return null;
    const qs = buildParams(params);
    const { data } = await axios.post(
        `${baseUrl()}/_QUERIES/${config.PREST_DATABASE}/${location}/${name}?${qs.toString()}`,
        {},
        { headers: { ...authHeader(location), ...extraHeaders } }
    );
    return data;
}

class PrestVectorClient implements VectorClient {
    async migrate(): Promise<void> {
        const dim = config.VECTOR_DIM;

        await registerPrestQuery("memory", "setup_extension", "SELECT 1", "CREATE EXTENSION IF NOT EXISTS vector");
        await registerPrestQuery(
            "memory",
            "setup_collections_table",
            "SELECT 1",
            `CREATE TABLE IF NOT EXISTS memory_collections (
                name TEXT PRIMARY KEY,
                vector_size INTEGER NOT NULL,
                distance TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )`
        );
        await registerPrestQuery(
            "memory",
            "setup_points_table",
            "SELECT 1",
            `CREATE TABLE IF NOT EXISTS memory_points (
                collection TEXT NOT NULL,
                id TEXT NOT NULL,
                payload JSONB NOT NULL DEFAULT '{}'::jsonb,
                embedding vector(${dim}) NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (collection, id)
            )`
        );
        await registerPrestQuery(
            "memory",
            "setup_payload_idx",
            "SELECT 1",
            "CREATE INDEX IF NOT EXISTS memory_points_payload_idx ON memory_points USING gin (payload)"
        );
        await registerPrestQuery(
            "memory",
            "setup_embedding_idx",
            "SELECT 1",
            "CREATE INDEX IF NOT EXISTS memory_points_embedding_idx ON memory_points USING hnsw (embedding vector_cosine_ops)"
        );
        await registerPrestQuery(
            "memory",
            "setup_updated_idx",
            "SELECT 1",
            "CREATE INDEX IF NOT EXISTS memory_points_updated_idx ON memory_points (collection, updated_at DESC)"
        );
        await registerPrestQuery(
            "memory",
            "setup_timestamp_idx",
            "SELECT 1",
            `CREATE INDEX IF NOT EXISTS memory_points_timestamp_idx ON memory_points (collection, (payload->>'timestamp') COLLATE "C" DESC NULLS LAST, id)`
        );
        await registerPrestQuery(
            "memory",
            "setup_content_idx",
            "SELECT 1",
            "CREATE INDEX IF NOT EXISTS memory_points_content_idx ON memory_points USING gin (to_tsvector('english', payload->>'content'))"
        );
        await registerPrestQuery(
            "memory",
            "setup_filter_match_fn",
            "SELECT 1",
            `CREATE OR REPLACE FUNCTION memory_filter_match(p_payload jsonb, p_filter jsonb) RETURNS boolean AS $fn$
            DECLARE
                clause jsonb;
                path_arr text[];
                values_arr jsonb;
                val jsonb;
                matched boolean;
            BEGIN
                IF p_filter IS NULL THEN
                    RETURN true;
                END IF;
                FOR clause IN SELECT * FROM jsonb_array_elements(COALESCE(p_filter->'must', '[]'::jsonb)) LOOP
                    path_arr := string_to_array(clause->>'key', '.');
                    IF clause->'match' ? 'text' THEN
                        IF strpos(regexp_replace(lower(COALESCE(p_payload #>> path_arr, '')), '[^[:alnum:]]', '', 'g'),
                                  regexp_replace(lower(clause->'match'->>'text'), '[^[:alnum:]]', '', 'g')) = 0 THEN
                            RETURN false;
                        END IF;
                        CONTINUE;
                    END IF;
                    IF clause ? 'range' THEN
                        IF p_payload #>> path_arr IS NULL
                           OR (clause->'range' ? 'gte' AND (p_payload #>> path_arr) COLLATE "C" < (clause->'range'->>'gte') COLLATE "C")
                           OR (clause->'range' ? 'lte' AND (p_payload #>> path_arr) COLLATE "C" > (clause->'range'->>'lte') COLLATE "C") THEN
                            RETURN false;
                        END IF;
                        CONTINUE;
                    END IF;
                    values_arr := COALESCE(clause->'match'->'any', jsonb_build_array(clause->'match'->'value'));
                    matched := false;
                    FOR val IN SELECT * FROM jsonb_array_elements(values_arr) LOOP
                        IF (p_payload #> path_arr) @> val THEN
                            matched := true;
                            EXIT;
                        END IF;
                    END LOOP;
                    IF NOT matched THEN
                        RETURN false;
                    END IF;
                END LOOP;
                FOR clause IN SELECT * FROM jsonb_array_elements(COALESCE(p_filter->'must_not', '[]'::jsonb)) LOOP
                    path_arr := string_to_array(clause->>'key', '.');
                    IF clause ? 'range' THEN
                        IF p_payload #>> path_arr IS NOT NULL
                           AND NOT (clause->'range' ? 'gte' AND (p_payload #>> path_arr) COLLATE "C" < (clause->'range'->>'gte') COLLATE "C")
                           AND NOT (clause->'range' ? 'lte' AND (p_payload #>> path_arr) COLLATE "C" > (clause->'range'->>'lte') COLLATE "C") THEN
                            RETURN false;
                        END IF;
                        CONTINUE;
                    END IF;
                    values_arr := COALESCE(clause->'match'->'any', jsonb_build_array(clause->'match'->'value'));
                    FOR val IN SELECT * FROM jsonb_array_elements(values_arr) LOOP
                        IF (p_payload #> path_arr) @> val THEN
                            RETURN false;
                        END IF;
                    END LOOP;
                END LOOP;
                RETURN true;
            END;
            $fn$ LANGUAGE plpgsql`
        );
        await registerPrestQuery(
            "memory",
            "setup_bank_history_fn",
            "SELECT 1",
            `CREATE OR REPLACE FUNCTION pam_bank_history() RETURNS trigger AS $fn$
            DECLARE
                prev jsonb;
                archive text;
            BEGIN
                IF OLD.collection NOT LIKE 'memory\\_bank\\_%' OR OLD.payload->>'type' = 'projectSettings' THEN
                    RETURN NEW;
                END IF;
                IF NEW.payload = OLD.payload THEN
                    RETURN NEW;
                END IF;
                IF OLD.payload ? '_chunked' THEN
                    prev := OLD.payload->'_prev';
                ELSE
                    prev := jsonb_build_object('hash', OLD.payload->'hash', 'version', OLD.payload->'version');
                    archive := 'memory_archive_' || substr(OLD.collection, 13);
                    INSERT INTO memory_collections (name, vector_size, distance)
                    VALUES (archive, vector_dims(OLD.embedding), 'Cosine') ON CONFLICT (name) DO NOTHING;
                    INSERT INTO memory_points (collection, id, payload, embedding)
                    VALUES (
                        archive,
                        OLD.id || ':' || md5(OLD.payload::text),
                        (OLD.payload - 'previous') || jsonb_build_object(
                            'kind', 'superseded',
                            'of', OLD.id,
                            'archived_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
                        OLD.embedding)
                    ON CONFLICT (collection, id) DO NOTHING;
                END IF;
                IF NEW.payload ? '_chunked' THEN
                    NEW.payload := NEW.payload || jsonb_build_object('_prev', prev);
                    RETURN NEW;
                END IF;
                IF NEW.payload ? 'hash' AND prev->>'hash' IS NOT NULL AND (
                    NEW.payload->>'prev_hash' IS DISTINCT FROM prev->>'hash'
                    OR (NEW.payload->>'version')::int IS DISTINCT FROM (prev->>'version')::int + 1) THEN
                    RAISE EXCEPTION 'hash chain break on %/%: needs prev_hash % and version %',
                        OLD.collection, OLD.id, prev->>'hash', (prev->>'version')::int + 1;
                END IF;
                RETURN NEW;
            END;
            $fn$ LANGUAGE plpgsql`
        );
        await registerPrestQuery(
            "memory",
            "setup_bank_history_trigger",
            "SELECT 1",
            `CREATE OR REPLACE TRIGGER pam_bank_history BEFORE UPDATE ON memory_points
             FOR EACH ROW EXECUTE FUNCTION pam_bank_history()`
        );

        for (const name of [
            "setup_extension",
            "setup_collections_table",
            "setup_points_table",
            "setup_payload_idx",
            "setup_embedding_idx",
            "setup_updated_idx",
            "setup_timestamp_idx",
            "setup_content_idx",
            "setup_filter_match_fn",
            "setup_bank_history_fn",
            "setup_bank_history_trigger"
        ]) {
            await execWrite("memory", name, {});
        }

        await registerPrestQuery(
            "memory",
            "get_collections",
            "SELECT name FROM memory_collections ORDER BY name"
        );
        await registerPrestQuery(
            "memory",
            "get_collection",
            `SELECT c.vector_size, c.distance,
                    (SELECT count(*) FROM memory_points p WHERE p.collection = c.name) AS points_count
             FROM memory_collections c WHERE c.name = {{sqlVal "name"}}`
        );
        await registerPrestQuery(
            "memory",
            "count_by_type",
            `SELECT payload->>'type' AS type, count(*) AS n FROM memory_points
             WHERE collection = {{sqlVal "collection"}} GROUP BY 1`
        );
        await registerPrestQuery(
            "memory",
            "retrieve_points",
            `SELECT id, payload, embedding FROM memory_points
             WHERE collection = {{sqlVal "collection"}} AND id IN {{sqlList "ids"}}`
        );
        await registerPrestQuery(
            "memory",
            "search_points",
            `SELECT id, payload, embedding <=> ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector AS distance
             FROM memory_points
             WHERE collection = {{sqlVal "collection"}}
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}
             ORDER BY embedding <=> ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector
             LIMIT {{sqlVal "limit"}}`
        );
        await registerPrestQuery(
            "memory",
            "search_text",
            `SELECT id, payload, embedding <=> ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector AS distance
             FROM memory_points
             WHERE collection = {{sqlVal "collection"}}
             AND to_tsvector('english', payload->>'content') @@ websearch_to_tsquery('english', {{sqlVal "text"}})
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}
             ORDER BY ts_rank_cd(to_tsvector('english', payload->>'content'), websearch_to_tsquery('english', {{sqlVal "text"}}), 1) DESC, id
             LIMIT {{sqlVal "limit"}}`
        );
        await registerPrestQuery(
            "memory",
            "scroll_points",
            `SELECT id, payload FROM memory_points
             WHERE collection = {{sqlVal "collection"}}
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}
             ORDER BY updated_at DESC
             LIMIT {{sqlVal "limit"}}`
        );
        await registerPrestQuery(
            "memory",
            "scroll_page",
            `SELECT id, payload FROM memory_points
             WHERE collection = {{sqlVal "collection"}}
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}
             ORDER BY (payload->>'timestamp') COLLATE "C" DESC NULLS LAST, id
             LIMIT {{sqlVal "limit"}} OFFSET {{sqlVal "offset"}}`
        );

        await registerPrestQuery(
            "memory",
            "create_collection",
            "SELECT 1",
            `INSERT INTO memory_collections (name, vector_size, distance)
             VALUES ({{sqlVal "name"}}, {{sqlVal "vector_size"}}, {{sqlVal "distance"}})
             ON CONFLICT (name) DO NOTHING`
        );
        await registerPrestQuery(
            "memory",
            "delete_collection_points",
            "SELECT 1",
            `DELETE FROM memory_points WHERE collection = {{sqlVal "collection"}}`
        );
        await registerPrestQuery(
            "memory",
            "delete_collection_row",
            "SELECT 1",
            `DELETE FROM memory_collections WHERE name = {{sqlVal "name"}}`
        );
        await registerPrestQuery(
            "memory",
            "upsert_point",
            "SELECT 1",
            `INSERT INTO memory_points (collection, id, payload, embedding)
             VALUES ({{sqlVal "collection"}}, {{sqlVal "id"}}, {{sqlVal "payload"}}::jsonb, ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector)
             ON CONFLICT (collection, id) DO UPDATE
             SET payload = EXCLUDED.payload, embedding = EXCLUDED.embedding, updated_at = now()`
        );
        await registerPrestQuery(
            "memory",
            "upsert_point_chunk_start",
            "SELECT 1",
            `INSERT INTO memory_points (collection, id, payload, embedding)
             VALUES ({{sqlVal "collection"}}, {{sqlVal "id"}}, jsonb_build_object('_chunked', ${CHUNK_SQL}), ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector)
             ON CONFLICT (collection, id) DO UPDATE
             SET payload = EXCLUDED.payload, embedding = EXCLUDED.embedding, updated_at = now()`
        );
        await registerPrestQuery(
            "memory",
            "upsert_point_insert_only",
            "SELECT 1",
            `INSERT INTO memory_points (collection, id, payload, embedding)
             VALUES ({{sqlVal "collection"}}, {{sqlVal "id"}}, {{sqlVal "payload"}}::jsonb, ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector)
             ON CONFLICT (collection, id) DO NOTHING`
        );
        await registerPrestQuery(
            "memory",
            "update_point",
            "SELECT 1",
            `UPDATE memory_points
             SET payload = {{sqlVal "payload"}}::jsonb, embedding = ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector, updated_at = now()
             WHERE collection = {{sqlVal "collection"}} AND id = {{sqlVal "id"}}
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}`
        );
        await registerPrestQuery(
            "memory",
            "set_point_vector",
            "SELECT 1",
            `UPDATE memory_points
             SET embedding = ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector
             WHERE collection = {{sqlVal "collection"}} AND id = {{sqlVal "id"}}`
        );
        await registerPrestQuery(
            "memory",
            "update_point_chunk_start",
            "SELECT 1",
            `UPDATE memory_points
             SET payload = jsonb_build_object('_chunked', ${CHUNK_SQL}), embedding = ('[' || replace({{sqlVal "header.X-Vector"}}, ' ', ',') || ']')::vector, updated_at = now()
             WHERE collection = {{sqlVal "collection"}} AND id = {{sqlVal "id"}}
             {{if isSet "filter_json"}} AND memory_filter_match(payload, {{sqlVal "filter_json"}}::jsonb) {{end}}`
        );
        await registerPrestQuery(
            "memory",
            "append_point_chunk",
            "SELECT 1",
            `UPDATE memory_points SET payload = jsonb_build_object('_chunked', (payload->>'_chunked') || ${CHUNK_SQL})
             WHERE collection = {{sqlVal "collection"}} AND id = {{sqlVal "id"}} AND payload->>'_chunked' IS NOT NULL`
        );
        await registerPrestQuery(
            "memory",
            "finish_point_chunks",
            "SELECT 1",
            `UPDATE memory_points SET payload = (payload->>'_chunked')::jsonb, updated_at = now()
             WHERE collection = {{sqlVal "collection"}} AND id = {{sqlVal "id"}} AND payload->>'_chunked' IS NOT NULL`
        );
        await registerPrestQuery(
            "memory",
            "delete_points",
            "SELECT 1",
            `DELETE FROM memory_points WHERE collection = {{sqlVal "collection"}} AND id IN {{sqlList "ids"}}`
        );
    }

    async getCollections(): Promise<{ collections: Array<{ name: string }> }> {
        const rows = await execRead("memory", "get_collections", {});
        return { collections: rows.map((r: any) => ({ name: r.name })) };
    }

    async getCollection(name: string): Promise<any> {
        const rows = await execRead("memory", "get_collection", { name });
        if (rows.length === 0) throw new Error(`Collection ${name} not found`);
        return {
            config: { params: { vectors: { size: rows[0].vector_size, distance: rows[0].distance } } },
            points_count: Number(rows[0].points_count)
        };
    }

    async countByType(collection: string): Promise<Record<string, number>> {
        const rows = await execRead("memory", "count_by_type", { collection });
        return Object.fromEntries(rows.map((r: any) => [r.type, Number(r.n)]));
    }

    async createCollection(name: string, options: { vectors: { size: number; distance: string } }): Promise<boolean> {
        if (options.vectors.size !== config.VECTOR_DIM) {
            throw new Error(
                `Cannot create ${name} with vector size ${options.vectors.size}: ` +
                `memory_points stores vector(${config.VECTOR_DIM}).`
            );
        }
        await execWrite("memory", "create_collection", {
            name,
            vector_size: options.vectors.size,
            distance: options.vectors.distance
        });
        return true;
    }

    async deleteCollection(name: string): Promise<boolean> {
        await execWrite("memory", "delete_collection_points", { collection: name });
        await execWrite("memory", "delete_collection_row", { name });
        return true;
    }

    async upsert(
        name: string,
        options: { wait?: boolean; points: Point[]; update_mode?: "upsert" | "insert_only" | "update_only"; update_filter?: Filter }
    ): Promise<any> {
        const mode = options.update_mode ?? "upsert";
        const filter_json = options.update_filter ? JSON.stringify(options.update_filter) : undefined;
        const queries = mode === "update_only"
            ? { single: "update_point", start: "update_point_chunk_start" }
            : mode === "insert_only"
                ? { single: "upsert_point_insert_only", start: null }
                : { single: "upsert_point", start: "upsert_point_chunk_start" };
        const writeOne = async (point: Point) => {
            const key = { collection: name, id: String(point.id), filter_json };
            const vector = { "X-Vector": toVectorHeaderValue(point.vector) };
            const payload = JSON.stringify(point.payload ?? {});
            if (encodedLength(payload) <= MAX_PARAM_CHARS) {
                await execWrite("memory", queries.single, { ...key, payload }, vector);
                return;
            }
            if (!queries.start) throw new Error("insert_only upserts must fit in a single request");
            const [first, ...rest] = splitForUrl(payload, MAX_PARAM_CHARS);
            await execWrite("memory", queries.start, { ...key, chunk: `x${first}x` }, vector);
            for (const chunk of rest) {
                await execWrite("memory", "append_point_chunk", { collection: name, id: key.id, chunk: `x${chunk}x` });
            }
            await execWrite("memory", "finish_point_chunks", { collection: name, id: key.id });
        };
        const queue = [...options.points];
        let failed = false;
        await Promise.all(Array.from({ length: Math.min(UPSERT_CONCURRENCY, queue.length) }, async () => {
            for (let point = queue.shift(); point && !failed; point = queue.shift()) {
                try {
                    await writeOne(point);
                } catch (err) {
                    failed = true;
                    throw err;
                }
            }
        }));
        return { status: "completed" };
    }

    async setVector(name: string, id: string, vector: number[]): Promise<void> {
        await execWrite("memory", "set_point_vector", { collection: name, id }, { "X-Vector": toVectorHeaderValue(vector) });
    }

    async retrieve(
        name: string,
        options: { ids: Array<string | number>; with_payload?: boolean; with_vector?: boolean }
    ): Promise<Array<{ id: string; payload?: Record<string, any>; vector?: number[] }>> {
        if (options.ids.length === 0) return [];
        const rows = await execRead("memory", "retrieve_points", {
            collection: name,
            ids: options.ids.map(String)
        });
        return rows.map((row: any) => ({
            id: row.id,
            ...(options.with_payload === false ? {} : { payload: row.payload }),
            ...(options.with_vector ? { vector: parseVector(row.embedding) } : {})
        }));
    }

    async searchText(
        name: string,
        options: { text: string; query: number[]; limit?: number; filter?: Filter }
    ): Promise<{ points: Array<{ id: string; score: number; payload?: Record<string, any> }> }> {
        const words = [...new Set(options.text.match(/[\p{L}\p{N}_]+/gu) ?? [])].filter(word => word.length < 60 && !/^(or|and|not)$/i.test(word)).slice(0, MAX_SEARCH_WORDS);
        if (words.length === 0) return { points: [] };
        const { score } = distance();
        const rows = await execRead("memory", "search_text", {
            collection: name,
            text: words.join(" OR "),
            limit: options.limit ?? 10,
            filter_json: options.filter ? JSON.stringify(options.filter) : undefined
        }, { "X-Vector": toVectorHeaderValue(options.query) });
        return { points: rows.map((row: any) => ({ id: row.id, score: score(Number(row.distance)), payload: row.payload })) };
    }

    async query(
        name: string,
        options: { query: number[]; limit?: number; filter?: Filter; with_payload?: boolean; with_vector?: boolean }
    ): Promise<{ points: Array<{ id: string; score: number; payload?: Record<string, any>; version: number }> }> {
        const { score } = distance();
        const rows = await execRead("memory", "search_points", {
            collection: name,
            limit: options.limit ?? 10,
            filter_json: options.filter ? JSON.stringify(options.filter) : undefined
        }, { "X-Vector": toVectorHeaderValue(options.query) });
        return {
            points: rows.map((row: any) => ({
                id: row.id,
                version: 0,
                score: score(Number(row.distance)),
                ...(options.with_payload === false ? {} : { payload: row.payload })
            }))
        };
    }

    async scroll(
        name: string,
        options: { filter?: Filter; limit?: number; offset?: string | number; with_payload?: boolean; with_vector?: boolean }
    ): Promise<{ points: Array<{ id: string; payload?: Record<string, any> }>; next_page_offset: number | null }> {
        const limit = options.limit ?? 10;
        const offset = Number(options.offset) || 0;
        const rows = await execRead("memory", "scroll_page", {
            collection: name,
            limit,
            offset,
            filter_json: options.filter ? JSON.stringify(options.filter) : undefined
        });
        return {
            points: rows.map((row: any) => ({
                id: row.id,
                ...(options.with_payload === false ? {} : { payload: row.payload })
            })),
            next_page_offset: rows.length === limit ? offset + limit : null
        };
    }

    async delete(name: string, options: { wait?: boolean; points: Array<string | number> }): Promise<any> {
        if (options.points.length === 0) return { status: "completed" };
        const ids = options.points.map(String);
        for (let i = 0; i < ids.length; i += 100) {
            await execWrite("memory", "delete_points", { collection: name, ids: ids.slice(i, i + 100) });
        }
        return { status: "completed" };
    }
}

export { PrestVectorClient, execRead, execWrite };
