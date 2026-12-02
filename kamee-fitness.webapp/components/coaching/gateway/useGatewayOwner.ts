"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createBrowserSupabase } from "@/lib/supabase/browser";
import { subscribeAuthBoundary } from "@/lib/auth-boundary";

/** Retire this mounted surface permanently; a new account needs fresh server authorization. */
export function useGatewayOwner(ownerId: string, clear: () => void) {
  const [db] = useState(createBrowserSupabase);
  const [retired, setRetired] = useState(false);
  const surface = useRef<HTMLElement | null>(null);
  const lifetime = useRef({ active: true, generation: 0 });
  const live = useCallback((generation: number) =>
    lifetime.current.active && lifetime.current.generation === generation, []);
  const retire = useCallback(() => {
    if (!lifetime.current.active) return;
    lifetime.current.active = false;
    lifetime.current.generation++;
    if (surface.current) surface.current.hidden = true;
    clear();
    setRetired(true);
  }, [clear]);
  const capture = useCallback(() => lifetime.current.active ? lifetime.current.generation : null, []);
  const setSurface = useCallback((element: HTMLElement | null) => { surface.current = element; }, []);

  useEffect(() => {
    const current = lifetime.current;
    current.active = true;
    const stop = subscribeAuthBoundary(retire);
    const auth = db.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT" || !session || session.user.id !== ownerId) retire();
    });
    return () => {
      stop();
      auth.data.subscription.unsubscribe();
      current.active = false;
      current.generation++;
    };
  }, [db, ownerId, retire]);

  const verify = useCallback(async (generation: number) => {
    if (!live(generation)) return false;
    try {
      const { data, error } = await db.auth.getUser();
      if (!live(generation)) return false;
      if (error || data.user?.id !== ownerId) { retire(); return false; }
      return true;
    } catch {
      if (live(generation)) retire();
      return false;
    }
  }, [db, live, ownerId, retire]);

  const request = useCallback(async (generation: number, path: string, init?: RequestInit): Promise<unknown | undefined> => {
    if (!(await verify(generation)) || !live(generation)) return undefined;
    const response = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
    if (!live(generation)) return undefined;
    if (!response.ok) throw new Error("Test request unavailable");
    const value: unknown = await response.json();
    if (!live(generation)) return undefined;
    if (!(await verify(generation)) || !live(generation)) return undefined;
    return value;
  }, [live, verify]);

  return useMemo(() => ({ retired, setSurface, capture, live, request, verify }), [retired, setSurface, capture, live, request, verify]);
}
