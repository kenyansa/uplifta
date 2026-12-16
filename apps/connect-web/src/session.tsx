import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { renew, signIn, signOut } from "./api.ts";

interface Session {
  /** `loading` until the first answer: show neither "Sign in" nor a name before that. */
  state: "loading" | "guest" | "donor";
  email: string;
  signIn: (link: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === undefined) throw new Error("useSession needs a <SessionProvider> above it");
  return session;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const queries = useQueryClient();
  const [email, setEmail] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let current = true;
    renew().then(
      (found) => {
        // Not if they have signed in meanwhile.
        if (current) setEmail((known) => known ?? found ?? null);
      },
      () => {
        if (current) setEmail((known) => known ?? null);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  const enter = useCallback(
    async (link: string) => {
      const found = await signIn(link);
      // Whoever was signed in before, this is someone else's page now.
      queries.clear();
      setEmail(found);
    },
    [queries],
  );
  const leave = useCallback(async () => {
    await signOut();
    queries.clear();
    setEmail(null);
  }, [queries]);

  const value = useMemo(
    () =>
      ({
        state: email === undefined ? "loading" : email === null ? "guest" : "donor",
        email: email ?? "",
        signIn: enter,
        signOut: leave,
      }) as const,
    [email, enter, leave],
  );
  return <SessionContext value={value}>{children}</SessionContext>;
}
