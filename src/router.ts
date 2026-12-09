export type Intent = "current" | "history" | "ordering" | "count";

export interface Route {
    from?: string;
    to?: string;
    intent: Intent;
    entities: string[];
}

const DAY = 86_400_000;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };

const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const iso = (d: Date) => d.toISOString();

function window(text: string, now: Date): { from: Date; to?: Date } | null {
    const today = startOfDay(now);
    if (/\btoday\b/.test(text)) return { from: today };
    if (/\byesterday\b/.test(text)) return { from: new Date(+today - DAY), to: today };
    let m = text.match(/\b(?:last|past|previous)\s+(\d+)\s+(day|week|month|year)s?\b/);
    if (m) return { from: new Date(+today - Number(m[1]) * UNIT_DAYS[m[2]] * DAY) };
    m = text.match(/\b(this|last)\s+(week|month|year)\b/);
    if (m) {
        const back = m[1] === "last" ? 1 : 0;
        if (m[2] === "week") {
            const monday = new Date(+today - ((today.getUTCDay() + 6) % 7) * DAY);
            const from = new Date(+monday - back * 7 * DAY);
            return back ? { from, to: monday } : { from };
        }
        if (m[2] === "month") {
            const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1));
            return back ? { from, to: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)) } : { from };
        }
        const from = new Date(Date.UTC(today.getUTCFullYear() - back, 0, 1));
        return back ? { from, to: new Date(Date.UTC(today.getUTCFullYear(), 0, 1)) } : { from };
    }
    m = text.match(/\b(?:on|since)\s+(\d{4}-\d{2}-\d{2})\b/);
    if (m) {
        const day = new Date(`${m[1]}T00:00:00.000Z`);
        if (!Number.isNaN(+day)) return text.includes(`since ${m[1]}`) ? { from: day } : { from: day, to: new Date(+day + DAY) };
    }
    m = text.match(new RegExp(`\\b(?:in|during|since)\\s+(${MONTHS.join("|")})(?:\\s+(\\d{4}))?\\b`));
    if (m) {
        const month = MONTHS.indexOf(m[1]);
        const year = m[2] ? Number(m[2]) : (month <= today.getUTCMonth() ? today.getUTCFullYear() : today.getUTCFullYear() - 1);
        const from = new Date(Date.UTC(year, month, 1));
        return /\bsince\b/.test(m[0]) ? { from } : { from, to: new Date(Date.UTC(year, month + 1, 1)) };
    }
    m = text.match(/\b(?:in|during)\s+((?:19|20)\d{2})\b/);
    if (m) return { from: new Date(Date.UTC(Number(m[1]), 0, 1)), to: new Date(Date.UTC(Number(m[1]) + 1, 0, 1)) };
    return null;
}

function intent(text: string): Intent {
    if (/\b(how many|how often|number of|count)\b/.test(text)) return "count";
    if (/\b(first|earliest|latest|in what order|which came|before or after)\b/.test(text)) return "ordering";
    if (/\b(history|previously|used to|changed|over time|originally|at first)\b/.test(text)) return "history";
    return "current";
}

function entities(query: string): string[] {
    const found = [
        ...[...query.matchAll(/["'`]([^"'`]{2,80})["'`]/g)].map(m => m[1]),
        ...(query.match(/[\w.-]*[\\/][\w./\\-]+|\b\w+\.(?:ts|js|cjs|mjs|py|md|json|sql|ya?ml|java|dart|go|rs|cs)\b|\b[A-Za-z]+-\d[\w.]*\b|\b[a-z]+[A-Z]\w*\b|\b[A-Z][a-z]+[A-Z]\w*\b|\b\w+_\w+\b/g) ?? [])
    ];
    return [...new Set(found)];
}

export function route(query: string, now: Date = new Date()): Route {
    const text = query.toLowerCase();
    const span = window(text, now);
    return {
        ...(span ? { from: iso(span.from), ...(span.to ? { to: iso(span.to) } : {}) } : {}),
        intent: intent(text),
        entities: entities(query)
    };
}
