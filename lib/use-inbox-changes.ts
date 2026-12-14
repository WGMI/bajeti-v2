"use client";

import { useEffect, useRef } from "react";

const CHECK_INTERVAL_MS = 2 * 60 * 1000;

/**
 * Calls `onChange` when the SMS inbox changes (for example, when the phone uploads),
 * checking a tiny version endpoint on focus and every two minutes while the page is visible.
 */
export function useInboxChanges(onChange: () => void, enabled = true) {
  const callback = useRef(onChange);
  useEffect(() => { callback.current = onChange; }, [onChange]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let last: string | null = null;
    let checking = false;
    async function check() {
      if (checking || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const res = await fetch("/api/sms/inbox/version", { cache: "no-store" });
        if (!res.ok) return;
        const { version } = await res.json() as { version: string };
        if (active && last !== null && version !== last) callback.current();
        last = version;
      } catch {
        // Offline or signed out: try again on the next check.
      } finally {
        checking = false;
      }
    }
    void check();
    const timer = setInterval(check, CHECK_INTERVAL_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled]);
}
