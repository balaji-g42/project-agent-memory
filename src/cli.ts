#!/usr/bin/env node

import "dotenv/config";

const RECALL_DEADLINE_MS = 6000;

async function recall(projectName: string, prompt: string): Promise<string> {
    const { isRemote, forward } = await import("./remote.js");
    if (isRemote()) return (await forward("recall", { project_name: projectName, prompt })).text;
    return (await import("./recall.js")).recall(projectName, prompt);
}

async function context(projectName: string): Promise<string> {
    const { isRemote, forward } = await import("./remote.js");
    if (isRemote()) return (await forward("context", { project_name: projectName })).text;
    return (await import("./recall.js")).context(projectName);
}

async function remoteCodeGraph(args: Record<string, unknown>): Promise<string | null> {
    const { isRemote, forward } = await import("./remote.js");
    if (!isRemote()) return null;
    const { text, isError } = await forward("code_graph", args);
    if (isError) throw new Error(text);
    return text;
}

async function readStdin(): Promise<string> {
    let data = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) data += chunk;
    return data;
}

async function call(tool: string, json: string): Promise<string> {
    process.env.PAM_CLI_CALL = "1";
    const { server } = await import("./index.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "project-agent-memory-cli", version: "1.0.0" });
    await client.connect(clientSide);
    const result: any = await client.callTool({ name: tool, arguments: JSON.parse(json) });
    await client.close();
    const [first, ...notices] = (result.content ?? []).map((c: any) => c.text ?? "");
    const out = first ?? "";
    for (const notice of notices) process.stderr.write(`${notice}\n`);
    if (result.isError) throw new Error(out);
    try { return JSON.stringify(JSON.parse(out)); } catch { return out; }
}

async function main() {
    const [command, projectName, arg] = process.argv.slice(2);
    if (!projectName) throw new Error("Usage: project-agent-memory-cli <recall|context|index|stats> <project_name> [root]\n       project-agent-memory-cli call <tool_name> ['<json arguments>' | stdin]\n       project-agent-memory-cli migrate <project_name|--all> [--dry-run] [--resume]\n       project-agent-memory-cli upgrade --all [--dry-run] [--private a,b]");

    if (command === "call") {
        process.stdout.write(await call(projectName, arg ?? await readStdin()));
    } else if (command === "recall") {
        const prompt = await readStdin();
        const deadline = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`timeout ${RECALL_DEADLINE_MS / 1000} s`)), RECALL_DEADLINE_MS).unref()
        );
        process.stdout.write(await Promise.race([recall(projectName, prompt), deadline]));
    } else if (command === "context") {
        process.stdout.write(await context(projectName));
    } else if (command === "index") {
        const remote = await remoteCodeGraph({ project_name: projectName, op: "index", root: arg ?? process.cwd() });
        const { indexCodeGraph } = await import("./mcp_tools/codeGraph.js");
        process.stdout.write(remote ?? JSON.stringify(await indexCodeGraph(projectName, arg ?? process.cwd())));
    } else if (command === "stats") {
        const remote = await remoteCodeGraph({ project_name: projectName, op: "stats" });
        const { codeGraphStats } = await import("./mcp_tools/codeGraph.js");
        process.stdout.write(remote ?? JSON.stringify(await codeGraphStats(projectName)));
    } else if (command === "migrate") {
        const { migrate } = await import("./migrate.js");
        const flags = process.argv.slice(4);
        const result = await migrate(projectName, { dryRun: flags.includes("--dry-run"), resume: flags.includes("--resume") });
        process.stdout.write(JSON.stringify(result, null, 2));
    } else if (command === "upgrade") {
        const { upgradeProjects } = await import("./hive.js");
        const flags = process.argv.slice(4);
        const privateIndex = flags.indexOf("--private");
        const privateProjects = privateIndex >= 0 ? (flags[privateIndex + 1] ?? "").split(",").filter(Boolean) : [];
        const report = await upgradeProjects({ dryRun: flags.includes("--dry-run"), privateProjects });
        process.stdout.write(JSON.stringify(report, null, 2));
    } else {
        throw new Error(`Unknown command: ${command}`);
    }
}

main().catch((error) => {
    const err = error as Error;
    console.error(err.message || err);
    process.exit(1);
});
