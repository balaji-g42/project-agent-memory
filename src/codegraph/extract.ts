import { execFile } from "child_process";
import { readdir, readFile, stat } from "fs/promises";
import { extname, join, posix } from "path";
import { promisify } from "util";
import { Language, Parser, Query, type Node } from "web-tree-sitter";
import { GRAMMAR_DIR, LANGUAGES, type LanguageSpec } from "./languages.js";

const execFileAsync = promisify(execFile);

const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".venv", "__pycache__"]);
const CLASS_KINDS = new Set(["class", "interface", "enum", "container"]);
const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JVM_EXTS = [".java", ".kt", ".kts"];

export interface GraphNode {
    id: string;
    label: string;
    source_file: string;
    source_location: string;
    unresolved?: string[];
}

export interface GraphEdge {
    source: string;
    target: string;
    relation: string;
    confidence?: string;
}

interface Scope {
    kind: string;
    name: string;
    scope?: string;
    node: Node;
    start: number;
    end: number;
    qualified: string;
    id: string;
}

interface PendingCall {
    file: string;
    from: string;
    name: string;
    member: boolean;
    type?: string;
    path: string[];
    exact: boolean;
    receiver: "none" | "self" | "other";
    recv?: string;
    retOf?: string;
    shadowed: boolean;
    sup: boolean;
    site: string;
}

function callee(receiver: string): string | undefined {
    const m = receiver.match(/^(\w+)\(/);
    if (!m) return undefined;
    let depth = 0;
    for (let i = m[1].length; i < receiver.length; i++) {
        if (receiver[i] === "(") depth++;
        else if (receiver[i] === ")" && --depth === 0) return i === receiver.length - 1 ? m[1] : undefined;
    }
    return undefined;
}

const SELF_RECEIVERS = new Set(["this", "self", "$this", "cls", "static"]);

let parserReady: Promise<void> | undefined;
const loaded = new Map<string, { language: Language; query: Query }>();

async function load(spec: LanguageSpec) {
    let entry = loaded.get(spec.grammar);
    if (!entry) {
        const language = await Language.load(join(GRAMMAR_DIR, `tree-sitter-${spec.grammar}.wasm`));
        entry = { language, query: new Query(language, spec.query) };
        loaded.set(spec.grammar, entry);
    }
    return entry;
}

async function walk(root: string, rel: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
        const path = rel ? posix.join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) out.push(...(await walk(root, path)));
        } else if (entry.isFile()) {
            out.push(path);
        }
    }
    return out;
}

async function listFiles(root: string): Promise<string[]> {
    try {
        const { stdout } = await execFileAsync(
            "git",
            ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            { cwd: root, maxBuffer: 256 * 1024 * 1024, windowsHide: true }
        );
        return stdout.split("\0").filter(Boolean);
    } catch {
        return walk(root, "");
    }
}

function resolveImport(grammar: string, rel: string, raw: string, files: Set<string>, byStem: Map<string, string[]>): string | undefined {
    const dir = posix.dirname(rel);
    const pick = (candidates: string[]) => candidates.map((c) => posix.normalize(c)).find((c) => files.has(c));

    if (grammar === "javascript" || grammar === "typescript" || grammar === "tsx") {
        if (!raw.startsWith(".") && !raw.startsWith("@/")) return undefined;
        const base = raw.startsWith("@/") ? `src/${raw.slice(2)}` : posix.join(dir, raw);
        const stripped = base.match(/^(.*)\.[mc]?jsx?$/)?.[1];
        return pick([
            base,
            ...JS_EXTS.map((e) => base + e),
            ...JS_EXTS.map((e) => `${base}/index${e}`),
            ...(stripped ? JS_EXTS.map((e) => stripped + e) : [])
        ]);
    }
    if (grammar === "dart") {
        const spec = raw.slice(1, -1);
        if (spec.startsWith("dart:")) return undefined;
        if (spec.startsWith("package:")) return pick([`lib/${spec.slice(spec.indexOf("/") + 1)}`]);
        return pick([posix.join(dir, spec)]);
    }
    if (grammar === "python") {
        const dots = raw.match(/^\.+/)?.[0].length ?? 0;
        const mod = raw.slice(dots).replace(/\./g, "/");
        const bases = dots
            ? [posix.join(dir, ...Array(dots - 1).fill(".."), mod)]
            : [mod, `src/${mod}`, posix.join(dir, mod)];
        return pick(bases.flatMap((b) => [`${b}.py`, `${b}/__init__.py`]));
    }
    if (grammar === "c" || grammar === "cpp") return pick([posix.join(dir, raw)]);
    if (grammar === "ruby") return pick([posix.join(dir, `${raw}.rb`)]);
    if (grammar === "java" || grammar === "kotlin") {
        const path = raw.replace(/\./g, "/");
        return byStem.get(raw.split(".").pop() ?? "")?.find((f) => {
            const noExt = f.slice(0, -extname(f).length);
            return noExt === path || noExt.endsWith(`/${path}`);
        });
    }
    return undefined;
}

