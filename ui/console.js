import qrcode from "./vendor/qrcode.mjs";

const $ = id => document.getElementById(id);
const FORMS = ["signin", "code", "change", "enrol", "recovery", "forgot", "lost-totp", "ask"];
const SETUP = ["change", "enrol", "home"];
const AUTH = "../api/auth/";
const PUBLIC = "api/console/public/";
let password = "";
let backupCodes = [];
let offerTotp = false;
let session = {};

class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

async function call(path, body) {
    const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
    if (!res.ok) throw new ApiError(res.status, data.message || data.reason || text || res.statusText);
    return data;
}

function show(name) {
    const home = name === "home";
    $("gate").hidden = home;
    $("home").hidden = !home;
    for (const f of FORMS) $(f).hidden = f !== name;
    const at = SETUP.indexOf(name === "recovery" ? "enrol" : name);
    $("steps").hidden = at < 0 || home;
    for (const li of $("steps").children) {
        const i = SETUP.indexOf(li.dataset.step);
        li.className = i < at ? "done" : i === at ? "current" : "";
        if (i === at) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
    }
    if (!home) $(name).querySelector("input")?.focus();
}

function fail(form, message, field) {
    form.querySelector(".error").textContent = message;
    for (const input of form.querySelectorAll("input")) input.removeAttribute("aria-invalid");
    if (field) { field.setAttribute("aria-invalid", "true"); field.focus(); }
}

async function enrol(optional = false) {
    document.querySelector("[data-action=skip-enrol]").hidden = !optional;
    const { totpURI, backupCodes: codes } = await call(AUTH + "two-factor/enable", { password });
    backupCodes = codes || [];
    const qr = qrcode(0, "M");
    qr.addData(totpURI);
    qr.make();
    $("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $("secret").textContent = new URL(totpURI).searchParams.get("secret").replace(/(.{4})/g, "$1 ").trim();
    $("otpauth").href = totpURI;
    show("enrol");
}

const ROLES = { r: "Read", rw: "Read and write", admin: "Admin" };
const RANK = ["r", "rw", "admin"];

async function loadHome(firstTime) {
    const me = await call("api/me");
    $("who").textContent = me.user;
    for (const el of document.querySelectorAll(".who-name")) el.textContent = me.user;
    document.querySelector(".account").setAttribute("aria-label", `${me.user}, account menu`);
    const initials = me.user.split(/[^A-Za-z0-9]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase();
    for (const el of document.querySelectorAll(".avatar")) el.textContent = initials;
    const all = me.projects.some(g => g.project === "*");
    $("stat-projects").textContent = all ? "All" : String(me.projects.length);
    const top = me.projects.reduce((best, g) => RANK.indexOf(g.role) > RANK.indexOf(best) ? g.role : best, "r");
    $("stat-role").textContent = me.projects.length ? ROLES[top] : "None";
    for (const el of document.querySelectorAll(".who-role")) el.textContent = $("stat-role").textContent;
    $("projects").replaceChildren(...me.projects.map(g => {
        const li = document.createElement("li");
        const name = document.createElement("span");
        const role = document.createElement("span");
        name.textContent = g.project === "*" ? "All projects" : g.project;
        role.className = "role";
        role.textContent = ROLES[g.role] ?? g.role;
        li.append(name, role);
        return li;
    }));
    if (!me.projects.length) {
        const li = document.createElement("li");
        li.className = "muted";
        li.textContent = "You have no project access yet. Ask your PAM admin to add you to a project.";
        $("projects").append(li);
    }
    document.body.classList.toggle("is-user", !session.admin);
    $("stat-2fa").textContent = session.totp ? "On" : "Off";
    $("stat-2fa-node").classList.toggle("on", Boolean(session.totp));
    $("ban-banner").hidden = !session.banned_until;
    if (session.banned_until) $("ban-text").textContent = `Hive reads are blocked until ${when(new Date(session.banned_until).toISOString())}. You can ask the admin to lift the ban.`;
    $("welcome").hidden = !firstTime;
    show("home");
    showPage();
    if (session.admin) { loadRequests().catch(() => {}); watchRequests(); }
    $("my-activity-error").textContent = "";
    call(ADMIN + "me/audit")
        .then(({ rows }) => $("my-activity").replaceChildren(...activityItems(rows, "Nothing yet. Flags, bans and changes to your account show up here.", true)))
        .catch(error => { $("my-activity-error").textContent = `Couldn't load your activity: ${error.message}`; });
}

async function route(firstTime = false) {
    const me = await call("api/console/me");
    if (me.user) {
        session = me;
        if (offerTotp && !me.totp && password) {
            offerTotp = false;
            return enrol(true);
        }
        return loadHome(firstTime);
    }
    const needsPassword = me.reason === "set a new password first" || me.reason === "enrol TOTP first";
    if (needsPassword && !password) {
        $("signin-note").hidden = false;
        return show("signin");
    }
    if (me.reason === "set a new password first") return show("change");
    if (me.reason === "enrol TOTP first") return enrol();
    if (me.reason === "access removed") {
        await call(AUTH + "sign-out", {}).catch(() => {});
        password = "";
        show("signin");
        return fail($("signin"), "Your access was removed. Use Ask the admin to request to be let back in.");
    }
    show("signin");
}

function submit(form, handler) {
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const button = form.querySelector("button[type=submit]");
        if (button.disabled) return;
        const label = button.textContent;
        fail(form, "");
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        button.textContent = button.dataset.busy;
        try {
            await handler();
        } catch (error) {
            fail(form, error.message || "Something went wrong. Try again.");
        } finally {
            button.disabled = false;
            button.removeAttribute("aria-busy");
            button.textContent = label;
        }
    });
}

function autoSubmit(input) {
    input.addEventListener("input", () => {
        input.value = input.value.replace(/\D/g, "").slice(0, 6);
        if (input.value.length === 6) input.form.requestSubmit();
    });
}

submit($("signin"), async () => {
    const username = $("username").value.trim();
    const pass = $("password").value;
    if (!username) return fail($("signin"), "Enter your user name.", $("username"));
    if (!pass) return fail($("signin"), "Enter your password.", $("password"));
    try {
        const res = await call(AUTH + "sign-in/username", { username, password: pass });
        password = pass;
        $("password").value = "";
        $("signin-note").hidden = true;
        if (res.twoFactorRedirect) return show("code");
        await route();
    } catch (error) {
        if (error.status === 401) return fail($("signin"), "That user name and password don't match. Check both and try again.", $("password"));
        throw error;
    }
});

submit($("code"), async () => {
    const input = $("totp");
    if (!/^\d{6}$/.test(input.value)) return fail($("code"), "Enter all 6 digits from your authenticator app.", input);
    try {
        await call(AUTH + "two-factor/verify-totp", { code: input.value });
    } catch (error) {
        input.value = "";
        if (error.status === 401) return fail($("code"), "That code didn't work. Codes change every 30 seconds, so enter the one showing now.", input);
        throw error;
    }
    input.value = "";
    password = "";
    await route();
});

const RULES = { length: p => p.length >= 12, upper: p => /[A-Z]/.test(p), number: p => /[0-9]/.test(p), special: p => /[^A-Za-z0-9]/.test(p) };

function checkRules() {
    const value = $("newpass").value;
    let all = true;
    for (const li of $("newpass-hint").children) {
        const met = RULES[li.dataset.rule](value);
        li.classList.toggle("met", met);
        li.firstElementChild.textContent = met ? "Done: " : "Missing: ";
        all &&= met;
    }
    if (all) $("newpass-hint").classList.remove("missed");
    return all;
}

function checkMatch() {
    const confirm = $("confirmpass").value;
    const li = $("confirm-hint").firstElementChild;
    const met = confirm !== "" && confirm === $("newpass").value;
    $("confirm-hint").hidden = confirm === "";
    li.classList.toggle("met", met);
    li.firstElementChild.textContent = met ? "Done: " : "Missing: ";
}

$("newpass").addEventListener("input", () => { checkRules(); checkMatch(); });
$("confirmpass").addEventListener("input", checkMatch);

submit($("change"), async () => {
    const next = $("newpass");
    const confirm = $("confirmpass");
    if (!checkRules()) {
        $("newpass-hint").classList.add("missed");
        return fail($("change"), "Your new password doesn't meet every rule in the list yet.", next);
    }
    if (next.value !== confirm.value) return fail($("change"), "The two passwords don't match. Type the same password in both boxes.", confirm);
    try {
        await call("api/console/password", { currentPassword: password, newPassword: next.value });
    } catch (error) {
        if (error.status === 401) {
            password = "";
            $("signin-note").hidden = false;
            return show("signin");
        }
        throw error;
    }
    password = next.value;
    next.value = "";
    confirm.value = "";
    checkMatch();
    offerTotp = true;
    await route();
});

