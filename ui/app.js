const $ = id => document.getElementById(id);
const KEY = "pamToken";

async function api(path) {
    const res = await fetch(path, { headers: { Authorization: `Bearer ${sessionStorage.getItem(KEY) ?? ""}` } });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

function show(signedIn) {
    $("login").hidden = signedIn;
    $("home").hidden = !signedIn;
    $("who").hidden = !signedIn;
    $("logout").hidden = !signedIn;
}

async function load() {
    if (!sessionStorage.getItem(KEY)) return show(false);
    try {
        const me = await api("/ui/api/me");
        $("who").textContent = me.user;
        $("projects").replaceChildren(...me.projects.map(g => {
            const li = document.createElement("li");
            li.textContent = `${g.project} (${g.role})`;
            return li;
        }));
        show(true);
    } catch (error) {
        sessionStorage.removeItem(KEY);
        $("error").textContent = error.message;
        show(false);
    }
}

$("login").addEventListener("submit", event => {
    event.preventDefault();
    sessionStorage.setItem(KEY, $("token").value.trim());
    $("token").value = "";
    load();
});

$("logout").addEventListener("click", () => {
    sessionStorage.removeItem(KEY);
    $("error").textContent = "";
    show(false);
});

load();
