import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { PrestVectorClient } from "../backends/prest.js";
import { localEmbeddingProvider, withTask } from "../embeddings.js";

const PAGE = 64;
const PROGRESS_FILE = "reembed-progress.json";
const FINISHED = -1;

export function storedText(payload: Record<string, any> | undefined): string | null {
    if (typeof payload?.content === "string") return payload.content;
    if (typeof payload?.code_base === "string") return payload.code_base;
    return null;
}

export async function reembed(client: PrestVectorClient, dryRun: boolean, resume: boolean, only?: string[]): Promise<void> {
    const progress: Record<string, number> = resume && existsSync(PROGRESS_FILE) ? JSON.parse(readFileSync(PROGRESS_FILE, "utf8")) : {};
    const save = () => { if (!dryRun) writeFileSync(PROGRESS_FILE, JSON.stringify(progress)); };
    const provider = localEmbeddingProvider();
    const { collections } = await client.getCollections();
    for (const { name } of collections.filter(c => !only || only.includes(c.name))) {
        let offset = progress[name] ?? 0;
        if (offset === FINISHED) continue;
        let changed = 0;
        let kept = 0;
        for (;;) {
            const page = await client.scroll(name, { limit: PAGE, offset, with_payload: true });
            const stored = await client.retrieve(name, { ids: page.points.map(p => p.id), with_payload: false, with_vector: true });
            const zero = new Set(stored.filter(p => p.vector?.every(v => v === 0)).map(p => p.id));
            const todo = page.points.filter(p => !zero.has(p.id) && storedText(p.payload) !== null);
            if (!dryRun && todo.length) {
                const vectors = await provider.embedTexts(withTask(todo.map(p => storedText(p.payload)!), "document"));
                for (const [i, point] of todo.entries()) await client.setVector(name, point.id, vectors[i]);
            }
            changed += todo.length;
            kept += page.points.length - todo.length;
            if (page.next_page_offset === null) break;
            offset = page.next_page_offset;
            progress[name] = offset;
            save();
        }
        progress[name] = FINISHED;
        save();
        process.stdout.write(`${name}: ${changed} ${dryRun ? "to re-embed" : "re-embedded"}, ${kept} kept\n`);
    }
}