submit($("forgot"), async () => {
    const user = $("forgot-user"), code = $("forgot-code"), pass = $("forgot-pass");
    if (!user.value.trim()) return fail($("forgot"), "Enter your user name.", user);
    if (!code.value.trim()) return fail($("forgot"), "Enter a code from your authenticator app or a recovery code.", code);
    if (!Object.values(RULES).every(rule => rule(pass.value))) return fail($("forgot"), "The new password needs 12 or more characters with an upper-case letter, a number and a symbol.", pass);
    await call(PUBLIC + "recover/password", { username: user.value.trim(), code: code.value.trim(), newPassword: pass.value });
    code.value = "";
    pass.value = "";
    $("username").value = user.value.trim();
    show("signin");
    fail($("signin"), "Password changed. Sign in with your new password.");
});

submit($("lost-totp"), async () => {
    const user = $("lost-user"), pass = $("lost-pass");
    if (!user.value.trim()) return fail($("lost-totp"), "Enter your user name.", user);
    if (!pass.value) return fail($("lost-totp"), "Enter your password.", pass);
    await call(PUBLIC + "recover/totp", { username: user.value.trim(), password: pass.value });
    pass.value = "";
    $("username").value = user.value.trim();
    show("signin");
    fail($("signin"), "Two-step sign-in is off. Sign in with your password.");
});

submit($("ask"), async () => {
    const user = $("ask-user");
    if (!user.value.trim()) return fail($("ask"), "Enter your user name.", user);
    await call(PUBLIC + "request", { username: user.value.trim(), kind: $("ask-kind").value, message: $("ask-message").value });
    $("ask-message").value = "";
    $("ask-sent").textContent = "Request sent. Your admin sees it in the PAM Console.";
});

submit($("enrol"), async () => {
    const input = $("enrolcode");
    if (!/^\d{6}$/.test(input.value)) return fail($("enrol"), "Enter all 6 digits from your authenticator app.", input);
    try {
        await call(AUTH + "two-factor/verify-totp", { code: input.value });
    } catch (error) {
        input.value = "";
        if (error.status === 401) return fail($("enrol"), "That code didn't work. Check the app shows PAM and enter the code showing now.", input);
        throw error;
    }
    input.value = "";
    password = "";
    if (!backupCodes.length) return route(true);
    $("codes").replaceChildren(...backupCodes.map(code => Object.assign(document.createElement("li"), { textContent: code })));
    show("recovery");
});

submit($("recovery"), async () => {
    backupCodes = [];
    $("codes").replaceChildren();
    await route(true);
});

autoSubmit($("totp"));
autoSubmit($("enrolcode"));

for (const button of document.querySelectorAll("[data-reveal]")) {
    button.addEventListener("click", () => {
        const input = $(button.dataset.reveal);
        const visible = input.type === "password";
        input.type = visible ? "text" : "password";
        button.title = visible ? "Hide password" : "Show password";
        button.setAttribute("aria-pressed", String(visible));
        input.focus();
    });
}

document.addEventListener("click", async event => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "copy") {
        await navigator.clipboard.writeText($("secret").textContent.replace(/\s/g, ""));
        event.target.textContent = "Copied";
        setTimeout(() => { event.target.textContent = "Copy"; }, 2000);
    }
    if (action === "copy-codes") {
        await navigator.clipboard.writeText(backupCodes.join("\n"));
        event.target.textContent = "Copied";
        setTimeout(() => { event.target.textContent = "Copy"; }, 2000);
    }
    if (action === "download-codes") {
        const url = URL.createObjectURL(new Blob([`PAM recovery codes for ${location.host}\nEach code works once.\n\n${backupCodes.join("\n")}\n`], { type: "text/plain" }));
        Object.assign(document.createElement("a"), { href: url, download: "pam-recovery-codes.txt" }).click();
        URL.revokeObjectURL(url);
    }
    if (action === "skip-enrol") {
        password = "";
        await route(true);
    }
    if (action === "show-forgot" || action === "show-lost-totp" || action === "show-ask") {
        const form = action.slice(5);
        const typed = $("username").value.trim() || $("forgot-user").value.trim() || $("lost-user").value.trim();
        for (const id of ["forgot-user", "lost-user", "ask-user"]) if (!$(id).value) $(id).value = typed;
        $("ask-sent").textContent = "";
        fail($(form), "");
        show(form);
    }
    if (action === "request-ban-lift") {
        const button = event.target.closest("button");
        $("ban-error").textContent = "";
        try {
            await call(ADMIN + "me/request", { message: $("ban-message").value });
            $("ban-message").value = "";
            button.textContent = "Request sent";
            button.disabled = true;
        } catch (error) {
            $("ban-error").textContent = error.message;
        }
    }
    if (action === "theme") {
        const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
        setTheme(theme);
        localStorage.setItem("pam-theme", theme);
    }
    if (action === "collapse") {
        const collapsed = !$("home").classList.contains("collapsed");
        setCollapsed(collapsed);
        localStorage.setItem("pam-sidebar", collapsed ? "collapsed" : "open");
    }
    if (action === "signout" || action === "restart") {
        if ($("account-menu").matches(":popover-open")) $("account-menu").hidePopover();
        await call(AUTH + "sign-out", {}).catch(() => {});
        password = "";
        show("signin");
    }
});

function setCollapsed(collapsed) {
    $("home").classList.toggle("collapsed", collapsed);
    const button = document.querySelector("[data-action=collapse]");
    const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", label);
    button.title = label;
}

setCollapsed(localStorage.getItem("pam-sidebar") === "collapsed");

function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const label = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
    for (const button of document.querySelectorAll("[data-action=theme]")) {
        button.setAttribute("aria-label", label);
        button.title = label;
    }
}

