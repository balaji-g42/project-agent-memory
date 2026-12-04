#!/usr/bin/env node
// LoCoMo, LongMemEval and BEAM on PAM: load each conversation into its own project through PAM-server, retrieve per question, answer through LiteLLM. LoCoMo is judged here; LongMemEval writes hypotheses for the official evaluate_qa.py.
import fs from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
    options: {
        format: { type: "string", default: "locomo" },
        every: { type: "string", default: "1" },
        data: { type: "string" },
        out: { type: "string" },
        convs: { type: "string", default: "0" },
        limit: { type: "string", default: "0" },
        concurrency: { type: "string", default: "1" },
        k: { type: "string", default: "20" },
        reader: { type: "string", default: "gpt-4.1-mini" },
        judge: { type: "string", default: "gpt-4o-2024-08-06" }
    }
});
const env = (name) => process.env[name] ?? (process.env[`${name}_FILE`] ? fs.readFileSync(process.env[`${name}_FILE`], "utf8").trim() : undefined);
const PAM_URL = env("PAM_URL"), PAM_TOKEN = env("PAM_TOKEN"), LLM_URL = env("LLM_URL"), LLM_KEY = env("LLM_KEY");
if (!a.data || !a.out || !PAM_URL || !PAM_TOKEN || !LLM_URL || !LLM_KEY) {
    console.error("usage: PAM_URL PAM_TOKEN[_FILE] LLM_URL LLM_KEY[_FILE] node bench/run.mjs [--format locomo|longmemeval|beam] --data file.json|chats/<size> --out results.jsonl|dir [--convs 0,1|all] [--every N] [--limit N] [--k 20] [--reader m] [--judge m]");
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

const locomoSessions = (c) =>
    Object.keys(c).filter((k) => /^session_\d+$/.test(k)).sort((x, y) => Number(x.split("_")[1]) - Number(y.split("_")[1]))
        .map((k) => ({
            id: Number(k.split("_")[1]),
            turns: c[k].map((t) => ({ dia_id: t.dia_id, content: `[${c[`${k}_date_time`]}] ${t.speaker}: ${t.text}${t.blip_caption ? ` (shared an image: ${t.blip_caption})` : ""}` }))
        }));

const lmeSessions = (x) =>
    x.haystack_sessions.map((turns, j) => ({
        id: x.haystack_session_ids[j],
        turns: turns.map((t, n) => ({ dia_id: `${x.haystack_session_ids[j]}:${n}`, content: `[${x.haystack_dates[j]}] ${t.role}: ${t.content}` }))
    }));

const isSecretReject = (e) => /422: Content looks like a secret/.test(e.message);
const loadedTurns = async (project) =>
    new Set((await pam("memory_read", { project_name: project, queries: [{ memory_type: "customData", metadata_filter: { dataType: "turn" }, limit: 100000 }] })).map((e) => e.metadata?.dia_id));

async function ingest(project, sessions) {
    const have = await loadedTurns(project);
    let count = 0, skipped = 0;
    for (const s of sessions) {
        const items = s.turns.filter((t) => !have.has(t.dia_id)).map((t) => ({
            memory_type: "customData",
            content: t.content,
            metadata: { dataType: "turn", session: s.id, dia_id: t.dia_id }
        }));
        if (!items.length) continue;
        try {
            await pam("memory_create", { project_name: project, items });
            count += items.length;
            continue;
        } catch (e) {
            if (!isSecretReject(e)) throw e;
        }
        const now = await loadedTurns(project);
        for (const item of items.filter((i) => !now.has(i.metadata.dia_id))) {
            try {
                await pam("memory_create", { project_name: project, items: [item] });
                count++;
            } catch (e) {
                if (!isSecretReject(e)) throw e;
                skipped++;
                console.error(`${project}: skipped ${item.metadata.dia_id} (rejected as secret)`);
            }
        }
        count += items.filter((i) => now.has(i.metadata.dia_id)).length;
    }
    return { count, skipped };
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

const lmePrompt = (memories, date, q) =>
    `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history. Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer.\n\n\nHistory Chats:\n\n${memories.join("\n\n")}\n\nCurrent Date: ${date}\nQuestion: ${q}\nAnswer (step by step):`;

const beamPrompt = (context, q) => `
You are an assistant that MUST answer questions using ONLY the information provided in the context below.

STRICT INSTRUCTIONS:
1. Answer ONLY based on the provided context
2. Do NOT use your internal knowledge

CONTEXT:
${context}

QUESTION:
${q}

ANSWER REQUIREMENTS:
- Be direct and concise
- Only output the answer to the question without any explanation

RESPONSE:
`;

const limit = Number(a.limit), k = Number(a.k), every = Number(a.every);

if (a.format === "beam") {
    const size = a.data.replace(/\/+$/, "").split("/").pop();
    const convs = a.convs === "all" ? fs.readdirSync(a.data).filter((d) => /^\d+$/.test(d)).sort((x, y) => x - y) : a.convs.split(",");
    for (const n of convs) {
        const file = `${a.out}/${n}/pam.json`;
        if (fs.existsSync(file)) continue;
        const project = `bench-beam-${size}-${n}`;
        const sessions = JSON.parse(fs.readFileSync(`${a.data}/${n}/chat.json`, "utf8")).map((b, bi) => {
            let anchor = b.time_anchor;
            return { id: bi + 1, turns: b.turns.flatMap((turn, ti) => turn.map((m, mi) => {
                anchor = m.time_anchor ?? anchor;
                return { dia_id: `${bi + 1}:${ti}:${mi}`, content: `[${anchor}] ${m.role}: ${m.content}` };
            })) };
        });
        const { count: added, skipped } = await ingest(project, sessions);
        console.error(`${project}: ${added ? `loaded ${added} missing turns` : "already loaded"}${skipped ? `, skipped ${skipped} as secret` : ""}`);
        const pos = (h) => String(h.metadata?.dia_id ?? "").split(":").map(Number);
        const byPos = (p, q) => { const x = pos(p), y = pos(q); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
        const result = {};
        for (const [ability, questions] of Object.entries(JSON.parse(fs.readFileSync(`${a.data}/${n}/probing_questions/probing_questions.json`, "utf8")))) {
            result[ability] = [];
            for (const x of questions) {
                const hits = await pam("memory_read", { project_name: project, queries: [{ query_text: x.question, memory_type: "customData", limit: k }] });
                const answer = await chat(a.reader, beamPrompt([...hits].sort(byPos).map((h) => h.content).join("\n\n"), x.question));
                result[ability].push({ ...x, llm_response: answer.text, reader_usage: answer.usage });
                console.error(`${size}/${n} ${ability} | ${x.question.slice(0, 100)} -> ${answer.text.slice(0, 160)}`);
            }
        }
        fs.mkdirSync(`${a.out}/${n}`, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(result, null, 4));
    }
    process.exit(0);
}

const data = JSON.parse(fs.readFileSync(a.data, "utf8"));
const out = fs.createWriteStream(a.out, { flags: "a" });
const totals = {};

if (a.format === "longmemeval") {
    const picks = data.filter((_, i) => i % every === 0).slice(0, limit || undefined);
    const done = fs.existsSync(a.out) ? new Set(fs.readFileSync(a.out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).question_id)) : new Set();
    const queue = picks.filter((p) => !done.has(p.question_id));
    const worker = async () => {
        for (let x; (x = queue.shift()); ) {
            for (let attempt = 1; ; attempt++) {
                try { await answerLme(x); break; } catch (e) {
                    if (attempt >= 3) throw e;
                    console.error(`${x.question_id} attempt ${attempt} failed, retrying in 15s: ${e.message.slice(0, 200)}`);
                    await new Promise((r) => setTimeout(r, 15000));
                }
            }
        }
    };
    await Promise.all(Array.from({ length: Number(a.concurrency) }, worker));
    process.exit(0);
}

async function answerLme(x) {
    {
        const project = `bench-lme-${x.question_id}`;
        const { count: added, skipped } = await ingest(project, lmeSessions(x));
        const hits = await pam("memory_read", { project_name: project, queries: [{ query_text: x.question, memory_type: "customData", limit: k }] });
        const when = (h) => `${h.content.slice(0, h.content.indexOf("]"))} ${String(h.metadata?.dia_id ?? "").split(":").pop().padStart(5, "0")}`;
        const ordered = [...hits].sort((p, q) => when(p).localeCompare(when(q)));
        const answer = await chat(a.reader, lmePrompt(ordered.map((h) => h.content), x.question_date, x.question));
        const answerSessions = new Set(x.answer_session_ids ?? []);
        const sessionHit = [...answerSessions].filter((s) => hits.some((h) => h.metadata?.session === s)).length;
        fs.appendFileSync(a.out, JSON.stringify({ question_id: x.question_id, hypothesis: answer.text, question_type: x.question_type, session_hit: sessionHit, answer_sessions: answerSessions.size, skipped_turns: skipped, reader_usage: answer.usage }) + "\n");
        console.error(`${x.question_id} ${x.question_type} loaded=${added} skipped=${skipped} sessions=${sessionHit}/${answerSessions.size} | ${x.question} -> ${answer.text.split("\n").pop().slice(0, 160)} (gold ${String(x.answer).slice(0, 80)})`);
    }
}

const picks = a.convs === "all" ? data.map((_, i) => i) : a.convs.split(",").map(Number);
const answered = new Set(fs.existsSync(a.out) ? fs.readFileSync(a.out, "utf8").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.sample_id}#${r.n}`; }) : []);
for (const i of picks) {
    const conv = data[i];
    const project = `bench-locomo-${conv.sample_id}`;
    const { count: added, skipped } = await ingest(project, locomoSessions(conv.conversation));
    console.error(`${project}: ${added ? `loaded ${added} missing turns` : "already loaded"}${skipped ? `, skipped ${skipped} as secret` : ""}`);
    const qa = conv.qa.filter((x) => x.category !== 5);
    for (const [n, x] of (limit ? qa.slice(0, limit) : qa).entries()) {
        if (answered.has(`${conv.sample_id}#${n}`)) continue;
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
