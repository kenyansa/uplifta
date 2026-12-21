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
import { newId } from "./ids.ts";
import type { Assignments, FieldRecord } from "./records.ts";
import { countRecords, isSetUp, setUp, unlock, wipe, type Safe } from "./safe.ts";
import { comeBack, signIn, type SignedIn } from "./sign-in.ts";
import { queue, syncNow, type Api, type DeviceState, type Outgoing, type Track } from "./sync.ts";

export type Problem =
  | "signInFailed"
  | "syncFailed"
  | "deviceRevoked"
  | "updateTheApp"
  | "anotherOfficer"
  | "notOfficer"
  | null;
/** What a stop in sync says to the officer. */
const PROBLEMS: Partial<Record<string, Problem>> = {
  device_revoked: "deviceRevoked",
  update_the_app: "updateTheApp",
};
/** Left alone for this long, the app locks itself. */
const IDLE_MS = 5 * 60_000;

interface Open {
  safe: Safe;
  assignments: Assignments | null;
  records: readonly FieldRecord[];
  /** What the registry said of each record. */
  tracks: readonly Track[];
  /** What waits to be sent, refused ones included. */
  outbox: readonly Outgoing[];
  device: DeviceState | null;
}
interface Field {
  phase: "loading" | "new" | "locked" | "open";
  /** Somebody signed in a moment ago. */
  signedIn: boolean;
  waiting: number;
  online: boolean;
  problem: Problem;
  syncing: boolean;
  open: Open | null;
  signIn: () => Promise<void>;
  choosePin: (pin: string) => Promise<void>;
  /** How many tries are left, if it was wrong. */
  enterPin: (pin: string) => Promise<number | null>;
  lock: () => void;
  erase: () => Promise<void>;
  sync: () => Promise<void>;
  /** Keeps a record, or a correction of it, and drops the draft it was made from. */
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
  const [assignments, records, tracks, outbox, device] = await Promise.all([
    safe.get("assignments"),
    safe.all("record:"),
    safe.all("track:"),
    safe.all("out:"),
    safe.get("device"),
  ]);
  return {
    safe,
    assignments: (assignments ?? null) as Assignments | null,
    records: records as FieldRecord[],
    tracks: tracks as Track[],
    outbox: outbox as Outgoing[],
    device: (device ?? null) as DeviceState | null,
  };
}

/** The gateway, as this officer. Every change gets a key of its own: the registry knows repeats. */
const apiFor =
  (officer: SignedIn): Api =>
  async (method, path, body) => {
    const headers: Record<string, string> = { authorization: `Bearer ${officer.token}` };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["idempotency-key"] = newId();
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`/api${path}`, init);
    return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
  };

export function FieldProvider({ children }: { children: ReactNode }) {
  const [known, setKnown] = useState<{ exists: boolean; waiting: number } | null>(null);
  const [officer, setOfficer] = useState<SignedIn | undefined>();
  const [open, setOpen] = useState<Open | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [syncing, setSyncing] = useState(false);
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
      if (was !== null) setKnown({ exists: true, waiting: was.outbox.length });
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
    setSyncing(true);
    try {
      const { problem: stop } = await syncNow(into.safe, apiFor(as), as);
      setProblem(stop === null ? null : (PROBLEMS[stop] ?? "syncFailed"));
    } catch {
      setProblem("syncFailed");
    } finally {
      const contents = await contentsOf(into.safe);
      setOpen((now) => (now === null ? null : contents));
      setSyncing(false);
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
      waiting: open?.outbox.length ?? known?.waiting ?? 0,
      online,
      problem,
      syncing,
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
      sync: async () => {
        if (open === null) return;
        if (officer === undefined || officer.expiresAt - Date.now() < 20_000) await signIn();
        else await fetchInto(open, officer);
      },
      keep: async (record, draftKey) => {
        if (open === null) throw new Error("the phone is locked");
        await queue(open.safe, record, [draftKey]);
        const contents = await contentsOf(open.safe);
        setOpen((now) => (now === null ? null : contents));
      },
    };
  }, [known, officer, open, online, problem, syncing, lock, fetchInto]);

  return <FieldContext value={value}>{children}</FieldContext>;
}
