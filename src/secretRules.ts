import vm from "node:vm";
import { parse } from "smol-toml";
import { GITLEAKS_ALLOWLISTS, GITLEAKS_RULES } from "./gitleaksRules.js";

export type Allowlist = { description?: string; condition?: string; regexTarget?: string; regexes?: string[]; stopwords?: string[]; paths?: string[]; targetRules?: string[] };
export type SecretRule = { id: string; description?: string; regex: string; entropy?: number; keywords?: string[]; secretGroup?: number; allowlists?: Allowlist[] };

type Allow = { only: string[]; all: boolean; target: string; regexes: RegExp[]; stopwords: string[]; paths: boolean };
type Compiled = { rule: SecretRule; keywords: string[]; regex: RegExp; allow: Allow[] };

const SCAN_LIMIT_MS = 2000;
const CHECK_LIMIT_MS = 300;
// pREST takes the rule in the URL
const MAX_RULE_CHARS = 6000;
export const MAX_CUSTOM_RULES = 500;
export const MAX_RULE_FILE_CHARS = 1_000_000;
export const SCAN_TIMEOUT = "Content could not be checked for secrets in time; not stored. Split it into smaller entries.";

const POSIX: Record<string, string> = {
    alnum: "0-9A-Za-z", alpha: "A-Za-z", ascii: "\\x00-\\x7f", blank: "\\t ", cntrl: "\\x00-\\x1f\\x7f", digit: "0-9", graph: "!-~",
    lower: "a-z", print: " -~", punct: "!-\\/:-@\\[-`{-~", space: "\\s", upper: "A-Z", word: "\\w", xdigit: "0-9A-Fa-f"
};
const CONTROL: Record<string, number> = { a: 7, f: 12, n: 10, r: 13, t: 9, v: 11 };

const swapCase = (code: number): number => /[A-Za-z]/.test(String.fromCharCode(code)) ? code ^ 32 : code;

function escapeChar(code: number): string {
    const char = String.fromCharCode(code);
    return /\w/.test(char) ? char : `\\u${code.toString(16).padStart(4, "0")}`;
}

/** Turns a Go (RE2) pattern, as gitleaks writes them, into a JavaScript one. Letter case is spelled out because Node 22 has no inline flags. */
export function goRegex(source: string): RegExp {
    let out = "";
    let at = 0;
    let flags = { i: false, m: false, s: false };
    const outer: Array<typeof flags> = [];

    const escaped = (): number | string => {
        const char = source[at++];
        if (char === undefined) throw new Error("pattern ends with a backslash");
        if (char === "x") {
            const hex = /^(?:\{([0-9A-Fa-f]{1,6})\}|([0-9A-Fa-f]{2}))/.exec(source.slice(at));
            const code = hex ? parseInt(hex[1] ?? hex[2], 16) : NaN;
            if (!hex || code > 0xffff) throw new Error("bad \\x escape");
            at += hex[0].length;
            return code;
        }
        if (CONTROL[char] !== undefined) return CONTROL[char];
        if (/[dDsSwW]/.test(char)) return `\\${char}`;
        if (/[0-9A-Za-z]/.test(char)) throw new Error(`\\${char} is not supported`);
        return char.charCodeAt(0);
    };

    const charClass = (): string => {
        let body = "";
        if (source[at] === "^") { body = "^"; at++; }
        for (let first = true; first || source[at] !== "]"; first = false) {
            if (at >= source.length) throw new Error("missing ]");
            const posix = /^\[:(\w+):\]/.exec(source.slice(at));
            if (posix) {
                const set = POSIX[flags.i && /^(lower|upper)$/.test(posix[1]) ? "alpha" : posix[1]];
                if (!set) throw new Error(`unknown class ${posix[0]}`);
                body += set;
                at += posix[0].length;
                continue;
            }
            const next = () => source[at] === "\\" ? (at++, escaped()) : source.charCodeAt(at++);
            const from = next();
            if (typeof from === "string") { body += from; continue; }
            let to = from;
            if (source[at] === "-" && at + 1 < source.length && source[at + 1] !== "]") {
                at++;
                const end = next();
                if (typeof end === "string" || end < from) throw new Error("bad range in [ ]");
                to = end;
            }
            body += from === to ? escapeChar(from) : `${escapeChar(from)}-${escapeChar(to)}`;
            if (flags.i) for (let code = Math.max(from, 65); code <= Math.min(to, 122); code++) if (swapCase(code) !== code) body += escapeChar(swapCase(code));
        }
        at++;
        return `[${body}]`;
    };

    const literal = (code: number) => flags.i && swapCase(code) !== code ? `[${escapeChar(code)}${escapeChar(swapCase(code))}]` : escapeChar(code);

    while (at < source.length) {
        const char = source[at++];
        if (char === "\\") {
            if (/[bB]/.test(source[at] ?? "")) out += `\\${source[at++]}`;
            else if (source[at] === "A") { out += "^"; at++; }
            else if (source[at] === "z") { out += "$"; at++; }
            else {
                const value = escaped();
                out += typeof value === "string" ? value : literal(value);
            }
        } else if (char === "[") out += charClass();
        else if (char === "(") {
            const named = /^\?P?<\w+>/.exec(source.slice(at));
            const inline = /^\?([ims]*)(?:-([ims]+))?([:)])/.exec(source.slice(at));
            if (source[at] === "?" && !named && !inline) throw new Error(`(${source.slice(at, at + 3)} is not supported`);
            const before = { ...flags };
            if (inline) {
                for (const flag of inline[1]) flags[flag as "i"] = true;
                for (const flag of inline[2] ?? "") flags[flag as "i"] = false;
            }
            at += (named ?? inline)?.[0].length ?? 0;
            if (inline?.[3] === ")") continue;
            outer.push(before);
            out += inline ? "(?:" : "(";
        } else if (char === ")") {
            const before = outer.pop();
            if (!before) throw new Error("unmatched )");
            flags = before;
            out += ")";
        } else if (char === ".") out += flags.s ? "[^]" : "[^\\n]";
        else if (char === "^") out += flags.m ? "(?<![^\\n])" : "^";
        else if (char === "$") out += flags.m ? "(?![^\\n])" : "$";
        else if (/[|?*+{}]/.test(char)) out += char;
        else if (/\d/.test(char)) out += char;
        else if (char === "," && /\{\d+$/.test(out)) out += char;
        else out += literal(char.charCodeAt(0));
    }
    return new RegExp(out, "g");
}

