// The state of the app: locked or not, what is on the phone, and the network.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { downloadAssignments } from "./download.ts";
import type { Assignments, FieldRecord } from "./records.ts";
import { recordKey } from "./records.ts";
import { countRecords, isSetUp, setUp, unlock, wipe, type Safe } from "./safe.ts";
import { comeBack, signIn, type SignedIn } from "./sign-in.ts";

export type Problem = "signInFailed" | "downloadFailed" | "anotherOfficer" | "notOfficer" | null;
/** Left alone for this long, the app locks itself. */
const IDLE_MS = 5 * 60_000;

interface Open {
  safe: Safe;
  assignments: Assignments | null;
  records: readonly FieldRecord[];
}
interface Field {
  phase: "loading" | "new" | "locked" | "open";
  /** Somebody signed in a moment ago. */
  signedIn: boolean;
  waiting: number;
  online: boolean;
  problem: Problem;
  downloading: boolean;
  open: Open | null;
  signIn: () => Promise<void>;
  choosePin: (pin: string) => Promise<void>;
  /** How many tries are left, if it was wrong. */
  enterPin: (pin: string) => Promise<number | null>;
  lock: () => void;
  erase: () => Promise<void>;
  download: () => Promise<void>;
  /** Keeps a record for good, and drops the draft it was made from. */
  keep: (record: FieldRecord, draftKey: string) => Promise<void>;
}

const FieldContext = createContext<Field | undefined>(undefined);
export function useField(): Field {
  const field = useContext(FieldContext);
  if (field === undefined) throw new Error("useField needs a <FieldProvider> above it");
  return field;
}
/** What is on the phone. Only for pages that are shown while it is unlocked. */
export function useOpen(): Open {
  const { open } = useField();
  if (open === null) throw new Error("the phone is locked");
  return open;
}

// Outside React, which may mount things twice: a sign-in code works once.
const started = Promise.all([
  isSetUp(),
  countRecords(),
  comeBack().then(
    (officer) => ({ officer, failed: false }),
    () => ({ officer: undefined, failed: true }),
  ),
]);
started.catch(() => undefined);

async function contentsOf(safe: Safe): Promise<Open> {
  const [assignments, records] = await Promise.all([safe.get("assignments"), safe.all("record:")]);
  return {
    safe,
    assignments: (assignments ?? null) as Assignments | null,
    records: records as FieldRecord[],
  };
}

export function FieldProvider({ children }: { children: ReactNode }) {
  const [known, setKnown] = useState<{ exists: boolean; waiting: number } | null>(null);
  const [officer, setOfficer] = useState<SignedIn | undefined>();
  const [open, setOpen] = useState<Open | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [downloading, setDownloading] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    void started.then(([exists, waiting, came]) => {
      setKnown({ exists, waiting });
      setOfficer(came.officer);
      if (came.failed) setProblem("signInFailed");
    });
    const changed = () => {
      setOnline(navigator.onLine);
    };
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, []);

  const lock = useCallback(() => {
    setOpen((was) => {
      if (was !== null) setKnown({ exists: true, waiting: was.records.length });
      return null;
    });
  }, []);

  // A phone that lies about must not stay open. Timers sleep with the screen,
  // so the time is looked at again when somebody comes back.
  const isOpen = open !== null;
  useEffect(() => {
    if (!isOpen) return;
    let last = Date.now();
    const check = () => {
      if (Date.now() - last >= IDLE_MS) lock();
    };
    const used = () => {
      check();
      last = Date.now();
    };
    const timer = setInterval(check, 10_000);
    const events = ["pointerdown", "keydown"] as const;
    for (const name of events) window.addEventListener(name, used, true);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      for (const name of events) window.removeEventListener(name, used, true);
      document.removeEventListener("visibilitychange", check);
    };
  }, [isOpen, lock]);

  const fetchInto = useCallback(async (into: Open, as: SignedIn): Promise<void> => {
    if (!as.roles.includes("field_officer")) {
      setProblem("notOfficer");
      return;
    }
    // What one officer took down is not for another to send.
    if (into.assignments !== null && into.assignments.officerId !== as.id) {
      setProblem("anotherOfficer");
      return;
    }
    setDownloading(true);
    try {
      const assignments = await downloadAssignments(as);
      await into.safe.put("assignments", assignments);
      setOpen((now) => (now === null ? null : { ...now, assignments }));
      setProblem(null);
    } catch {
      setProblem("downloadFailed");
    } finally {
      setDownloading(false);
    }
  }, []);

  const value = useMemo<Field>(() => {
    const enter = async (safe: Safe) => {
      const contents = await contentsOf(safe);
      setOpen(contents);
      if (officer !== undefined) void fetchInto(contents, officer);
    };
    return {
      phase: known === null ? "loading" : open !== null ? "open" : known.exists ? "locked" : "new",
      signedIn: officer !== undefined,
      waiting: open?.records.length ?? known?.waiting ?? 0,
      online,
      problem,
      downloading,
      open,
      signIn,
      choosePin: async (pin) => enter(await setUp(pin)),
      enterPin: async (pin) => {
        const result = await unlock(pin);
        if ("left" in result) {
          if (result.left === 0) {
            setOfficer(undefined);
            setKnown({ exists: false, waiting: 0 });
          }
          return result.left;
        }
        await enter(result);
        return null;
      },
      lock,
      erase: async () => {
        await wipe();
        setOpen(null);
        setOfficer(undefined);
        setProblem(null);
        setKnown({ exists: false, waiting: 0 });
      },
      download: async () => {
        if (open === null) return;
        if (officer === undefined || officer.expiresAt - Date.now() < 20_000) await signIn();
        else await fetchInto(open, officer);
      },
      keep: async (record, draftKey) => {
        if (open === null) throw new Error("the phone is locked");
        await open.safe.put(recordKey(record), record, [draftKey]);
        setOpen((now) => (now === null ? null : { ...now, records: [...now.records, record] }));
      },
    };
  }, [known, officer, open, online, problem, downloading, lock, fetchInto]);

  return <FieldContext value={value}>{children}</FieldContext>;
}