setTheme(localStorage.getItem("pam-theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));

const ADMIN = "api/console/admin/";
const PAGES = { overview: "Overview", memory: "Memory graph", code: "Code graph", requests: "Notifications", users: "Users", audit: "Audit log", settings: "Settings" };
const ADMIN_PAGES = new Set(["requests", "users", "audit"]);
const REQUEST_KINDS = { password: "Lost password", "ban-lift": "Lift ban", "un-kick": "Let back in", ban: "Ban placed", "wrong-ban": "Wrong ban report" };
const SECTION = { memory: "graph", code: "graph" };
const STANDING = { good: "Good", limited: "Limited", "very limited": "Very limited", "at risk": "At risk", stranger: "New" };
let users = [];
let projects = [];
let editing = null;

function el(tag, { dataset, ...props } = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    Object.assign(node.dataset, dataset);
    node.append(...children.filter(c => c !== null && c !== undefined));
    return node;
}

function when(iso) {
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function showPage() {
    const asked = location.hash.slice(1);
    const page = asked in PAGES && (session.admin || !ADMIN_PAGES.has(asked)) ? asked : "overview";
    for (const id of new Set(Object.keys(PAGES).map(k => SECTION[k] ?? k))) $("page-" + id).hidden = id !== (SECTION[page] ?? page);
    for (const link of document.querySelectorAll(".nav-item[data-page]")) {
        if (link.dataset.page === page) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    }
    $("page-title").textContent = PAGES[page];
    document.title = `${PAGES[page]} · PAM Console`;
    if (page === "users") loadUsers();
    if (page === "audit") loadAudit();
    if (page === "requests") loadRequests().catch(error => { $("requests-error").textContent = `Couldn't load notifications: ${error.message}`; });
    if (page === "settings") loadSettings();
    if (SECTION[page] === "graph") openGraph(page);
}

addEventListener("hashchange", () => { if (!$("home").hidden) showPage(); });

function grantChips(roles) {
    if (!roles.length) return el("span", { className: "muted", textContent: "No access" });
    return el("ul", { className: "chips" }, ...roles.map(g => el("li", { className: "chip" },
        el("span", { textContent: g.project === "*" ? "All projects" : g.project }),
        el("span", { className: "chip-role", textContent: ROLES[g.role] ?? g.role }))));
}

function standingCell(u) {
    if (u.kicked) return el("span", { className: "status" }, el("span", { className: "node off" }), "Kicked out");
    if (u.banned_until) return el("span", { className: "status" }, el("span", { className: "node warn" }), `Banned until ${when(u.banned_until)}`);
    const label = STANDING[u.standing] ?? u.standing;
    return el("span", { className: "status" }, el("span", { className: `node ${u.standing === "good" ? "on" : u.standing === "stranger" ? "" : "warn"}` }), `${label}`, el("span", { className: "muted", textContent: `karma ${u.karma}` }));
}

async function loadUsers() {
    $("users-error").textContent = "";
    try {
        [{ users }, { projects }] = await Promise.all([call(ADMIN + "users"), call(ADMIN + "projects")]);
    } catch (error) {
        $("users-error").textContent = `Couldn't load users: ${error.message}`;
        return;
    }
    const me = $("who").textContent;
    $("users").replaceChildren(...users.map(u => {
        const active = u.tokens.filter(t => !t.revoked_at).length;
        const self = u.name === me;
        return el("tr", {},
            el("th", { scope: "row" }, el("span", { className: "user-cell" }, el("b", { textContent: u.name }), el("span", { className: "muted", textContent: self ? "You" : `Added ${when(u.created_at)}` }), el("span", { className: "muted", textContent: u.email ?? "No email yet" }))),
            el("td", {}, grantChips(u.roles)),
            el("td", { className: active ? "" : "muted", textContent: active ? `${active} active key${active > 1 ? "s" : ""}` : "No active key" }),
            el("td", {}, standingCell(u)),
            el("td", { className: "cell-action" }, el("span", { className: "row-actions" },
                u.kicked ? null : el("button", { type: "button", className: "ghost bordered", textContent: "Standing", ariaLabel: `Standing of ${u.name}`, onclick: () => openStanding(u) }),
                self ? null : el("button", { type: "button", className: "ghost bordered", textContent: "Manage", ariaLabel: `Manage ${u.name}`, onclick: () => openUser(u) }))));
    }));
    if (!users.length) $("users").append(el("tr", {}, el("td", { colSpan: 5, className: "muted empty", textContent: "No users yet. Add one to give them an access key." })));
}

const TUNING = {
    autoLinkScore: ["Auto-link threshold", "How alike two entries must be to link them as similar. Higher links fewer.", 0.01],
    autoLinkCount: ["Entries auto-linked", "Most nearest entries linked when the agent passes no links. 0 turns auto-linking off.", 1],
    duplicateScore: ["Duplicate threshold", "Above this, a new entry is reported as a near-copy of an existing one.", 0.01],
    maxHiveProjects: ["Projects per hive search", "Most other projects one search may read.", 1],
    hiveDefaultLimit: ["Results per project", "Results from each project when the agent asks for no number.", 1],
    hiveMaxLimit: ["Most results per project", "Cap on results from each project, whatever the agent asks for.", 1],
    defaultHeat: ["Default match strictness", "1 is loose, 10 is strict. Used when the agent sets no heat.", 1]
};
const FIXED = {
    bans: ["Bans", v => v ? "On" : "Off"],
    secretScan: ["Secret scan", v => v ? "On" : "Off"],
    firstBanHours: ["First ban", v => `${v} hours, doubling with each ban`],
    kickAfterBans: ["Kicked out after", v => `${v} bans`],
    privateWriteLimit: ["Private writes before a forced sync", String],
    forcedSyncLimit: ["Forced syncs before a ban", String],
    highKarma: ["Karma for good standing", String],
    highestKarma: ["Highest karma", String],
    minorFlagDays: ["Minor flags expire after", v => `${v} days`],
    seriousFlagDays: ["Serious flags expire after", v => `${v} days`]
};

async function loadTuning() {
    const { tuning, range, fixed } = await call(ADMIN + "settings");
    $("tuning-fields").replaceChildren(...Object.entries(TUNING).map(([key, [label, hint, step]]) => el("div", { className: "field" },
        el("label", { htmlFor: "t-" + key, textContent: label }),
        (input => (input.setAttribute("aria-describedby", "h-" + key), input))(el("input", { id: "t-" + key, name: key, type: "number", inputMode: "decimal", step, min: range[key].min, max: range[key].max, value: tuning[key] })),
        el("p", { id: "h-" + key, className: "hint", textContent: `${hint} Allowed ${range[key].min} to ${range[key].max}.` }))));
    $("fixed-settings").replaceChildren(...Object.entries(FIXED).flatMap(([key, [label, show]]) => [el("dt", { textContent: label }), el("dd", { textContent: show(fixed[key]) })]));
}

submit($("tuning-form"), async () => {
    $("tuning-saved").textContent = "";
    const tuning = {};
    for (const input of $("tuning-fields").querySelectorAll("input")) {
        if (input.value === "" || !input.checkValidity()) { fail($("tuning-form"), `${TUNING[input.name][0]} must be from ${input.min} to ${input.max}.`, input); return; }
        tuning[input.name] = Number(input.value);
    }
    await call(ADMIN + "settings", { tuning });
    await loadTuning();
    $("tuning-saved").textContent = `Saved at ${new Date().toLocaleTimeString(undefined, { timeStyle: "short" })}.`;
});

async function loadRules() {
    $("rules-error").textContent = "";
    const { builtIn, rules } = await call(ADMIN + "secret-rules");
    $("rules-count").textContent = `${builtIn} gitleaks rules are built in.`;
    $("rule-list").replaceChildren(...rules.map(r => el("li", {},
        el("span", {}, el("code", { textContent: r.id }), el("span", { className: "muted", textContent: ` ${r.description || shortText(r.regex, 80)}` })),
        el("button", { type: "button", className: "ghost bordered danger", textContent: "Remove", ariaLabel: `Remove rule ${r.id}`, onclick: () => confirmAction(`Remove ${r.id}?`, "PAM stops refusing text that only this rule matches.", "Remove rule", () => call(ADMIN + "secret-rules/remove", { id: r.id })) }))));
    if (!rules.length) $("rule-list").append(el("li", { className: "muted", textContent: "You have added no rules yet." }));
}

submit($("rule-form"), async () => {
    const form = $("rule-form");
    $("rule-saved").textContent = "";
    const id = $("rule-id").value.trim(), regex = $("rule-regex").value.trim();
    if (!id) return fail(form, "Give the rule a name.", $("rule-id"));
    if (!regex) return fail(form, "Write the regex to look for.", $("rule-regex"));
    const keywords = $("rule-keywords").value.split(",").map(k => k.trim()).filter(Boolean);
    try { await call(ADMIN + "secret-rules", { rule: { id, regex, keywords } }); } catch (error) { return fail(form, `Rule not added: ${error.message}.`); }
    form.reset();
    await loadRules();
    $("rule-saved").textContent = `Added ${id}.`;
});

submit($("rule-file-form"), async () => {
    const form = $("rule-file-form"), [file] = $("rule-file").files;
    $("rule-file-result").replaceChildren();
    if (!file) return fail(form, "Choose a rule file first.", $("rule-file"));
    if (file.size > 1_000_000) return fail(form, "The file is over 1 MB. Split it into smaller files.", $("rule-file"));
    const out = await call(ADMIN + "secret-rules/upload", { file: await file.text() });
    form.reset();
    await loadRules();
    const parts = [`${out.added} added`, out.updated && `${out.updated} replaced`, out.builtIn && `${out.builtIn} already built in`, out.skipped.length && `${out.skipped.length} skipped`].filter(Boolean);
    $("rule-file-result").replaceChildren(el("p", { className: "muted", textContent: `${file.name}: ${parts.join(", ")}.${out.ignoredAllowlist ? " The file's top-level allowlist was not used." : ""}` }),
        ...(out.skipped.length ? [el("ul", {}, ...out.skipped.slice(0, 20).map(s => el("li", { textContent: `${s.id}: ${s.reason}` })))] : []));
});

async function loadSettings() {
    $("settings-error").textContent = "";
    if (session.admin) loadTuning().catch(error => { $("settings-error").textContent = `Couldn't load settings: ${error.message}`; });
    if (session.admin) loadRules().catch(error => { $("rules-error").textContent = `Couldn't load the rules: ${error.message}`; });
    let tokens;
    try { ({ tokens } = await call(ADMIN + "me")); } catch (error) {
        $("settings-error").textContent = `Couldn't load your keys: ${error.message}`;
        return;
    }
    const active = tokens.filter(t => !t.revoked_at);
    $("my-key-status").textContent = active.length
        ? `${active.length} active key${active.length > 1 ? "s" : ""}, created ${active.map(t => when(t.created_at)).join(", ")}`
        : "You have no access key yet. Create one to connect the PAM plugin.";
    document.querySelector("[data-action=rotate-my-key]").textContent = active.length ? "Rotate key" : "Create key";
    $("my-key-box").hidden = !active.length;
    document.querySelector("[data-action=copy-my-key]").hidden = !active.length;
}

const resetText = name => `Every flag and any ban on ${name} is cleared and the standing goes back to Good. Karma points and the audit log stay.`;
const RESOLVE = {
    password: ["Reset password", name => `${name} gets a new generated password and must replace it at first sign-in. You get the password to send them.`, name => call(ADMIN + "password/reset", { name, generate: true })],
    "ban-lift": ["Reset standing", resetText, name => call(ADMIN + "standing/reset", { name })],
    "un-kick": ["Let back in", name => `${name}'s karma starts fresh. They have no project access or key until you give them one.`, name => call(ADMIN + "unkick", { name })]
};
RESOLVE.ban = RESOLVE["wrong-ban"] = RESOLVE["ban-lift"];

let requestStream;
function watchRequests() {
    if (requestStream) return;
    requestStream = new EventSource(ADMIN + "events");
    requestStream.addEventListener("request", () => loadRequests().catch(() => {}));
}

async function loadRequests() {
    $("requests-error").textContent = "";
    const { rows } = await call(ADMIN + "requests");
    const open = rows.filter(r => r.status === "open").length;
    $("request-badge").hidden = !open;
    $("request-badge").textContent = String(open);
    $("requests").replaceChildren(...rows.map(r => {
        const close = (status, out) => call(ADMIN + "requests/resolve", { id: r.id, status }).then(() => out);
        const [label, text, run] = RESOLVE[r.kind];
        return el("tr", {},
            el("td", { className: "nowrap", textContent: when(r.at) }),
            el("td", { textContent: r.user_name }),
            el("td", { textContent: REQUEST_KINDS[r.kind] ?? r.kind }),
            el("td", { className: "detail", textContent: r.message || "No message" }),
            el("td", { textContent: r.status === "open" ? "Open" : `${r.status === "done" ? "Done" : "Dismissed"} by ${r.resolved_by}` }),
            el("td", { className: "cell-action" }, r.status !== "open" ? null : el("span", { className: "row-actions" },
                el("button", { type: "button", className: "ghost bordered", textContent: label, onclick: () => { editing = { name: r.user_name }; confirmAction(`${label} for ${r.user_name}?`, text(r.user_name), label, async () => close("done", await run(r.user_name))); } }),
                el("button", { type: "button", className: "ghost bordered", textContent: "Dismiss", onclick: () => confirmAction(`Dismiss ${r.user_name}'s request?`, "Nothing changes for the user. The request is closed.", "Dismiss", () => close("dismissed")) }))));
    }));
    if (!rows.length) $("requests").append(el("tr", {}, el("td", { colSpan: 6, className: "muted empty", textContent: "No requests yet." })));
}

async function loadAudit() {
    $("audit-error").textContent = "";
    let rows;
    try { ({ rows } = await call(ADMIN + "audit")); } catch (error) {
        $("audit-error").textContent = `Couldn't load the audit log: ${error.message}`;
        return;
    }
    $("audit").replaceChildren(...rows.map(r => el("tr", {},
        el("td", { className: "nowrap", textContent: when(r.at) }),
        el("td", { textContent: r.actor }),
        el("td", { textContent: r.action }),
        el("td", { textContent: r.target }),
        el("td", { className: "detail" }, describe(r)))));
    if (!rows.length) $("audit").append(el("tr", {}, el("td", { colSpan: 5, className: "muted empty", textContent: "Nothing yet. Changes to users show up here." })));
}

function describe(row) {
    const d = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail ?? {};
    const list = grants => (grants ?? []).map(g => `${g.project === "*" ? "All projects" : g.project}: ${ROLES[g.role] ?? g.role}`).join(", ") || "none";
    if ("posted" in d) return [`${String(d.kind).replace(/_/g, " ")} (${d.severity})`, d.until ? `until ${when(d.until)}` : "", `through ${d.tool} on ${d.project}`, `posted ${d.posted}`].filter(Boolean).join(", ");
    if (d.reason) return `${d.reason}, until ${when(d.until)}`;
    if (d.standing) return `was ${STANDING[d.standing] ?? d.standing}`;
    if (d.rules) return d.rules.join(", ") + (d.count > d.rules.length ? ` and ${d.count - d.rules.length} more` : "");
    if (d.grants) return list(d.grants);
    if (d.to) return `${list(d.from)} to ${list(d.to)}`;
    if (d.roles) return `had ${list(d.roles)}`;
    if (d.jti) return `key ${String(d.jti).slice(0, 8)}`;
    return "";
}

function activityItems(rows, empty, own = false) {
    if (!rows.length) return [el("li", { className: "muted", textContent: empty })];
    return rows.map(r => el("li", {},
        el("span", {}, el("b", { textContent: r.action }), el("span", { className: "muted", textContent: ` ${when(r.at)} by ${r.actor}` })),
        el("span", { className: "detail", textContent: describe(r) }),
        own && r.action === "ban" && r.actor === "pam-server" ? wrongBanForm(r.id) : null));
}

function wrongBanForm(id) {
    const input = el("input", { type: "text", maxLength: 1000, placeholder: "Why the ban is wrong (optional)", ariaLabel: "Why the ban is wrong" });
    const error = el("p", { className: "error", role: "alert" });
    const button = el("button", { type: "button", textContent: "Report wrong ban" });
    button.onclick = async () => {
        error.textContent = "";
        try {
            await call(ADMIN + "me/request", { kind: "wrong-ban", id, message: input.value });
            button.textContent = "Report sent";
            button.disabled = input.disabled = true;
        } catch (e) { error.textContent = e.message; }
    };
    return el("span", { className: "wrong-ban" }, input, button, error);
}

function grantRow(grant ={ project: "", role: "r" }) {
    const id = "g" + Math.random().toString(36).slice(2, 8);
    const project = el("input", { id: id + "p", value: grant.project === "*" ? "All projects" : grant.project, autocomplete: "off", spellcheck: false, required: true });
    project.setAttribute("list", "project-names");
    const role = el("select", { id: id + "r" }, ...Object.entries(ROLES).map(([value, label]) => el("option", { value, textContent: label, selected: value === grant.role })));
    const remove = el("button", { type: "button", className: "icon-button", title: "Remove this project", ariaLabel: "Remove this project", innerHTML: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>', onclick: () => { row.remove(); $("grant-rows").querySelector("input")?.focus(); } });
    const row = el("div", { className: "grant-row" },
        el("div", { className: "field" }, el("label", { htmlFor: id + "p", textContent: "Project" }), project),
        el("div", { className: "field" }, el("label", { htmlFor: id + "r", textContent: "Role" }), role),
        remove);
    return row;
}

function readGrants() {
    return [...$("grant-rows").children].map(row => {
        const project = row.querySelector("input").value.trim();
        return { project: /^all projects$/i.test(project) || project === "*" ? "*" : project, role: row.querySelector("select").value };
    }).filter(g => g.project);
}

function openUser(user = null) {
    editing = user;
    const form = $("user-form");
    fail(form, "");
    $("user-dialog-title").textContent = user ? `Manage ${user.name}` : "Add user";
    $("name-field").hidden = Boolean(user);
    $("user-name").value = "";
    form.querySelector("button[type=submit]").textContent = user ? "Save access" : "Add user";
    $("grant-rows").replaceChildren(...(user?.roles.length ? user.roles : [undefined]).map(g => grantRow(g)));
    let names = document.getElementById("project-names");
    if (!names) document.body.append(names = el("datalist", { id: "project-names" }));
    names.replaceChildren(el("option", { value: "All projects" }), ...projects.map(p => el("option", { value: p })));
    $("manage").hidden = !user;
    document.querySelector("input[name=password-mode][value=generate]").checked = true;
    $("user-password").value = "";
    $("typed-field").hidden = true;
    $("password-field").querySelector("legend").textContent = user ? "New Console password" : "Console password";
    form.querySelector("#grant-rows").closest("fieldset").disabled = Boolean(user?.kicked);
    if (user) {
        const keys = user.tokens;
        $("key-list").replaceChildren(...keys.map(t => el("li", {},
            el("span", {}, el("code", { textContent: t.jti.slice(0, 8) }), el("span", { className: "muted", textContent: t.revoked_at ? ` revoked ${when(t.revoked_at)}` : ` issued ${when(t.created_at)}` })),
            t.revoked_at ? null : el("button", { type: "button", className: "ghost bordered danger", textContent: "Revoke", ariaLabel: `Revoke key ${t.jti.slice(0, 8)}`, onclick: () => confirmAction("Revoke this key?", `Anything using key ${t.jti.slice(0, 8)} stops working at once.`, "Revoke key", () => call(ADMIN + "token/revoke", { jti: t.jti })) }))));
        if (!keys.length) $("key-list").append(el("li", { className: "muted", textContent: "No keys yet." }));
        $("user-activity").replaceChildren(el("li", { className: "muted", textContent: "Loading…" }));
        call(ADMIN + "audit?user=" + encodeURIComponent(user.name))
            .then(({ rows }) => $("user-activity").replaceChildren(...activityItems(rows, "No flags, bans or changes yet.")))
            .catch(error => $("user-activity").replaceChildren(el("li", { className: "error", textContent: `Couldn't load activity: ${error.message}` })));
        $("kick-note").textContent = user.kicked
            ? `${user.name} is kicked out. Letting them back in resets their karma; then give them project access and a new key.`
            : `Kicking out revokes every key, removes all project access and moves ${user.name}'s public memory to you. Deleting does the same and then removes the user.`;
        $("email-note").textContent = user.email
            ? `Keys work only from ${user.email}. Clear it if ${user.name} moved to another account; their next call binds the new one.`
            : `No email yet. The first call with ${user.name}'s key binds the account email it sends.`;
        $("signin-note-user").textContent = `Reset gives ${user.name} the password chosen above; they must replace it at first sign-in and are signed out everywhere.`;
        document.querySelector("[data-action=clear-email]").hidden = !user.email;
        document.querySelector("[data-action=kick]").hidden = user.kicked;
        document.querySelector("[data-action=unkick]").hidden = !user.kicked;
        document.querySelector("[data-action=reissue]").hidden = user.kicked;
        form.querySelector("button[type=submit]").hidden = user.kicked;
    } else form.querySelector("button[type=submit]").hidden = false;
    $("user-dialog").showModal();
    (user ? $("grant-rows").querySelector("input") : $("user-name"))?.focus();
}

const FLAGS = {
    forced_sync: "Kept saving private entries, so a public one was required",
    sync_rejection: "Did not share the required public entry",
    secret_upload: "Tried to store text that looks like a secret",
    memory_tampering: "Memory history was changed outside PAM",
    ban: "Banned by the server"
};
const CAUSE_WINDOW_MS = 30000;

function openStanding(user) {
    editing = user;
    const good = user.standing === "good";
    fail($("standing-form"), "");
    $("ban-reason").value = "";
    $("ban-hours").value = "24";
    $("standing-title").textContent = `Standing of ${user.name}`;
    $("standing-now").replaceChildren(standingCell(user));
    document.querySelector("[data-action=reset-standing]").hidden = good;
    $("ban-section").hidden = user.never_ban;
    const flags = [...user.flags].reverse();
    const draw = rows => $("standing-flags").replaceChildren(
        ...(user.sync_pending ? [el("li", { textContent: "Waiting for one public entry after several private ones in a row." })] : []),
        ...flags.map(f => {
            const cause = rows.find(r => r.actor === "pam-server" && r.action === (f.kind === "ban" ? "ban" : "flag") && (f.kind === "ban" || r.detail.kind === f.kind) && Math.abs(new Date(r.at) - f.at) < CAUSE_WINDOW_MS);
            return el("li", {},
                el("b", { textContent: FLAGS[f.kind] ?? f.kind }),
                el("span", { className: "muted", textContent: `${f.severity === "serious" ? "Serious" : "Minor"}, ${when(f.at)}` }),
                cause ? el("span", { className: "detail", textContent: `Through ${cause.detail.tool} on ${cause.detail.project}. Posted: ${cause.detail.posted}` }) : null);
        }),
        ...rows.filter(r => user.banned_until && r.action === "ban" && r.actor !== "pam-server" && new Date(r.detail.until).getTime() === user.banned_until).slice(0, 1).map(r => el("li", {},
            el("b", { textContent: `Banned by ${r.actor}` }), el("span", { className: "muted", textContent: when(r.at) }), el("span", { className: "detail", textContent: r.detail.reason }))));
    draw([]);
    if (good) $("standing-flags").replaceChildren(el("li", { className: "muted", textContent: "No flags. Nothing to reset." }));
    else call(ADMIN + "audit?user=" + encodeURIComponent(user.name)).then(({ rows }) => { if (editing === user) draw(rows); })
        .catch(error => $("standing-flags").append(el("li", { className: "error", textContent: `Couldn't load the causes: ${error.message}` })));
    $("standing-dialog").showModal();
}

$("standing-form").addEventListener("submit", event => {
    event.preventDefault();
    const { name } = editing;
    const reason = $("ban-reason").value.trim();
    const length = $("ban-hours").selectedOptions[0].textContent;
    if (!reason) return fail($("standing-form"), "Write a reason first.", $("ban-reason"));
    confirmAction(`Ban ${name} for ${length}?`, "They can't read other projects' memory until it ends or you reset their standing.", "Ban", () => call(ADMIN + "ban", { name, hours: Number($("ban-hours").value), reason }));
});

function showKey(name, token, pass) {
    $("key-dialog-title").replaceChildren(token ? "Access key for " : "New password for ", el("span", { id: "key-user", textContent: name }));
    $("key-note").textContent = name === $("who").textContent
        ? "Paste this key into the PAM plugin setup on each of your machines. You can copy it again any time from Settings."
        : `Send this to ${name} over a private channel. It is shown only once.`;
    $("key-block").hidden = !token;
    $("key-value").textContent = token ?? "";
    $("pass-block").hidden = !pass;
    $("pass-value").textContent = pass ?? "";
    $("key-dialog").showModal();
}

function passwordChoice() {
    if (document.querySelector("input[name=password-mode]:checked").value === "generate") return { generate: true };
    return { password: $("user-password").value };
}

function confirmAction(title, text, label, run) {
    const dialog = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-text").textContent = text;
    $("confirm-go").textContent = label;
    fail(dialog.querySelector("form"), "");
    $("confirm-go").onclick = async () => {
        const go = $("confirm-go");
        go.disabled = true;
        go.setAttribute("aria-busy", "true");
        go.textContent = go.dataset.busy;
        try {
            const out = await run();
            dialog.close();
            $("user-dialog").close();
            $("standing-dialog").close();
            if (session.admin) await loadUsers();
            if (location.hash === "#settings") await loadSettings();
            if (location.hash === "#requests") await loadRequests();
            if (out?.token || out?.password) showKey(out.name ?? editing.name, out.token, out.password);
        } catch (error) {
            fail(dialog.querySelector("form"), error.message);
        } finally {
            go.disabled = false;
            go.removeAttribute("aria-busy");
            go.textContent = label;
        }
    };
    dialog.showModal();
}

for (const radio of document.querySelectorAll("input[name=password-mode]")) {
    radio.addEventListener("change", () => {
        $("typed-field").hidden = radio.value !== "type" || !radio.checked;
        if (!$("typed-field").hidden) $("user-password").focus();
    });
}

submit($("user-form"), async () => {
    const form = $("user-form");
    const grants = readGrants();
    if (!editing) {
        const name = $("user-name").value.trim();
        if (!/^[a-z0-9._-]{1,64}$/i.test(name)) return fail(form, "Use letters, numbers, dot, dash or underscore for the user name.", $("user-name"));
        if (!grants.length) return fail(form, "Give the user at least one project.", $("grant-rows").querySelector("input"));
        const choice = passwordChoice();
        if (choice.password !== undefined && choice.password.length < 12) return fail(form, "The temporary password needs 12 or more characters.", $("user-password"));
        const { token, password: pass } = await call(ADMIN + "users", { name, grants, ...choice });
        $("user-dialog").close();
        await loadUsers();
        return showKey(name, token, pass);
    }
    if (!grants.length) return fail(form, "Give the user at least one project, or kick them out instead.", $("grant-rows").querySelector("input"));
    await call(ADMIN + "roles", { name: editing.name, grants });
    $("user-dialog").close();
    await loadUsers();
});

document.addEventListener("click", async event => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "add-user") openUser();
    if (action === "add-grant") { $("grant-rows").append(grantRow()); $("grant-rows").lastElementChild.querySelector("input").focus(); }
    if (action === "close-dialog") event.target.closest("dialog").close();
    if (action === "copy-key") {
        const button = event.target.closest("button");
        await navigator.clipboard.writeText($("key-value").textContent);
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = "Copy key"; }, 2000);
    }
    if (action === "copy-pass") {
        const button = event.target.closest("button");
        await navigator.clipboard.writeText($("pass-value").textContent);
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = "Copy password"; }, 2000);
    }
    if (action === "copy-my-key") {
        const button = event.target.closest("button");
        $("settings-error").textContent = "";
        try {
            const { token } = await call(ADMIN + "me/token/copy", {});
            await navigator.clipboard.writeText(token);
            button.textContent = "Copied";
            setTimeout(() => { button.textContent = "Copy key"; }, 2000);
        } catch (error) {
            $("settings-error").textContent = error.message;
        }
    }
    if (action === "rotate-my-key") {
        const has = event.target.closest("button").textContent === "Rotate key";
        confirmAction(has ? "Rotate your access key?" : "Create your access key?", has ? "Your current key stops working at once. Every machine using it needs the new key." : "You get a key to paste into the PAM plugin setup.", has ? "Rotate key" : "Create key", () => call(ADMIN + "me/token", {}));
    }
    if (!editing) return;
    const name = editing.name;
    if (action === "reissue") confirmAction(`Issue a new key for ${name}?`, "Their current keys stop working at once. You get the new key to send them.", "Issue new key", () => call(ADMIN + "token/reissue", { name }));
    if (action === "reset-password") {
        const choice = passwordChoice();
        if (choice.password !== undefined && choice.password.length < 12) return fail($("user-form"), "The new password needs 12 or more characters.", $("user-password"));
        confirmAction(`Reset ${name}'s password?`, `${name} is signed out everywhere and must replace the new password at next sign-in.`, "Reset password", () => call(ADMIN + "password/reset", { name, ...choice }));
    }
    if (action === "reset-standing") confirmAction(`Reset ${name}'s standing?`, resetText(name), "Reset standing", () => call(ADMIN + "standing/reset", { name }));
    if (action === "clear-email") confirmAction(`Clear ${name}'s email?`, "Their keys stop being tied to an account. The next call with one of their keys binds the email it sends.", "Clear email", () => call(ADMIN + "email/clear", { name }));
    if (action === "kick") confirmAction(`Kick out ${name}?`, `Every key is revoked, all project access is removed and their public memory moves to you. You can let them back in later.`, "Kick out", () => call(ADMIN + "kick", { name }));
    if (action === "unkick") confirmAction(`Let ${name} back in?`, "Their karma starts fresh. They have no project access or key until you give them one.", "Let back in", () => call(ADMIN + "unkick", { name }));
    if (action === "delete-user") confirmAction(`Delete ${name}?`, `Their public memory moves to you, then the user, their keys and their history are removed. This can't be undone.`, "Delete user", () => call(ADMIN + "delete", { name }));
});

