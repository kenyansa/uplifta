import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { signIn, signOut, start, type Staff } from "./auth.ts";

interface Session {
  /** `loading` until we know: show neither the app nor the sign-in page before that. */
  state: "loading" | "guest" | "staff";
  /** Why they have to sign in, if it is not simply the first time. */
  problem: "ended" | "failed" | null;
  staff: Staff;
  signIn: () => Promise<void>;
  signOut: () => void;
}
const NOBODY: Staff = { id: "", roles: [], countries: [], programmes: [] };

const SessionContext = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === undefined) throw new Error("useSession needs a <SessionProvider> above it");
  return session;
}

// Outside React, which may mount things twice: a sign-in code works once.
let ended: () => void = () => undefined;
const started = start(() => {
  ended();
});
// It may fail before the first page is there. The provider below says so then.
started.catch(() => undefined);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queries = useQueryClient();
  const [staff, setStaff] = useState<Staff | null | undefined>(undefined);
  const [problem, setProblem] = useState<Session["problem"]>(null);

  useEffect(() => {
    let current = true;
    ended = () => {
      // Whoever signs in next must not see what this person saw.
      queries.clear();
      setProblem("ended");
      setStaff(null);
    };
    started.then(
      (found) => {
        if (current) setStaff(found ?? null);
      },
      () => {
        if (!current) return;
        setProblem("failed");
        setStaff(null);
      },
    );
    return () => {
      current = false;
    };
  }, [queries]);

  const value = useMemo<Session>(
    () => ({
      state: staff === undefined ? "loading" : staff === null ? "guest" : "staff",
      problem,
      staff: staff ?? NOBODY,
      signIn,
      signOut,
    }),
    [staff, problem],
  );
  return <SessionContext value={value}>{children}</SessionContext>;
}
