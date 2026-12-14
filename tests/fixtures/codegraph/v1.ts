export class Box {
    open() {}
}

export class Gen<T> {
    run() {}
}

export const box = new Box();

export function makeBox(): Box {
    return new Box();
}

export async function loadGen(): Promise<Gen<number>> {
    return new Gen();
}