const PALETTE = ["#00E5FF", "#448AFF", "#64FFDA", "#82B1FF", "#00B8D4", "#B2EBF2", "#2979FF", "#18FFFF", "#80DEEA", "#0091EA"];
const CODE_COLORS = { file: "#448AFF", symbol: "#00E5FF", other: "#80DEEA" };
const MAX_FETCH = 200;
const g = { mode: null, project: "", nodes: new Map(), links: [], allLinks: [], next: null, total: 0, selected: null, matches: new Set(), linking: null, colors: new Map(), view: null };

function shortText(text, n = 90) {
    const flat = String(text ?? "").replace(/\s+/g, " ").trim();
    return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
}

function nodeLabel(n) {
    return g.mode === "code" ? n.label : `${n.type}: ${shortText(n.content, 70)}`;
}

function codeKind(n) {
    return n.id.includes("::") ? "symbol" : n.id.includes("/") || n.id.includes(".") ? "file" : "other";
}

function nodeColor(n) {
    if (g.mode === "code") return CODE_COLORS[codeKind(n)];
    if (!g.colors.has(n.type)) g.colors.set(n.type, PALETTE[g.colors.size % PALETTE.length]);
    return g.colors.get(n.type);
}

const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
const CYAN = "#00E5FF";
const spin = { on: localStorage.getItem("pam-graph-spin") !== "off", hover: false, radius: 120 };

