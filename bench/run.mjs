#!/usr/bin/env node
// LoCoMo on PAM: load each conversation into its own project through PAM-server, retrieve per question, answer and judge through LiteLLM.
import fs from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
    options: {
        data: { type: "string" },
        out: { type: "string" },
        convs: { type: "string", default: "0" },
        limit: { type: "string", default: "0" },
        k: { type: "string", default: "20" },
        reader: { type: "string", default: "gpt-4.1-mini" },
        judge: { type: "string", default: "gpt-4o-2024-08-06" }
    }
});
const env = (name) => process.env[name] ?? (process.env[`${name}_FILE`] ? fs.readFileSync(process.env[`${name}_FILE`], "utf8").trim() : undefined);
const PAM_URL = env("PAM_URL"), PAM_TOKEN = env("PAM_TOKEN"), LLM_URL = env("LLM_URL"), LLM_KEY = env("LLM_KEY");
if (!a.data || !a.out || !PAM_URL || !PAM_TOKEN || !LLM_URL || !LLM_KEY) {
    console.error("usage: PAM_URL PAM_TOKEN[_FILE] LLM_URL LLM_KEY[_FILE] node bench/run.mjs --data locomo10.json --out results.jsonl [--convs 0,1|all] [--limit N] [--k 20] [--reader m] [--judge m]");
    process.exit(2);
}

async function pam(tool, args) {
    const res = await fetch(`${PAM_URL}/call`, {
        method: "POST",
        headers: { Authorization: `Bearer ${PAM_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tool, args })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${tool} ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
}

async function chat(model, prompt) {
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(`${LLM_URL}/v1/chat/completions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${LLM_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model, temperature: 0, messages: [{ role: "user", content: prompt }] })
        });
        if (res.ok) {
            const body = await res.json();
            return { text: body.choices[0].message.content?.trim() ?? "", usage: body.usage ?? {} };
        }
        if (attempt >= 4 || ![429, 500, 502, 503].includes(res.status)) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 300)}`);
        await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
}

const sessions = (c) =>
    Object.keys(c).filter((k) => /^session_\d+$/.test(k)).sort((x, y) => Number(x.split("_")[1]) - Number(y.split("_")[1]))
        .map((k) => ({ n: Number(k.split("_")[1]), date: c[`${k}_date_time`], turns: c[k] }));

async function ingest(project, conv) {
    const existing = await pam("memory_read", { project_name: project, queries: [{ memory_type: "customData", metadata_filter: { dataType: "turn" }, limit: 100000 }] });
    const have = new Set(existing.map((e) => e.metadata?.dia_id));
    let count = 0;
    for (const s of sessions(conv)) {
        const items = s.turns.filter((t) => !have.has(t.dia_id)).map((t) => ({
            memory_type: "customData",
            content: `[${s.date}] ${t.speaker}: ${t.text}${t.blip_caption ? ` (shared an image: ${t.blip_caption})` : ""}`,
            metadata: { dataType: "turn", session: s.n, dia_id: t.dia_id }
        }));
        if (!items.length) continue;
        await pam("memory_create", { project_name: project, items });
        count += items.length;
    }
    return count;
}

const normalize = (s) => String(s).toLowerCase().replace(/[^\w\s]/g, " ").replace(/\b(a|an|the|and)\b/g, " ").split(/\s+/).filter(Boolean);
// shortcut: token F1 without the Porter stemming LoCoMo's script applies; the LLM judge is the headline metric.
function f1(pred, gold) {
    const p = normalize(pred), g = normalize(gold);
    const counts = new Map();
    for (const t of g) counts.set(t, (counts.get(t) ?? 0) + 1);
    let same = 0;
    for (const t of p) if (counts.get(t) > 0) { same++; counts.set(t, counts.get(t) - 1); }
    return same === 0 ? 0 : (2 * same) / (p.length + g.length);
}

const answerPrompt = (memories, q) => `You answer questions about a long conversation between two people, using only the memories below. Each memory starts with the date and time it was said.

Memories:
${memories.join("\n")}

Rules:
- If memories conflict, trust the most recent one.
- Turn relative time ("last year", "two months ago") into a date or period using the memory's timestamp.
- Answer in as few words as possible (under 6 words when you can). No explanation.

Question: ${q}
Answer:`;

const judgePrompt = (q, gold, pred) => `Label the generated answer to a question as CORRECT or WRONG.
You get a question, a gold (ground truth) answer and a generated answer. Be generous: if the generated answer touches on the same topic and facts as the gold answer, it is CORRECT. For time questions, a generated answer naming the same date or period in another format, or a relative time that resolves to it, is CORRECT.

Question: ${q}
Gold answer: ${gold}
Generated answer: ${pred}

Reply with JSON only: {"label": "CORRECT"} or {"label": "WRONG"}`;

const data = JSON.parse(fs.readFileSync(a.data, "utf8"));
const picks = a.convs === "all" ? data.map((_, i) => i) : a.convs.split(",").map(Number);
const limit = Number(a.limit), k = Number(a.k);
const out = fs.createWriteStream(a.out, { flags: "a" });
const totals = {};

for (const i of picks) {
    const conv = data[i];
    const project = `bench-locomo-${conv.sample_id}`;
    const added = await ingest(project, conv.conversation);
    console.error(`${project}: ${added ? `loaded ${added} missing turns` : "already loaded"}`);
    const qa = conv.qa.filter((x) => x.category !== 5);
    for (const [n, x] of (limit ? qa.slice(0, limit) : qa).entries()) {
        const hits = await pam("memory_read", { project_name: project, queries: [{ query_text: x.question, memory_type: "customData", limit: k }] });
        const answer = await chat(a.reader, answerPrompt(hits.map((h) => h.content), x.question));
        const verdict = await chat(a.judge, judgePrompt(x.question, x.answer, answer.text));
        const correct = /"?label"?\s*:\s*"CORRECT"/i.test(verdict.text);
        const evidenceHit = (x.evidence ?? []).filter((d) => hits.some((h) => h.metadata?.dia_id === d)).length;
        const row = {
            sample_id: conv.sample_id, n, category: x.category, question: x.question, gold: x.answer, answer: answer.text,
            correct, f1: f1(answer.text, x.answer), evidence: x.evidence, evidence_hit: evidenceHit,
            reader_usage: answer.usage, judge_usage: verdict.usage
        };
        out.write(JSON.stringify(row) + "\n");
        const t = (totals[x.category] ??= { n: 0, correct: 0, f1: 0 });
        t.n++; t.correct += correct; t.f1 += row.f1;
        console.error(`${conv.sample_id} #${n} c${x.category} ${correct ? "OK " : "BAD"} f1=${row.f1.toFixed(2)} ev=${evidenceHit}/${x.evidence?.length ?? 0} | ${x.question} -> ${answer.text} (gold ${x.answer})`);
    }
}
out.end();
const all = Object.values(totals).reduce((s, t) => ({ n: s.n + t.n, correct: s.correct + t.correct, f1: s.f1 + t.f1 }), { n: 0, correct: 0, f1: 0 });
for (const [c, t] of Object.entries(totals)) console.log(`category ${c}: n=${t.n} judge=${(100 * t.correct / t.n).toFixed(1)}% f1=${(100 * t.f1 / t.n).toFixed(1)}`);
console.log(`overall: n=${all.n} judge=${(100 * all.correct / all.n).toFixed(1)}% f1=${(100 * all.f1 / all.n).toFixed(1)}`);
