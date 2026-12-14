#!/usr/bin/env node
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const arg = process.argv[2];
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const write = (f, s) => fs.writeFileSync(path.join(root, f), s);

const pkg = JSON.parse(read("package.json"));
const old = pkg.version;
const [major, minor, patch] = old.split(".").map(Number);
const next = arg === "major" ? `${major + 1}.0.0`
  : arg === "minor" ? `${major}.${minor + 1}.0`
  : arg === "patch" ? `${major}.${minor}.${patch + 1}`
  : /^\d+\.\d+\.\d+$/.test(arg ?? "") ? arg
  : null;
if (!next) {
  console.error("Usage: npm run bump -- <patch|minor|major|X.Y.Z>");
  process.exit(1);
}
if (next === old) {
  console.error(`Version is already ${old}`);
  process.exit(1);
}

pkg.version = next;
pkg.publishedVersion = next;
write("package.json", JSON.stringify(pkg, null, 2) + "\n");

const lock = JSON.parse(read("package-lock.json"));
lock.version = next;
lock.packages[""].version = next;
write("package-lock.json", JSON.stringify(lock, null, 2) + "\n");

const plugin = ".claude-plugin/plugin.json";
write(plugin, read(plugin).replace(`"version": "${old}"`, `"version": "${next}"`));

const docs = ["README.md", ...fs.readdirSync(path.join(root, "skill")).map((f) => `skill/${f}`)]
  .filter((f) => fs.statSync(path.join(root, f)).isFile());
for (const f of docs) {
  const text = read(f);
  const updated = text.split(`project-agent-memory@${old}`).join(`project-agent-memory@${next}`);
  if (updated !== text) write(f, updated);
}

console.log(`${old} -> ${next}. Commit, then push tag plugin-v${next} to publish npm or server-v${next} to publish the Docker image.`);