function spinNow() {
    if (g.view3) g.view3.controls().autoRotate = spin.on && !spin.hover && !REDUCED.matches;
}

function orbitTick() {
    let far = 0;
    const loose = [];
    for (const n of g.nodes.values()) {
        if (!n.degree) loose.push(n);
        else if (n.x !== undefined) far = Math.max(far, Math.hypot(n.x, n.y, n.z ?? 0));
    }
    spin.radius += (far + 60 - spin.radius) * 0.05;
    const now = REDUCED.matches ? 0 : performance.now();
    for (const n of loose) {
        if (n.tilt === undefined) Object.assign(n, {
            tilt: (Math.random() - 0.5) * Math.PI * 0.7,
            node: Math.random() * Math.PI * 2,
            phase: Math.random() * Math.PI * 2,
            spread: 0.85 + Math.random() * 0.3,
            speed: (Math.PI * 2) / (80000 + Math.random() * 80000) * (Math.random() < 0.5 ? -1 : 1)
        });
        const a = n.phase + now * n.speed, r = spin.radius * n.spread;
        const x = r * Math.cos(a), y = r * Math.sin(a) * Math.cos(n.tilt), z = r * Math.sin(a) * Math.sin(n.tilt);
        n.fx = x * Math.cos(n.node) - z * Math.sin(n.node);
        n.fy = y;
        n.fz = x * Math.sin(n.node) + z * Math.cos(n.node);
    }
}

