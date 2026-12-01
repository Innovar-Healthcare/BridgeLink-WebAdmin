/**
 * The shared Auto Logout record: when someone last used each server, and the
 * server's Auto Logout setting, kept in localStorage so every tab on a server reads and
 * writes the same clock. The idle timer in a running tab records activity here and times
 * idleness against it, so activity in one tab keeps the others logged in; and the app shell
 * checks it on every page load, before it renders anything or calls the server, so a tab
 * opened, reloaded or restored after the interval has passed goes to the login page instead.
 *
 * localStorage, not sessionStorage, for the same reason as lib/pending-password-change.ts: a
 * new tab starts with a blank sessionStorage and resumes from the per-server login cookie, so
 * a per-tab clock would be absent exactly when it is needed.
 *
 * **Every read fails open.** Unavailable storage, a corrupt value or a missing entry reads as
 * not expired, and a failed write is ignored: the tab carries on as it did before this
 * existed, and the server's own session timeout still applies. Logging out on a storage error
 * would instead lock out a browser that blocks storage.
 */
import { logWarn } from "@/lib/dev-logger";

const IDLE_KEY = "bl-session-idle-v1";

interface IdleEntry {
  /** Epoch ms of the last recorded activity on this server, in any tab. */
  lastActivity: number;
  /** The server's Auto Logout setting, remembered for the next page load. */
  enabled: boolean;
  minutes: number;
}

type IdleRecord = Record<string, IdleEntry>;

/**
 * Canonical origin for keying the record: scheme + lowercased host + port, no path or
 * trailing slash. The login page has whatever the user typed, while the new-tab path has
 * what /api/auth/whoami returned, so both must land on one entry.
 *
 * Deliberately a local copy of the rule in `canonicalOrigin` (lib/pending-password-change.ts)
 * and `normalizeBlOrigin` (lib/server-allowlist.ts, the authority), for the reason given
 * there: that module is the server-side SSRF gate and this one runs in the browser. Keep the
 * three in step if the rule ever changes.
 */
function canonicalOrigin(serverUrl: string): string {
  try {
    const u = new URL(serverUrl.trim());
    return `https://${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return serverUrl.trim();
  }
}

function isEntry(value: unknown): value is IdleEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.lastActivity === "number" &&
    Number.isFinite(v.lastActivity) &&
    typeof v.enabled === "boolean" &&
    typeof v.minutes === "number"
  );
}

/** The whole record; empty when storage is unavailable or the value is corrupt. */
function readAll(): IdleRecord {
  let raw: string | null;
  try {
    raw = localStorage.getItem(IDLE_KEY);
  } catch (e) {
    logWarn("IdleSession", "Failed to read the Auto Logout record", e);
    return {};
  }
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as IdleRecord;
  } catch (e) {
    logWarn("IdleSession", "Failed to parse the Auto Logout record", e);
    return {};
  }
}

function readEntry(serverUrl: string): IdleEntry | undefined {
  const entry = readAll()[canonicalOrigin(serverUrl)];
  return isEntry(entry) ? entry : undefined;
}

/** Update one server's entry, keeping every other server's. */
function writeEntry(serverUrl: string, update: (current: IdleEntry | undefined) => IdleEntry) {
  if (typeof window === "undefined") return;
  const all = readAll();
  const origin = canonicalOrigin(serverUrl);
  const current = isEntry(all[origin]) ? all[origin] : undefined;
  try {
    localStorage.setItem(IDLE_KEY, JSON.stringify({ ...all, [origin]: update(current) }));
  } catch (e) {
    logWarn("IdleSession", "Failed to write the Auto Logout record", e);
  }
}

/** Record activity on the server now. Called by the idle timer, throttled. */
export function recordActivity(serverUrl: string): void {
  const now = Date.now();
  writeEntry(serverUrl, (current) => ({
    enabled: current?.enabled ?? false,
    minutes: current?.minutes ?? 0,
    lastActivity: now,
  }));
}

/**
 * Remember the server's Auto Logout setting, so the app shell can check it on the next page
 * load before the settings have been read. Starts the clock now when the server has no entry
 * yet, as `startFreshSession` would, and when Auto Logout has just been turned on: while it
 * was off nothing recorded activity, so the stored time is only the login time, and timing
 * against it would log out whoever just saved the setting. Otherwise keeps the recorded time.
 */
export function rememberAutoLogout(serverUrl: string, enabled: boolean, minutes: number): void {
  writeEntry(serverUrl, (current) => ({
    lastActivity: current && (current.enabled || !enabled) ? current.lastActivity : Date.now(),
    enabled,
    minutes,
  }));
}

/**
 * Start a fresh activity time for the server, keeping its remembered setting. Called whenever
 * a session is saved, so logging in again after an automatic logout does not log straight
 * back out.
 */
export function startFreshSession(serverUrl: string): void {
  recordActivity(serverUrl);
}

/**
 * Whether the server's session has sat idle past its Auto Logout interval, counting activity
 * in every tab. False when Auto Logout is off, the interval is not positive, nothing is
 * remembered for the server, or the record cannot be read.
 */
export function isIdleExpired(serverUrl: string): boolean {
  if (typeof window === "undefined") return false;
  const entry = readEntry(serverUrl);
  if (!entry || !entry.enabled || !(entry.minutes > 0)) return false;
  return Date.now() - entry.lastActivity >= entry.minutes * 60_000;
}
