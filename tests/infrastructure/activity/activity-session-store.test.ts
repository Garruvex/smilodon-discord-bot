import { describe, expect, it } from "vitest";

import { ActivitySessionStore, defaultActivitySessionLimits } from "../../../src/infrastructure/activity/activity-session-store.js";

const base = { guildId: "100000000000000001", username: "u", displayName: "U", launchCampaignId: null };
const user = (id: string): typeof base & { userId: string } => ({ ...base, userId: id });

describe("ActivitySessionStore", () => {
  it("keeps at most the per-user number of sessions, replacing the oldest", () => {
    const store = new ActivitySessionStore({ ...defaultActivitySessionLimits, maxSessionsPerUser: 2 });
    const first = store.create(user("1"))!;
    const second = store.create(user("1"))!;
    const third = store.create(user("1"))!;
    expect(store.get(first.token)).toBeNull();
    expect(store.get(second.token)).not.toBeNull();
    expect(store.get(third.token)).not.toBeNull();
    expect(store.size).toBe(2);
  });

  it("evicts the oldest session when full instead of refusing logins", () => {
    const store = new ActivitySessionStore({ ...defaultActivitySessionLimits, maxSessions: 2 });
    const a = store.create(user("1"))!;
    store.create(user("2"));
    const c = store.create(user("3"));
    expect(c).not.toBeNull();
    expect(store.get(a.token)).toBeNull();
    expect(store.size).toBe(2);
  });

  it("rate-limits logins per user within a window", () => {
    let now = 0;
    const store = new ActivitySessionStore({ ...defaultActivitySessionLimits, loginsPerUserPerWindow: 2, windowMs: 1000 }, () => now);
    expect(store.create(user("1"))).not.toBeNull();
    expect(store.create(user("1"))).not.toBeNull();
    expect(store.create(user("1"))).toBeNull();
    expect(store.create(user("2"))).not.toBeNull();
    now = 1000;
    expect(store.create(user("1"))).not.toBeNull();
  });

  it("bounds Discord token exchanges per window", () => {
    let now = 0;
    const store = new ActivitySessionStore({ ...defaultActivitySessionLimits, exchangesPerWindow: 2, windowMs: 1000 }, () => now);
    expect(store.tryStartExchange()).toBe(true);
    expect(store.tryStartExchange()).toBe(true);
    expect(store.tryStartExchange()).toBe(false);
    now = 1000;
    expect(store.tryStartExchange()).toBe(true);
  });

  it("expires sessions after their lifetime", () => {
    let now = 0;
    const store = new ActivitySessionStore({ ...defaultActivitySessionLimits, lifetimeMs: 10 }, () => now);
    const created = store.create(user("1"))!;
    now = 10;
    expect(store.get(created.token)).toBeNull();
  });
});