function ensure3d() {
    if (g.view3) return g.view3;
    const box = $("graph-canvas");
    g.view3 = new ForceGraph3D(box, { controlType: "orbit" })
        .backgroundColor("#020c18")
        .showNavInfo(false)
        .nodeId("id")
        .nodeRelSize(7)
        .nodeVal(n => 1 + Math.min(6, n.degree ?? 0))
        .nodeOpacity(0.9)
        .nodeResolution(32)
        .nodeColor(n => n.id === g.selected ? "#FFFFFF" : g.matches.has(n.id) ? "#FFB300" : nodeColor(n))
        .nodeLabel(n => { const tip = document.createElement("span"); tip.textContent = nodeLabel(n); return tip; })
        .linkColor(l => l.fireUntil > performance.now() ? "#FFFFFF" : l.relation === "contains" ? "rgba(0,229,255,0.45)" : CYAN)
        .linkOpacity(0.8)
        .linkWidth(l => l.relation === "contains" ? 0.6 : 1.4)
        .linkDirectionalArrowLength(l => l.relation === "contains" ? 0 : 3)
        .linkDirectionalArrowRelPos(1)
        .linkDirectionalArrowColor(() => CYAN)
        .linkLabel(l => { const tip = document.createElement("span"); tip.textContent = l.relation; return tip; })
        .linkDirectionalParticleWidth(6)
        .linkDirectionalParticleSpeed(0.07)
        .linkDirectionalParticleColor(() => "#E0FFFF")
        .onNodeClick(n => pickNode(n.id))
        .onBackgroundClick(() => { if (!g.linking) selectNode(null); })
        .onNodeHover(n => { spin.hover = !!n; spinNow(); })
        .cooldownTicks(Infinity)
        .cooldownTime(Infinity)
        .onEngineTick(orbitTick);
    g.view3.controls().autoRotateSpeed = 0.25;
    spinNow();
    setInterval(() => {
        if (REDUCED.matches || !box.clientWidth || !g.links.length) return;
        const link = g.links[Math.floor(Math.random() * g.links.length)];
        link.fireUntil = performance.now() + 350;
        g.view3.emitParticle(link);
        g.view3.linkColor(g.view3.linkColor());
    }, 120);
    new ResizeObserver(() => {
        if (!box.clientWidth) return g.view3.pauseAnimation();
        g.view3.width(box.clientWidth).height(box.clientHeight).resumeAnimation();
    }).observe(box);
    return g.view3;
}

function draw(fit = false) {
    const ids = new Set(g.nodes.keys());
    const links = g.mode === "code" ? codeLinks() : g.allLinks.filter(l => ids.has(l.source_id) && ids.has(l.target_id)).map(l => ({ source: l.source_id, target: l.target_id, relation: l.relation, id: l.id }));
    const degree = new Map();
    for (const l of links) for (const end of [l.source, l.target]) degree.set(end, (degree.get(end) ?? 0) + 1);
    for (const n of g.nodes.values()) n.degree = degree.get(n.id) ?? 0;
    g.links = links;
    for (const n of g.nodes.values()) if (n.degree) n.fx = n.fy = n.fz = undefined;
    const code = g.mode === "code";
    const view = ensure3d().nodeRelSize(code ? 5 : 7);
    view.d3Force("link").distance(l => code ? (l.relation === "contains" ? 80 : 50) : 30);
    view.d3Force("charge").strength(code ? -120 : -30).distanceMax(code ? 150 : Infinity);
    view.graphData({ nodes: [...g.nodes.values()], links });
    if (fit) for (const ms of [300, 2500]) setTimeout(() => g.view3.zoomToFit(ms === 300 ? 0 : 800, 20), ms);
    document.querySelector("[data-action=graph-spin]").hidden = REDUCED.matches;
    const shown = g.nodes.size;
    $("graph-count").textContent = g.mode === "code"
        ? `${shown} of ${g.total} code nodes, ${links.length} edges`
        : `${shown} entries, ${links.length} links`;
    document.querySelector("[data-action=graph-more]").hidden = !g.next;
    legend();
}

