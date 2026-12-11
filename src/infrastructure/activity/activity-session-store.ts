import { randomBytes } from "node:crypto";

import type { UserId } from "../../domain/campaign/core/ids.js";

export interface ActivitySession {
  readonly userId: UserId;
  readonly guildId: string;
  readonly username: string;
  readonly displayName: string;
  readonly launchCampaignId: string | null;
  readonly expiresAt: number;
}

export interface ActivitySessionLimits {
  readonly lifetimeMs: number;
  // Total sessions held. When full, the oldest session is let go rather than refusing a new login.
  readonly maxSessions: number;
  // Sessions one user may hold at once. A new login past this replaces that user's oldest session.
  readonly maxSessionsPerUser: number;
  // Logins one user may complete per window.
  readonly loginsPerUserPerWindow: number;
  // Discord token exchanges the whole server may start per window. Behind the tunnel every
  // request comes from one address, so this bounds outbound Discord calls instead of a per-IP limit.
  readonly exchangesPerWindow: number;
  readonly windowMs: number;
}

export const defaultActivitySessionLimits: ActivitySessionLimits = {
  lifetimeMs: 60 * 60 * 1000,
  maxSessions: 5000,
  maxSessionsPerUser: 2,
  loginsPerUserPerWindow: 10,
  exchangesPerWindow: 120,
  windowMs: 60 * 1000,
};

interface Window { start: number; count: number }

export class ActivitySessionStore {
  // Insertion order is age order: Map iterates oldest first.
  private readonly sessions = new Map<string, ActivitySession>();
  private readonly logins = new Map<string, Window>();
  private exchanges: Window = { start: 0, count: 0 };

  public constructor(
    private readonly limits: ActivitySessionLimits = defaultActivitySessionLimits,
    private readonly now: () => number = () => Date.now(),
  ) {}

  public get size(): number {
    return this.sessions.size;
  }

  // Called before contacting Discord. False means the server is over its exchange budget.
  public tryStartExchange(): boolean {
    const now = this.now();
    if (now - this.exchanges.start >= this.limits.windowMs) this.exchanges = { start: now, count: 0 };
    if (this.exchanges.count >= this.limits.exchangesPerWindow) return false;
    this.exchanges.count += 1;
    return true;
  }

  // Null when this user has logged in too often this window.
  public create(session: Omit<ActivitySession, "expiresAt">): { readonly token: string; readonly session: ActivitySession } | null {
    const now = this.now();
    this.sweep(now);
    const key = `${session.guildId}:${session.userId}`;
    const window = this.logins.get(key);
    if (window === undefined || now - window.start >= this.limits.windowMs) this.logins.set(key, { start: now, count: 1 });
    else if (window.count >= this.limits.loginsPerUserPerWindow) return null;
    else window.count += 1;

    const own = [...this.sessions].filter(([, held]) => held.userId === session.userId && held.guildId === session.guildId);
    for (const [token] of own.slice(0, Math.max(0, own.length - this.limits.maxSessionsPerUser + 1))) this.sessions.delete(token);
    while (this.sessions.size >= this.limits.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    const stored = { ...session, expiresAt: now + this.limits.lifetimeMs };
    this.sessions.set(token, stored);
    return { token, session: stored };
  }

  public get(token: string): ActivitySession | null {
    const session = this.sessions.get(token);
    if (session === undefined) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  public clear(): void {
    this.sessions.clear();
    this.logins.clear();
  }

  private sweep(now: number): void {
    for (const [token, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(token);
    for (const [key, window] of this.logins) if (now - window.start >= this.limits.windowMs) this.logins.delete(key);
  }
}
