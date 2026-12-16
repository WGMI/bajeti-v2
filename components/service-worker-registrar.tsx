"use client";

import { useEffect } from "react";
import { useAuth } from "@clerk/nextjs";

/**
 * Registers the offline service worker (public/sw.js) in production, and tells it to drop
 * cached dashboard pages whenever Clerk confirms nobody is signed in. While offline Clerk
 * never finishes loading, so cached pages are kept for the signed-in user.
 */
export function ServiceWorkerRegistrar() {
  const { isLoaded, userId } = useAuth();

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("[sw] registration failed", error);
    });
  }, []);

  useEffect(() => {
    if (!isLoaded || userId || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.ready
      .then((registration) => registration.active?.postMessage({ type: "clear-user-pages" }))
      .catch(() => {});
  }, [isLoaded, userId]);

  return null;
}
