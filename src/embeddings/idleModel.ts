const IDLE_MS = 5 * 60_000;

export const LOW_MEMORY_SESSION = { enableCpuMemArena: false, enableMemPattern: false };

export function idleModel<T>(load: () => Promise<{ model: T; dispose: () => Promise<unknown> }>, idleMs = IDLE_MS) {
    let loaded: ReturnType<typeof load> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let active = 0;

    const free = () => {
        const old = loaded;
        loaded = undefined;
        old?.then(({ dispose }) => dispose()).catch(err => console.error(`Freeing a model failed: ${(err as Error).message}`));
    };

    return async <R>(work: (model: T) => Promise<R>): Promise<R> => {
        clearTimeout(timer);
        active++;
        try {
            loaded ??= load().catch(err => {
                loaded = undefined;
                throw err;
            });
            return await work((await loaded).model);
        } finally {
            if (--active === 0 && loaded) timer = setTimeout(free, idleMs).unref();
        }
    };
}