function codeLinks() {
    const out = [];
    for (const n of g.nodes.values()) for (const e of n.out ?? []) if (g.nodes.has(e.id)) out.push({ source: n.id, target: e.id, relation: e.relation });
    return out;
}

function legend() {
    const entries = g.mode === "code"
        ? [["File", CODE_COLORS.file], ["Function or class", CODE_COLORS.symbol]]
        : [...new Set([...g.nodes.values()].map(n => n.type))].sort().map(t => [t, nodeColor({ type: t })]);
    $("graph-legend").replaceChildren(...entries.map(([label, color]) => {
        const dot = el("span", { className: "swatch" });
        dot.style.background = color;
        return el("li", {}, dot, label);
    }));
}

function clearGraph(mode, project) {
    Object.assign(g, { mode, project, nodes: new Map(), links: [], allLinks: [], next: null, total: 0, selected: null, matches: new Set(), linking: null });
    g.view3?.graphData({ nodes: [], links: [] });
    $("link-banner").hidden = true;
    document.querySelector("[data-action=graph-more]").hidden = true;
    selectNode(null);
    $("graph-count").textContent = "Loading…";
}

async function openGraph(mode) {
    if (g.mode !== mode) clearGraph(mode, "");
    $("type-field").hidden = mode !== "memory";
    $("graph-query").placeholder = mode === "memory" ? "Search memory by meaning" : "Find a file or function";
    $("graph-canvas").setAttribute("aria-label", mode === "memory" ? "Memory graph" : "Code graph");
    $("graph-error").textContent = "";
    let lists;
    try { lists = await call(ADMIN + "graph/projects"); } catch (error) {
        if (g.mode !== mode) return;
        $("graph-error").textContent = `Couldn't load projects: ${error.message}`;
        if (!g.nodes.size) $("graph-count").textContent = "";
        return;
    }
    if (g.mode !== mode) return;
    const names = mode === "memory" ? lists.memory : lists.code;
    const want = g.mode === mode && names.includes(g.project) ? g.project : names.includes(localStorage.getItem("pam-graph-" + mode)) ? localStorage.getItem("pam-graph-" + mode) : names[0];
    $("graph-project").replaceChildren(...names.map(n => el("option", { value: n, textContent: n, selected: n === want })));
    if (!names.length) {
        $("graph-error").textContent = mode === "code" ? "No code graph yet. Index a code base with code_graph op=index first." : "No memory projects yet.";
        $("graph-count").textContent = "";
        return;
    }
    if (g.project === want && g.nodes.size) return draw();
    await loadGraph(want);
}

async function loadGraph(project, type = $("graph-type").value) {
    clearGraph(g.mode, project);
    localStorage.setItem("pam-graph-" + g.mode, project);
    await loadPage(type, true);
}

async function loadPage(type = $("graph-type").value, first = false) {
    const q = new URLSearchParams({ project: g.project });
    if (g.next) q.set("after", g.next);
    if (g.mode === "memory" && type) q.set("type", type);
    $("graph-error").textContent = "";
    const asked = g.nodes;
    let page;
    try { page = await call(`${ADMIN}graph/${g.mode}?${q}`); } catch (error) {
        if (g.nodes !== asked) return;
        $("graph-error").textContent = `Couldn't load the graph: ${error.message}`;
        $("graph-count").textContent = "";
        return;
    }
    if (g.nodes !== asked) return;
    for (const n of page.nodes) g.nodes.set(n.id, n);
    g.next = page.next;
    if (page.links) g.allLinks = page.links.map(l => ({ id: l.id, source_id: l.source, target_id: l.target, relation: l.relation }));
    if (page.total !== undefined) g.total = page.total;
    if (page.types) {
        const current = $("graph-type").value;
        $("graph-type").replaceChildren(el("option", { value: "", textContent: "All types" }), ...page.types.map(t => el("option", { value: t.type, textContent: `${t.type} (${t.n})`, selected: t.type === current })));
    }
    draw(first);
}

async function liveRefresh() {
    if (g.mode !== "memory" || !g.project || g.linking || document.hidden || !$("graph-canvas").clientWidth) return;
    const q = new URLSearchParams({ project: g.project });
    const type = $("graph-type").value;
    if (type) q.set("type", type);
    let page;
    try { page = await call(`${ADMIN}graph/memory?${q}`); } catch { return; }
    if (g.mode !== "memory" || q.get("project") !== g.project) return;
    const known = new Set(g.allLinks.map(l => l.id));
    const fresh = page.links.filter(l => !known.has(l.id));
    let added = 0;
    for (const n of page.nodes) if (!g.nodes.has(n.id)) { g.nodes.set(n.id, n); added++; }
    if (!fresh.length && !added && page.links.length === g.allLinks.length) return;
    g.allLinks = page.links.map(l => ({ id: l.id, source_id: l.source, target_id: l.target, relation: l.relation }));
    try { await fetchNodes(fresh.flatMap(l => [l.source, l.target])); } catch {}
    draw();
    const flash = new Set(fresh.map(l => l.id));
    for (const l of g.links) if (flash.has(l.id)) { l.fireUntil = performance.now() + 3000; g.view3.emitParticle(l); }
}
setInterval(liveRefresh, 5000);

async function fetchNodes(ids) {
    const missing = [...new Set(ids)].filter(id => id && !g.nodes.has(id)).slice(0, MAX_FETCH);
    if (!missing.length) return 0;
    const asked = g.nodes;
    const { nodes } = await call(`${ADMIN}graph/${g.mode}/nodes?${new URLSearchParams({ project: g.project, ids: missing.join(g.mode === "code" ? "\n" : ",") })}`);
    if (g.nodes !== asked) return 0;
    for (const n of nodes) g.nodes.set(n.id, n);
    return nodes.length;
}

function neighbourIds(id) {
    if (g.mode === "code") {
        const n = g.nodes.get(id);
        return [...(n?.out ?? []), ...(n?.in ?? [])].map(e => e.id);
    }
    return g.allLinks.filter(l => l.source_id === id || l.target_id === id).map(l => l.source_id === id ? l.target_id : l.source_id);
}

async function pickNode(id) {
    if (g.linking) return finishLink(id);
    selectNode(id);
    try {
        const added = await fetchNodes(neighbourIds(id));
        if (added) draw();
    } catch (error) { $("graph-error").textContent = `Couldn't load linked nodes: ${error.message}`; }
}

function selectNode(id) {
    g.selected = id;
    g.view3?.nodeColor(g.view3.nodeColor());
    const n = id && g.nodes.get(id);
    if (!n) return showMatchesOrHint();
    if (g.view3 && n.x !== undefined) {
        const k = 1 + 150 / (Math.hypot(n.x, n.y, n.z ?? 0) || 1);
        g.view3.cameraPosition({ x: n.x * k, y: n.y * k, z: (n.z ?? 0) * k }, { x: n.x, y: n.y, z: n.z ?? 0 }, 800);
    }
    if (g.mode === "code") return codeDetail(n);
    memoryDetail(n);
}

function showMatchesOrHint() {
    const aside = $("graph-detail");
    if (g.matches.size) {
        const list = el("ul", { className: "match-list" }, ...[...g.matches].filter(id => g.nodes.has(id)).map(id => {
            const n = g.nodes.get(id);
            return el("li", {}, el("button", { type: "button", className: "match", onclick: () => pickNode(id) }, el("span", { className: "match-type", textContent: g.mode === "code" ? n.file : n.type }), el("span", { textContent: g.mode === "code" ? n.label : shortText(n.content, 120) })));
        }));
        return aside.replaceChildren(el("h3", { textContent: `${g.matches.size} found` }), list);
    }
    aside.replaceChildren(
        el("h3", { textContent: "Nothing selected" }),
        el("p", { className: "muted", textContent: g.mode === "code" ? "Click a file or function to see what it calls and what calls it. Its neighbours are added to the graph." : "Click an entry to read it. Entries linked to it are added to the graph. You can edit an entry or link it to another one from here." }));
}

function edgeList(title, edges) {
    if (!edges.length) return null;
    return el("div", { className: "edge-group" }, el("h4", { textContent: `${title} (${edges.length})` }),
        el("ul", { className: "match-list" }, ...edges.slice(0, 50).map(e => el("li", {}, el("button", { type: "button", className: "match", onclick: () => focusId(e.id) }, el("span", { className: "match-type", textContent: e.relation }), el("span", { textContent: e.id }))))));
}

