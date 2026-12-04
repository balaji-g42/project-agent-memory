import { box, Box, Gen, makeBox, loadGen } from "./v1";

export function log() {}

export function use() {
    box.open();
    console.log("x");
}

export function generic(g: Gen<number>) {
    g.run();
}

class Holder {
    constructor(private kept: Box) {}
    first() {
        this.kept.open();
    }
}

export async function byRet() {
    makeBox().open();
    const g = await loadGen();
    g.run();
}