export async function extractCodeGraph(root: string): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
    const files: string[] = [];
    for (const rel of await listFiles(root)) {
        if (!LANGUAGES[extname(rel).toLowerCase()]) continue;
        try {
            if ((await stat(join(root, rel))).size <= MAX_FILE_BYTES) files.push(rel);
        } catch {
            continue;
        }
    }

    const fileSet = new Set(files);
    const byStem = new Map<string, string[]>();
    for (const f of files) {
        if (!JVM_EXTS.includes(extname(f))) continue;
        const stem = posix.basename(f, extname(f));
        byStem.set(stem, [...(byStem.get(stem) ?? []), f]);
    }

    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const calls: PendingCall[] = [];
    const imports = new Map<string, Set<string>>();
    const namespaces = new Map<string, Map<string, string>>();
    const nestedIn = new Map<string, string>();
    const baseNames = new Map<string, Set<string>>();
    const heritage: { file: string; cls: string; base: string }[] = [];
    const classIds = new Set<string>();
    const repoNames = new Set([...fileSet].flatMap((f) => [...f.split("/").slice(0, -1), posix.basename(f, extname(f))]));
    const defsByFile = new Map<string, Map<string, string[]>>();
    const defsGlobal = new Map<string, Set<string>>();
    const methods = new Set<string>();
    const fieldTypes = new Map<string, string | null>();
    const moduleTypes = new Map<string, Map<string, string | null>>();
    const returnTypes = new Map<string, string>();
    const setType = (map: Map<string, string | null>, key: string, type: string) => {
        const known = map.get(key);
        map.set(key, known === undefined || known === type ? type : null);
    };
    parserReady ??= Parser.init();
    await parserReady;
    const parser = new Parser();

    for (const rel of files) {
        const spec = LANGUAGES[extname(rel).toLowerCase()];
        const { language, query } = await load(spec);
        let source: string;
        try {
            source = await readFile(join(root, rel), "utf-8");
        } catch {
            continue;
        }
        parser.setLanguage(language);
        const tree = parser.parse(source);
        if (!tree) continue;

        nodes.push({ id: rel, label: posix.basename(rel), source_file: rel, source_location: "L1" });

        const scopes: Scope[] = [];
        const seen = new Set<number>();
        const fileImports = new Set<string>();
        const fileCalls = new Map<number, { node: Node; name: string; member: boolean; receiver?: string }>();
        const declTypes = new Map<string, string | null>();
        const decls: { name: string; type: string; pos: number }[] = [];
        const fields: { name: string; type?: string; from?: string; pos: number }[] = [];
        const rets: { type: string; pos: number }[] = [];
        const callDecls = new Map<string, string | null>();
        const fileNs = new Map<string, string>();
        const params: { name: string; pos: number }[] = [];
        const externals = new Set<string>();

        for (const match of query.matches(tree.rootNode)) {
            const cap = new Map(match.captures.map((c) => [c.name, c.node]));
            const declNode = cap.get("decl.name");
            const declType = cap.get("decl.type")?.text;
            if (declNode && declType) {
                setType(declTypes, declNode.text, declType);
                decls.push({ name: declNode.text, type: declType, pos: declNode.startIndex });
                continue;
            }
            const retNode = cap.get("ret.name");
            const retType = cap.get("ret.type")?.text;
            if (retNode && retType) {
                rets.push({ type: retType, pos: retNode.startIndex });
                continue;
            }
            const dcallNode = cap.get("dcall.name");
            const dcallFn = cap.get("dcall.fn")?.text;
            if (dcallNode && dcallFn) {
                setType(callDecls, dcallNode.text, dcallFn);
                continue;
            }
            const fieldNode = cap.get("field.name");
            if (fieldNode) {
                fields.push({ name: fieldNode.text, type: cap.get("field.type")?.text, from: cap.get("field.from")?.text, pos: fieldNode.startIndex });
                continue;
            }
            const baseClass = cap.get("base.class")?.text;
            const baseName = cap.get("base.name")?.text;
            if (baseClass && baseName) {
                baseNames.set(baseClass, (baseNames.get(baseClass) ?? new Set()).add(baseName));
                heritage.push({ file: rel, cls: baseClass, base: baseName });
                continue;
            }
            const paramNode = cap.get("param");
            if (paramNode) {
                params.push({ name: paramNode.text, pos: paramNode.startIndex });
                continue;
            }
            const extNode = cap.get("ext.name");
            if (extNode) {
                const from = cap.get("ext.from")?.text ?? "";
                const joined = from.endsWith(".") ? from + extNode.text : `${from}.${extNode.text}`;
                const local = resolveImport(spec.grammar, rel, from, fileSet, byStem) ?? (spec.grammar === "python" ? resolveImport(spec.grammar, rel, joined, fileSet, byStem) : undefined);
                const top = from.split(/[./]/)[0];
                if (!local && !from.startsWith(".") && !repoNames.has(top)) externals.add(extNode.text);
                continue;
            }
            const nsNode = cap.get("ns.name");
            if (nsNode) {
                const from = cap.get("ns.from")?.text;
                const raw = from === undefined ? cap.get("source")?.text ?? "" : from.endsWith(".") ? from + nsNode.text : `${from}.${nsNode.text}`;
                const target = resolveImport(spec.grammar, rel, raw, fileSet, byStem);
                if (target && target !== rel) {
                    fileNs.set(nsNode.text, target);
                    fileImports.add(target);
                }
                continue;
            }
            const name = cap.get("name")?.text;
            const sourceNode = cap.get("source");
            if (sourceNode) {
                const target = resolveImport(spec.grammar, rel, sourceNode.text, fileSet, byStem);
                if (target && target !== rel) fileImports.add(target);
                continue;
            }
            if (!name) continue;
            const callNode = cap.get("call") ?? cap.get("call.member");
            if (callNode) {
                const receiver = cap.get("receiver")?.text;
                if (!fileCalls.has(callNode.id) || receiver) fileCalls.set(callNode.id, { node: callNode, name, member: cap.has("call.member"), receiver });
                continue;
            }
            const defCapture = match.captures.find((c) => c.name.startsWith("definition.") || c.name === "container");
            if (!defCapture || seen.has(defCapture.node.id)) continue;
            seen.add(defCapture.node.id);
            const node = defCapture.node;
            scopes.push({
                kind: defCapture.name === "container" ? "container" : defCapture.name.slice("definition.".length),
                name,
                scope: cap.get("scope")?.text,
                node,
                start: node.startIndex,
                end: node.endIndex,
                qualified: "",
                id: ""
            });
        }

        scopes.sort((a, b) => a.start - b.start || b.end - a.end);
        const parents = new Map<Scope, Scope | undefined>();
        const stack: Scope[] = [];
        for (const s of scopes) {
            while (stack.length && stack[stack.length - 1].end < s.end) stack.pop();
            const parent = stack[stack.length - 1];
            parents.set(s, parent);
            s.qualified = s.scope ? `${s.scope}.${s.name}` : parent ? `${parent.qualified}.${s.name}` : s.name;
            s.id = `${rel}::${s.qualified}`;
            if ((s.kind === "function" || s.kind === "method") && (s.scope || (parent && CLASS_KINDS.has(parent.kind)))) {
                s.kind = "method";
            }
            stack.push(s);
        }

        const innermost = (pos: number) => {
            let found: Scope | undefined;
            for (const s of scopes) if (s.start <= pos && pos < s.end && (!found || s.start >= found.start)) found = s;
            return found;
        };
        const fileTypes = new Map<string, string | null>();
        for (const d of decls) {
            const owner = innermost(d.pos);
            if (!owner) setType(fileTypes, d.name, d.type);
            else if (CLASS_KINDS.has(owner.kind)) setType(fieldTypes, `${owner.name}.${d.name}`, d.type);
        }
        moduleTypes.set(rel, fileTypes);
        for (const r of rets) {
            const def = innermost(r.pos);
            if (def) returnTypes.set(def.id, r.type);
        }
        for (const f of fields) {
            let owner = innermost(f.pos);
            while (owner && !CLASS_KINDS.has(owner.kind)) owner = parents.get(owner);
            const type = f.type ?? (f.from ? declTypes.get(f.from) ?? undefined : undefined);
            if (owner && type) setType(fieldTypes, `${owner.name}.${f.name}`, type);
        }

        const defs = scopes.filter((s) => s.kind !== "container");
        const ids = new Set<string>();
        const local = new Map<string, string[]>();
        for (const s of defs) {
            if (ids.has(s.id)) continue;
            ids.add(s.id);
            const callable = s.kind === "function" || s.kind === "method";
            nodes.push({
                id: s.id,
                label: callable ? `${s.kind === "method" ? "." : ""}${s.name}()` : s.name,
                source_file: rel,
                source_location: `L${s.node.startPosition.row + 1}`
            });
            local.set(s.name, [...(local.get(s.name) ?? []), s.id]);
            if (s.kind === "method") methods.add(s.id);
            if (CLASS_KINDS.has(s.kind)) classIds.add(s.id);
            const parent = parents.get(s);
            if (parent && (parent.kind === "function" || parent.kind === "method")) nestedIn.set(s.id, parent.id);
            defsGlobal.set(s.name, (defsGlobal.get(s.name) ?? new Set()).add(s.id));
        }
        for (const s of defs) {
            const parent = parents.get(s);
            const owner = s.scope ? `${rel}::${s.scope}` : parent?.id;
            edges.push({ source: owner && ids.has(owner) ? owner : rel, target: s.id, relation: "contains" });
        }

        for (const call of fileCalls.values()) {
            const pos = call.node.startIndex;
            let caller: Scope | undefined;
            for (const s of defs) {
                if (s.start <= pos && pos < s.end && (!caller || s.start >= caller.start)) caller = s;
            }
            const declared = call.receiver ? declTypes.get(call.receiver) ?? undefined : undefined;
            const asType = declared ? undefined : call.receiver?.match(/^(?:new\s+)?([A-Z]\w*)(?:\([^()]*\))?$/)?.[1];
            const parts = call.receiver?.replace(/[!?]/g, "").split(".") ?? [];
            let cls = caller;
            while (cls && !CLASS_KINDS.has(cls.kind)) cls = parents.get(cls);
            const sup = !!call.receiver && /^super(\(.*\))?$/.test(call.receiver);
            const self = sup || (parts.length === 1 && SELF_RECEIVERS.has(parts[0]));
            const head = parts.length > 1 && parts.every((p) => /^\w+$/.test(p))
                ? SELF_RECEIVERS.has(parts[0]) ? cls?.name : declTypes.get(parts[0]) ?? undefined
                : undefined;
            calls.push({
                file: rel,
                from: caller?.id ?? rel,
                name: call.name,
                member: call.member,
                type: self ? cls?.name : head ?? declared ?? asType,
                path: head ? parts.slice(1) : [],
                exact: self || (!head && !!asType),
                receiver: !call.receiver ? "none" : sup ? "other" : self ? "self" : "other",
                sup,
                recv: parts.length && parts.every((p) => /^\w+$/.test(p)) && !self && !head && !declared && !asType ? parts.join(".") : undefined,
                retOf: declared || asType || head || self || !call.receiver ? undefined : callee(call.receiver) ?? callDecls.get(call.receiver) ?? undefined,
                shadowed: !call.receiver && (externals.has(call.name) || params.some((p) => {
                    const fn = innermost(p.pos);
                    return p.name === call.name && !!fn && fn.start <= pos && pos < fn.end;
                })),
                site: `${call.receiver ? `${call.receiver.replace(/\s+/g, " ").slice(0, 40)}.` : ""}${call.name} L${call.node.startPosition.row + 1}`
            });
        }

        for (const target of fileImports) edges.push({ source: rel, target, relation: "imports" });
        imports.set(rel, fileImports);
        namespaces.set(rel, fileNs);
        defsByFile.set(rel, local);
        tree.delete();
    }
    parser.delete();

    const lineage = (type: string) => {
        const out: string[] = [];
        const queue = [type];
        while (queue.length) {
            const t = queue.shift()!;
            if (out.includes(t)) continue;
            out.push(t);
            queue.push(...(baseNames.get(t) ?? []));
        }
        return out;
    };
    const owner = (id: string) => id.split("::")[1].split(".").slice(-2, -1)[0];
    for (const h of heritage) {
        const cls = (defsByFile.get(h.file)?.get(h.cls) ?? []).filter((id) => classIds.has(id));
        const local = (defsByFile.get(h.file)?.get(h.base) ?? []).filter((id) => classIds.has(id));
        const near = [...(imports.get(h.file) ?? [])].flatMap((f) => defsByFile.get(f)?.get(h.base) ?? []).filter((id) => classIds.has(id));
        const all = [...(defsGlobal.get(h.base) ?? [])].filter((id) => classIds.has(id));
        const base = local.length === 1 ? local[0] : !local.length && near.length === 1 ? near[0] : !local.length && !near.length && all.length === 1 ? all[0] : undefined;
        if (cls.length === 1 && base) edges.push({ source: cls[0], target: base, relation: "extends" });
    }
    for (const id of methods) {
        const name = id.split(".").pop()!;
        const cls = owner(id);
        if (!cls || !baseNames.has(cls)) continue;
        for (const t of lineage(cls).slice(1)) {
            const over = [...(defsGlobal.get(name) ?? [])].filter((m) => methods.has(m) && owner(m) === t);
            if (!over.length) continue;
            if (over.length === 1) edges.push({ source: id, target: over[0], relation: "overrides" });
            break;
        }
    }

    const resolveCall = (call: PendingCall) => {
        const pick = (ids: string[]) => {
            if (ids.length === 1) return ids[0];
            const plain = call.member ? [] : ids.filter((id) => !methods.has(id));
            return plain.length === 1 ? plain[0] : undefined;
        };
        if (call.shadowed) return;
        const notSelf = (ids: Iterable<string>) => {
            const visible = [...ids].filter((id) => {
                const p = nestedIn.get(id);
                return id !== call.from && (!p || call.from === p || call.from.startsWith(`${p}.`));
            });
            const inner = visible.filter((id) => nestedIn.has(id));
            return inner.length ? inner : visible;
        };
        const same = notSelf(defsByFile.get(call.file)?.get(call.name) ?? []);
        const imported = notSelf([...(imports.get(call.file) ?? [])].flatMap((f) => defsByFile.get(f)?.get(call.name) ?? []));
        const nsFile = call.recv ? namespaces.get(call.file)?.get(call.recv) : undefined;
        if (nsFile) {
            const ids = notSelf(defsByFile.get(nsFile)?.get(call.name) ?? []).filter((id) => !methods.has(id));
            if (ids.length === 1) edges.push({ source: call.from, target: ids[0], relation: "calls", confidence: "EXTRACTED" });
            return;
        }
        const importedTypes = call.recv ? new Set([...(imports.get(call.file) ?? [])].map((f) => moduleTypes.get(f)?.get(call.recv!)).filter((t) => t !== undefined)) : new Set<string | null>();
        let type = call.type ?? (importedTypes.size === 1 ? [...importedTypes][0] ?? undefined : undefined);
        if (!type && call.retOf) {
            const fn = (ids: string[]) => ids.filter((id) => !methods.has(id));
            const local = fn(defsByFile.get(call.file)?.get(call.retOf) ?? []);
            const near = fn([...(imports.get(call.file) ?? [])].flatMap((f) => defsByFile.get(f)?.get(call.retOf!) ?? []));
            const id = local.length === 1 ? local[0] : !local.length && near.length === 1 ? near[0] : undefined;
            type = id ? returnTypes.get(id) : undefined;
        }
        for (const field of call.path) type = type ? fieldTypes.get(`${type}.${field}`) ?? undefined : undefined;
        if (type) {
            let target: string | undefined;
            for (const t of lineage(type).slice(call.sup ? 1 : 0)) {
                const typed = notSelf(defsGlobal.get(call.name) ?? []).filter((id) => owner(id) === t);
                const near = typed.filter((id) => [call.file, ...(imports.get(call.file) ?? [])].includes(id.split("::")[0]));
                target = typed.length === 1 ? typed[0] : near.length === 1 ? near[0] : undefined;
                if (typed.length) break;
            }
            if (target) edges.push({ source: call.from, target, relation: "calls", confidence: call.exact ? "EXTRACTED" : "INFERRED" });
            if (target || call.receiver !== "self") return;
        }
        if (call.receiver === "other") return;
        const global = notSelf(defsGlobal.get(call.name) ?? []).filter((id) => (call.member ? !owner(id) : !methods.has(id)));
        const target = same.length ? pick(same) : imported.length ? pick(imported) : pick(global);
        const confidence = same.length || imported.length ? "EXTRACTED" : "INFERRED";
        if (target) edges.push({ source: call.from, target, relation: "calls", confidence });
    };

    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const call of calls) {
        const before = edges.length;
        resolveCall(call);
        const node = byId.get(call.from);
        const known = [...(defsGlobal.get(call.name) ?? [])].some((id) => id !== call.from && (!call.member || methods.has(id) || !!namespaces.get(call.file)?.has(call.recv ?? "")));
        if (edges.length > before || call.shadowed || !known || !node) continue;
        node.unresolved ??= [];
        if (node.unresolved.length < 20 && !node.unresolved.includes(call.site)) node.unresolved.push(call.site);
    }

    return { nodes, edges };
}
