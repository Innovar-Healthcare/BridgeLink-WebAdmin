"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { inactivityLogout } from "@/lib/api-client";
import { getSession } from "@/lib/auth";
import { useServerInfo } from "@/lib/hooks/use-server-info";
import { isIdleExpired, recordActivity, rememberAutoLogout } from "@/lib/idle-session";
import { clearClientCaches } from "@/lib/logout";

const ACTIVITY_EVENTS: Array<keyof WindowEventMap> = [
  "mousemove",
  "mousedown",
  "keydown",
  "scroll",
  "touchstart",
];

/** Minimum ms between activity timestamp updates to avoid excessive writes. */
const THROTTLE_MS = 5_000;

/** How often (ms) to check whether the idle timeout has been exceeded. */
const CHECK_INTERVAL_MS = 30_000;

/**
 * End a session that sat idle past its Auto Logout interval: send the inactivity logout,
 * which the server audits as "Logged out due to inactivity", clear every client cache and go
 * to the login page. A failed logout is ignored, since the proxy removes the login cookie
 * whatever the server answers. The idle timer and the app shell's page-load check both run
 * this, so the two cannot drift apart.
 *
 * `serverUrl` is for a tab with no session yet, as in `inactivityLogout`.
 */
export async function endIdleSession(
  router: { replace: (href: string) => void },
  serverUrl?: string
): Promise<void> {
  try {
    await inactivityLogout(serverUrl);
  } catch {
    // ignore — clear session regardless
  }
  clearClientCaches();
  router.replace("/login");
}

/**
 * Monitors user activity and auto-logs out after the server-configured idle interval.
 * No-op when auto-logout is disabled in server settings.
 *
 * Idleness is timed against the shared record in lib/idle-session.ts rather than a clock of
 * this tab's own, so activity in any tab on the same server keeps every tab logged in, and the
 * setting is remembered there for the app shell's check on the next page load.
 */
export function useIdleLogout() {
  const { autoLogoutEnabled, autoLogoutMinutes } = useServerInfo();
  const router = useRouter();

  const lastUpdateRef = useRef(0);
  const loggingOutRef = useRef(false);

  useEffect(() => {
    const sessionServer = getSession()?.serverUrl;
    // The settings have not been read yet, or there is no session to time.
    if (!sessionServer || autoLogoutEnabled === undefined) return;
    const serverUrl: string = sessionServer;

    rememberAutoLogout(serverUrl, autoLogoutEnabled, autoLogoutMinutes ?? 0);
    if (!autoLogoutEnabled || !autoLogoutMinutes || autoLogoutMinutes <= 0) return;

    function resetActivity() {
      const now = Date.now();
      if (now - lastUpdateRef.current < THROTTLE_MS) return;
      lastUpdateRef.current = now;
      recordActivity(serverUrl);
    }

    async function performLogout() {
      if (loggingOutRef.current) return;
      loggingOutRef.current = true;
      await endIdleSession(router);
    }

    function checkIdle() {
      if (loggingOutRef.current) return;
      if (isIdleExpired(serverUrl)) {
        void performLogout();
      }
    }

    // Attach activity listeners
    for (const evt of ACTIVITY_EVENTS) {
      window.addEventListener(evt, resetActivity, { passive: true });
    }

    // Check once straight away, so a shortened interval takes effect at once, then
    // periodically.
    checkIdle();
    const intervalId = setInterval(checkIdle, CHECK_INTERVAL_MS);

    return () => {
      for (const evt of ACTIVITY_EVENTS) {
        window.removeEventListener(evt, resetActivity);
      }
      clearInterval(intervalId);
    };
  }, [autoLogoutEnabled, autoLogoutMinutes, router]);
}
