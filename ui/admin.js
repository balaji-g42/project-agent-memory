const $ = id => document.getElementById(id);
const STEPS = ["signin", "code", "change", "enrol", "home"];
let password = "";

async function post(path, body) {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(text ? (JSON.parse(text).message ?? text) : res.statusText);
    return text ? JSON.parse(text) : {};
}

function step(name) {
    for (const s of STEPS) $(s).hidden = s !== name;
    const signedIn = name !== "signin";
    $("who").hidden = !signedIn;
    $("logout").hidden = !signedIn;
}

async function route() {
    const res = await fetch("/ui/api/admin/me");
    const reason = await res.text();
    if (res.ok) {
        $("who").textContent = JSON.parse(reason).user;
        return step("home");
    }
    if (reason === "set a new password first") return step("change");
    if (reason === "enrol TOTP first") {
        const { totpURI } = await post("/api/auth/two-factor/enable", { password });
        $("secret").textContent = new URL(totpURI).searchParams.get("secret");
        $("otpauth").href = totpURI;
        return step("enrol");
    }
    step("signin");
}

function guard(handler) {
    return async event => {
        event.preventDefault();
        $("error").textContent = "";
        try { await handler(); } catch (error) { $("error").textContent = error.message; }
    };
}

$("signin").addEventListener("submit", guard(async () => {
    password = $("password").value;
    $("password").value = "";
    const res = await post("/api/auth/sign-in/username", { username: $("username").value.trim(), password });
    if (res.twoFactorRedirect) return step("code");
    await route();
}));

$("code").addEventListener("submit", guard(async () => {
    await post("/api/auth/two-factor/verify-totp", { code: $("totp").value.trim() });
    $("totp").value = "";
    await route();
}));

$("change").addEventListener("submit", guard(async () => {
    const res = await fetch("/ui/api/admin/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: password, newPassword: $("newpass").value }) });
    if (!res.ok) throw new Error(await res.text());
    password = $("newpass").value;
    $("newpass").value = "";
    await route();
}));

$("enrol").addEventListener("submit", guard(async () => {
    await post("/api/auth/two-factor/verify-totp", { code: $("enrolcode").value.trim() });
    $("enrolcode").value = "";
    password = "";
    await route();
}));

$("logout").addEventListener("click", guard(async () => {
    await post("/api/auth/sign-out", {});
    password = "";
    step("signin");
}));

route();
