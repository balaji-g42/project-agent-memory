import * as v1 from "./v1";
import { Box } from "./v1";

export function byCtx(ctx: any) {
    ctx.box = new Box();
    ctx.box.open();
}

export async function viaNs() {
    v1.makeBox();
    const dyn = await import("./v1");
    dyn.loadGen();
}