async function focusId(id) {
    try { await fetchNodes([id]); } catch {}
    if (!g.nodes.has(id)) { $("graph-error").textContent = `${id} isn't in this graph.`; return; }
    draw();
    setTimeout(() => pickNode(id), 300);
}

function codeDetail(n) {
    const callers = (n.in ?? []).filter(e => e.relation !== "contains");
    const callees = (n.out ?? []).filter(e => e.relation !== "contains");
    const contains = (n.out ?? []).filter(e => e.relation === "contains");
    $("graph-detail").replaceChildren(
        el("p", { className: "detail-kind", textContent: codeKind(n) === "file" ? "File" : "Function or class" }),
        el("h3", { className: "detail-title", textContent: n.label }),
        el("p", { className: "muted mono", textContent: `${n.file}:${n.location}` }),
        ...[edgeList("Called or imported by", callers), edgeList("Calls or imports", callees), edgeList("Contains", contains), callers.length + callees.length + contains.length ? null : el("p", { className: "muted", textContent: "No edges." })].filter(Boolean));
}

async function memoryDetail(n) {
    const aside = $("graph-detail");
    const links = g.allLinks.filter(l => l.source_id === n.id || l.target_id === n.id);
    const body = el("div", { className: "entry-text", textContent: n.content ?? "" });
    const edit = el("button", { type: "button", className: "ghost bordered", textContent: "Edit" });
    const link = el("button", { type: "button", className: "ghost bordered", textContent: "Link to another entry" });
    const meta = [n.ts && `Written ${when(n.ts)}`, n.visibility === "private" && "Private"].filter(Boolean).join(", ");
    aside.replaceChildren(...[
        el("p", { className: "detail-kind", textContent: n.type }),
        el("p", { className: "muted mono small", textContent: n.id }),
        meta ? el("p", { className: "muted small", textContent: meta }) : null,
        body,
        el("div", { className: "row-actions" }, edit, link),
        links.length ? el("div", { className: "edge-group" }, el("h4", { textContent: `Links (${links.length})` }), el("ul", { className: "match-list" }, ...links.map(l => {
            const other = l.source_id === n.id ? l.target_id : l.source_id;
            const label = g.nodes.get(other);
            return el("li", {}, el("button", { type: "button", className: "match", onclick: () => focusId(other) }, el("span", { className: "match-type", textContent: `${l.source_id === n.id ? "" : "from: "}${l.relation}` }), el("span", { textContent: label ? shortText(label.content, 100) : other })));
        }))) : el("p", { className: "muted small", textContent: "No links yet." })].filter(Boolean));
    edit.onclick = () => editEntry(n);
    link.onclick = () => {
        g.linking = n.id;
        $("link-banner").hidden = false;
        $("graph-canvas").focus?.();
    };
    try {
        const [full] = (await call(`${ADMIN}graph/memory/nodes?${new URLSearchParams({ project: g.project, ids: n.id })}`)).nodes;
        if (full && g.selected === n.id) { n.content = full.content; body.textContent = full.content; }
    } catch {}
}

function editEntry(n) {
    const area = el("textarea", { id: "entry-edit", value: n.content ?? "", rows: 14 });
    const error = el("p", { className: "error", role: "alert" });
    const save = el("button", { type: "submit", className: "primary", textContent: "Save entry", dataset: { busy: "Saving" } });
    const cancel = el("button", { type: "button", className: "ghost", textContent: "Cancel", onclick: () => memoryDetail(n) });
    const form = el("form", { className: "entry-form", noValidate: true },
        el("p", { className: "detail-kind", textContent: `Editing ${n.type}` }),
        el("label", { htmlFor: "entry-edit", textContent: "Content" }), area, error,
        el("div", { className: "row-actions" }, save, cancel));
    submit(form, async () => {
        if (!area.value.trim()) return fail(form, "The entry can't be empty.", area);
        await callTool("memory_update", { project_name: g.project, items: [{ id: n.id, content: area.value }] });
        n.content = area.value;
        memoryDetail(n);
    });
    $("graph-detail").replaceChildren(form);
    area.focus();
}

async function callTool(tool, args) {
    const res = await fetch("../call", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tool, args }) });
    const text = await res.text();
    if (!res.ok || /^Error\b/.test(text)) throw new Error(text || res.statusText);
    try { return JSON.parse(text); } catch { return text; }
}

function finishLink(targetId) {
    const from = g.linking;
    if (targetId === from) return;
    g.linking = null;
    $("link-banner").hidden = true;
    const source = g.nodes.get(from);
    const target = g.nodes.get(targetId);
    const relation = el("input", { id: "link-relation", value: "relates_to", autocomplete: "off", spellcheck: false });
    const note = el("input", { id: "link-note", autocomplete: "off" });
    const error = el("p", { className: "error", role: "alert" });
    const form = el("form", { className: "entry-form", noValidate: true },
        el("p", { className: "detail-kind", textContent: "New link" }),
        el("p", { className: "small", textContent: `From: ${shortText(source?.content, 100)}` }),
        el("p", { className: "small", textContent: `To: ${shortText(target?.content, 100)}` }),
        el("div", { className: "field" }, el("label", { htmlFor: "link-relation", textContent: "Relation" }), relation, el("span", { className: "hint", textContent: "For example relates_to, supersedes, caused_by." })),
        el("div", { className: "field" }, el("label", { htmlFor: "link-note", textContent: "Note (optional)" }), note),
        error,
        el("div", { className: "row-actions" }, el("button", { type: "submit", className: "primary", textContent: "Save link", dataset: { busy: "Saving" } }), el("button", { type: "button", className: "ghost", textContent: "Cancel", onclick: () => selectNode(from) })));
    submit(form, async () => {
        if (!/^[A-Za-z0-9_ -]{1,60}$/.test(relation.value.trim())) return fail(form, "Use a short relation name, like relates_to.", relation);
        const made = await callTool("memory_graph", { project_name: g.project, op: "link", edges: [{ from_id: from, to_id: targetId, relation: relation.value.trim(), ...(note.value.trim() ? { description: note.value.trim() } : {}) }] });
        for (const l of Array.isArray(made) ? made : []) g.allLinks.push({ id: l.id, source_id: l.sourceId, target_id: l.targetId, relation: l.linkType });
        draw();
        selectNode(from);
    });
    $("graph-detail").replaceChildren(form);
    relation.focus();
}

$("graph-project").addEventListener("change", () => loadGraph($("graph-project").value, ""));
$("graph-type").addEventListener("change", () => loadGraph(g.project));
addEventListener("keydown", event => {
    if (event.key === "Escape" && g.linking) { g.linking = null; $("link-banner").hidden = true; }
});

submit($("graph-search"), async () => {
    const text = $("graph-query").value.trim();
    g.matches = new Set();
    if (!text) { draw(); return selectNode(null); }
    if (g.mode === "code") {
        const needle = text.toLowerCase();
        for (const n of g.nodes.values()) if (n.label.toLowerCase().includes(needle) || n.file.toLowerCase().includes(needle)) g.matches.add(n.id);
        if (!g.matches.size && g.next) { $("graph-error").textContent = "No match in the loaded nodes. Load more and search again."; }
    } else {
        const hits = await callTool("memory_read", { project_name: g.project, queries: [{ query_text: text, limit: 20 }] });
        const rows = Array.isArray(hits) ? hits.flat() : [];
        await fetchNodes(rows.map(h => h.id));
        for (const h of rows) if (g.nodes.has(h.id)) g.matches.add(h.id);
    }
    draw();
    g.selected = null;
    if (!g.matches.size) $("graph-detail").replaceChildren(el("h3", { textContent: "No matches" }), el("p", { className: "muted", textContent: `Nothing in ${g.project} matches “${text}”. Try other words.` }));
    else showMatchesOrHint();
});

document.addEventListener("click", event => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "graph-more") loadPage();
    if (action?.startsWith("zoom-")) zoom(action.slice(5));
    if (action === "graph-spin") {
        spin.on = !spin.on;
        localStorage.setItem("pam-graph-spin", spin.on ? "on" : "off");
        spinButton();
        spinNow();
    }
});

function zoom(how) {
    if (!g.view3) return;
    if (how === "fit") return g.view3.zoomToFit(600, 20);
    const pos = g.view3.camera().position, target = g.view3.controls().target, k = how === "in" ? 0.7 : 1.4;
    g.view3.cameraPosition({ x: target.x + (pos.x - target.x) * k, y: target.y + (pos.y - target.y) * k, z: target.z + (pos.z - target.z) * k }, target, 300);
}

function spinButton() {
    const button = document.querySelector("[data-action=graph-spin]");
    button.textContent = spin.on ? "Pause turning" : "Turn slowly";
}
spinButton();


route().catch(() => show("signin"));
