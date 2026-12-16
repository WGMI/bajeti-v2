"use client";

import { useState } from "react";
import { CloudOff, RotateCw, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConnectivity } from "@/lib/connectivity";

/** Explains offline mode while the API can't reach the database or the device is offline. */
export function OfflineBanner() {
  const { status, since, checkNow } = useConnectivity();
  const [checking, setChecking] = useState(false);

  if (status === "online") return null;

  const offline = status === "offline";
  const Icon = offline ? WifiOff : CloudOff;
  const sinceLabel = since
    ? new Date(since).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 md:px-6"
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-medium">
          {offline ? "You're offline." : "Bajeti can't reach its database."}
        </span>{" "}
        {`${sinceLabel ? `Since ${sinceLabel}. ` : ""}Anything already on screen stays visible, but changes can't be saved until it's back. This page refreshes by itself when it is.`}
      </p>
      <Button
        variant="outline"
        size="sm"
        className="h-7 border-amber-300 bg-transparent text-amber-900 hover:bg-amber-100"
        disabled={checking}
        onClick={async () => {
          setChecking(true);
          try {
            await checkNow();
          } finally {
            setChecking(false);
          }
        }}
      >
        <RotateCw className={checking ? "animate-spin" : undefined} aria-hidden />
        {checking ? "Checking…" : "Retry now"}
      </Button>
    </div>
  );
}
