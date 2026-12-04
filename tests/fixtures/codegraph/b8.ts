import { log } from "winston";

function act() {}

export function run(act: () => void) {
    act();
    log();
}