const compileAllow = (list: Allowlist[] = []): Allow[] => list.map(a => ({
    only: a.targetRules ?? [],
    all: a.condition?.toUpperCase() === "AND" || a.condition === "&&",
    target: a.regexTarget ?? "secret",
    regexes: (a.regexes ?? []).map(goRegex),
    stopwords: (a.stopwords ?? []).map(w => w.toLowerCase()),
    paths: Boolean(a.paths?.length)
}));

const compile = (rule: SecretRule): Compiled => ({
    rule, keywords: (rule.keywords ?? []).map(k => k.toLowerCase()), regex: goRegex(rule.regex), allow: compileAllow(rule.allowlists)
});

let builtIn: Compiled[] | undefined;
let globalAllow: Allow[] = [];
let custom: Compiled[] = [];
let running = "";

function loadBuiltIn(): Compiled[] {
    if (!builtIn) {
        globalAllow = compileAllow(GITLEAKS_ALLOWLISTS);
        builtIn = GITLEAKS_RULES.map(compile);
    }
    return builtIn;
}

function entropy(text: string): number {
    const counts = new Map<string, number>();
    for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
    return -[...counts.values()].reduce((sum, n) => sum + n / text.length * Math.log2(n / text.length), 0);
}

function allowed(a: Allow, secret: string, match: string, line: () => string): boolean {
    const checks: boolean[] = [];
    // memory text has no file path, so a path condition never holds
    if (a.paths) checks.push(false);
    if (a.regexes.length) {
        const target = a.target === "match" ? match : a.target === "line" ? line() : secret;
        checks.push(a.regexes.some(r => target.search(r) >= 0));
    }
    if (a.stopwords.length) checks.push(a.stopwords.some(w => secret.toLowerCase().includes(w)));
    return checks.length > 0 && (a.all ? checks.every(Boolean) : checks.some(Boolean));
}

function matches({ rule, regex, allow }: Compiled, text: string): boolean {
    for (const m of text.matchAll(regex)) {
        const secret = (rule.secretGroup ? m[rule.secretGroup] : m.slice(1).find(Boolean)) || m[0];
        if (rule.entropy && entropy(secret) <= rule.entropy) continue;
        const line = () => {
            const end = text.indexOf("\n", m.index + m[0].length);
            return text.slice(text.lastIndexOf("\n", m.index - 1) + 1, end < 0 ? undefined : end);
        };
        const lists = [...globalAllow.filter(a => !a.only.length || a.only.includes(rule.id)), ...allow];
        if (!lists.some(a => allowed(a, secret, m[0], line))) return true;
    }
    return false;
}

const sandbox = vm.createContext({ run: undefined as unknown });
const script = new vm.Script("run()");

/** The vm timeout is the only way to stop a regex that is already running. */
function limited<T>(run: () => T, timeout: number): T | "timeout" {
    sandbox.run = run;
    try {
        return script.runInContext(sandbox, { timeout });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return "timeout";
        throw error;
    }
}

