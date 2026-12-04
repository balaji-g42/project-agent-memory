import { readFileSync } from "node:fs";

function read(): Partial<BuildFlags> {
    try {
        return JSON.parse(readFileSync(new URL("./build-flags.json", import.meta.url), "utf8"));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
    }
}

export type BuildFlags = { bans: boolean; secretScan: boolean };
export const buildFlags: BuildFlags = { bans: true, secretScan: true, ...read() };
