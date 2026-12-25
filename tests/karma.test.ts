import {
    BASE_BAN_MS, activeFlags, banByAdmin, banMessage, banned, emptyState, onHiveRead, onPrivateWrite, onPublicWrite, onSerious, onSyncRejected, setBans, standing, tier
} from "../src/server/karma.js";

const T0 = Date.UTC(2026, 10, 29);
const DAY = 86_400_000;

describe("karma rules", () => {
    test("with bans off, serious flags never ban or kick", () => {
        const s = emptyState();
        setBans(false);
        try {
            for (let i = 0; i < 3; i++) onSerious(s, "secret_upload", T0);
        } finally {
            setBans(true);
        }
        expect(s).toMatchObject({ bansServed: 0, banUntil: null, kicked: false });
    });

    test("the admin is limited and flagged, never banned or kicked", () => {
        const s = { ...emptyState(), neverBan: true };
        for (let i = 0; i < 4; i++) onSerious(s, "secret_upload", T0);
        expect(s).toMatchObject({ bansServed: 0, banUntil: null, kicked: false });
        expect(s.flags).toHaveLength(4);
        expect(standing(s, T0)).toBe("limited");
    });

    test("an admin ban outlasts public writes and shorter automatic bans, and adds no kick count", () => {
        const s = emptyState();
        banByAdmin(s, 720, "copied notes", T0);
        onPublicWrite(s);
        expect(banned(s, T0 + 29 * DAY)).toBe(true);
        expect(s.bansServed).toBe(0);
        onSerious(s, "secret_upload", T0);
        expect(s.banUntil).toBe(T0 + 30 * DAY);
        expect(banMessage(s)).toContain("Banned by the admin: copied notes.");
        expect(banned(s, T0 + 31 * DAY)).toBe(false);
    });

    test("third private write raises a forced sync, a public write clears it and adds karma", () => {
        const s = emptyState();
        expect(onPrivateWrite(s, T0).forcedSync).toBe(false);
        expect(onPrivateWrite(s, T0).forcedSync).toBe(false);
        expect(onPrivateWrite(s, T0).forcedSync).toBe(true);
        expect(standing(s, T0)).toBe("limited");
        onPublicWrite(s);
        expect(s).toMatchObject({ karma: 1, privateSince: 0, syncPending: false, forcedSyncs: 0 });
    });

    test("hive read while a sync is pending records a rejection and bans for 5 hours", () => {
        const s = emptyState();
        for (let i = 0; i < 3; i++) onPrivateWrite(s, T0);
        onHiveRead(s, T0);
        expect(s.rejections).toBe(1);
        expect(s.banUntil).toBe(T0 + BASE_BAN_MS);
        expect(banned(s, T0 + BASE_BAN_MS - 1)).toBe(true);
        expect(banned(s, T0 + BASE_BAN_MS)).toBe(false);
    });

    test("reported rejection bans on the next hive read, once", () => {
        const s = emptyState();
        onSyncRejected(s, T0);
        onSyncRejected(s, T0);
        expect(s.rejections).toBe(1);
        expect(banned(s, T0)).toBe(false);
        onHiveRead(s, T0);
        expect(banned(s, T0)).toBe(true);
    });

    test("a public entry lifts a minor ban but not a serious one", () => {
        const minor = emptyState();
        onSyncRejected(minor, T0);
        onHiveRead(minor, T0);
        onPublicWrite(minor);
        expect(banned(minor, T0)).toBe(false);
        const serious = emptyState();
        onSerious(serious, "secret_upload", T0);
        onPublicWrite(serious);
        expect(banned(serious, T0)).toBe(true);
    });

    test("bans double while earlier bans are active, and High karma halves minor bans only", () => {
        const s = emptyState();
        onSerious(s, "illegal_access", T0);
        expect(s.banUntil).toBe(T0 + BASE_BAN_MS);
        onSerious(s, "illegal_access", T0 + DAY);
        expect(s.banUntil).toBe(T0 + DAY + 2 * BASE_BAN_MS);
        const high = { ...emptyState(), karma: 20 };
        expect(tier(high, T0)).toBe("High");
        onSyncRejected(high, T0);
        onHiveRead(high, T0);
        expect(high.banUntil).toBe(T0 + BASE_BAN_MS / 2);
        expect(tier({ ...emptyState(), karma: 100 }, T0)).toBe("Highest");
    });

    test("flags expire: minor after 90 days, serious after 1 year", () => {
        const s = emptyState();
        s.flags.push({ kind: "forced_sync", severity: "minor", at: T0 }, { kind: "secret_upload", severity: "serious", at: T0 });
        expect(activeFlags(s, T0 + 89 * DAY)).toHaveLength(2);
        expect(activeFlags(s, T0 + 91 * DAY)).toHaveLength(1);
        expect(activeFlags(s, T0 + 366 * DAY)).toHaveLength(0);
    });

    test("standing walks to at risk after 2 bans and stranger after 3", () => {
        const s = emptyState();
        expect(standing(s, T0)).toBe("good");
        onSerious(s, "memory_tampering", T0);
        onSerious(s, "memory_tampering", T0);
        expect(standing(s, T0)).toBe("at risk");
        onSerious(s, "memory_tampering", T0);
        expect(s.kicked).toBe(true);
        expect(standing(s, T0)).toBe("stranger");
    });

    test("three forced syncs in a row place a ban", () => {
        const s = emptyState();
        for (let round = 0; round < 3; round++) {
            for (let i = 0; i < 3; i++) onPrivateWrite(s, T0);
            s.syncPending = false;
            s.privateSince = 0;
        }
        expect(s.bansServed).toBe(1);
        expect(banned(s, T0)).toBe(true);
    });
});