export function findSecret(text: string): string | undefined {
    const rules = [...loadBuiltIn(), ...custom];
    const lower = text.toLowerCase();
    const found = limited(() => rules.find(r => {
        running = r.rule.id;
        return (!r.keywords.length || r.keywords.some(k => lower.includes(k))) && matches(r, text);
    })?.rule.id ?? "", SCAN_LIMIT_MS);
    if (found === "timeout") {
        console.error(`Secret scan stopped after ${SCAN_LIMIT_MS} ms in rule ${running}, text of ${text.length} characters`);
        throw new Error(SCAN_TIMEOUT);
    }
    return found || undefined;
}

export function setCustomRules(rules: SecretRule[]): void {
    custom = rules.flatMap(rule => {
        try {
            return [compile(rule)];
        } catch (error) {
            console.error(`Secret rule ${rule.id} skipped: ${(error as Error).message}`);
            return [];
        }
    });
}

export const customRules = (): SecretRule[] => custom.map(c => c.rule);
export const isBuiltInRule = (id: string): boolean => GITLEAKS_RULES.some(r => r.id === id);
export const builtInRuleCount = GITLEAKS_RULES.length;

const ORDINARY = [
    "",
    "Fixed the login test and updated the README.",
    "Decision (2026-12-25): use PostgreSQL 18 with pgvector for memory search; see docs/plan.md:42 and https://example.com/docs.",
    '{"status":"done","count":3,"commit":"eaf86cb"}'
];

const strings = (value: unknown, what: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every(v => typeof v === "string")) throw new Error(`${what} must be a list of texts`);
    return value.length ? value : undefined;
};

/** Returns the rule with only the fields PAM uses, or throws the reason it can't be used. */
export function checkRule(raw: any): SecretRule {
    if (typeof raw?.id !== "string" || !/^[\w.-]{1,100}$/.test(raw.id)) throw new Error("the rule name may use letters, numbers, dot, dash and underscore, up to 100 characters");
    if (raw.path) throw new Error("it applies to file paths, and memory has none");
    if (raw.required?.length) throw new Error("it depends on other rules, which PAM does not support");
    if (raw.skipReport) throw new Error("it is marked skipReport");
    if (typeof raw.regex !== "string" || !raw.regex) throw new Error("it has no regex");
    if (raw.description !== undefined && typeof raw.description !== "string") throw new Error("description must be text");
    if (raw.entropy !== undefined && (typeof raw.entropy !== "number" || !(raw.entropy >= 0 && raw.entropy <= 8))) throw new Error("entropy must be a number from 0 to 8");
    if (raw.secretGroup !== undefined && (!Number.isInteger(raw.secretGroup) || raw.secretGroup < 0)) throw new Error("secretGroup must be a whole number");
    const lists = raw.allowlists ?? (raw.allowlist ? [raw.allowlist] : []);
    if (!Array.isArray(lists)) throw new Error("allowlists must be a list");
    const rule: SecretRule = {
        id: raw.id, description: raw.description || undefined, regex: raw.regex, entropy: raw.entropy || undefined,
        keywords: strings(raw.keywords, "keywords")?.filter(k => k.trim()), secretGroup: raw.secretGroup || undefined,
        allowlists: lists.length ? lists.map((a: any) => ({
            condition: typeof a?.condition === "string" ? a.condition : undefined, regexTarget: typeof a?.regexTarget === "string" ? a.regexTarget : undefined,
            regexes: strings(a?.regexes, "allowlist regexes"), stopwords: strings(a?.stopwords, "allowlist stopwords"), paths: strings(a?.paths, "allowlist paths")
        })) : undefined
    };
    if (encodeURIComponent(JSON.stringify(rule)).length > MAX_RULE_CHARS) throw new Error("the rule is too long");
    let ready: Compiled;
    try { ready = compile(rule); } catch (error) { throw new Error(`the regex can't be used: ${(error as Error).message}`); }
    const chars = [...new Set(rule.regex.replace(/[^0-9A-Za-z]/g, ""))].slice(0, 40);
    const probes = [...new Set([..."aA0 -=", ...chars])].map(c => `${c.repeat(2000)}\u0001`);
    const tested = limited(() => {
        if (ORDINARY.some(text => text.search(ready.regex) >= 0)) return "broad";
        for (const probe of probes) matches(ready, probe);
        return "ok";
    }, CHECK_LIMIT_MS);
    if (tested === "broad") throw new Error("it matches ordinary text, so PAM would refuse normal memories");
    if (tested === "timeout") throw new Error("the regex is too slow on long text");
    return rule;
}

export function parseRuleFile(text: string): { rules: any[]; ignoredAllowlist: boolean } {
    let data: any;
    try {
        data = text.trimStart().startsWith("{") ? JSON.parse(text) : parse(text);
    } catch (error) {
        throw new Error(`the file is not valid gitleaks TOML or JSON: ${(error as Error).message.split("\n")[0]}`);
    }
    if (!Array.isArray(data.rules) || !data.rules.length) throw new Error("the file has no [[rules]]");
    return { rules: data.rules, ignoredAllowlist: Boolean(data.allowlist || data.allowlists) };
}
