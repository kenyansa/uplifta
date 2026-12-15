import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { CrossIcon } from "./icons.tsx";
import { ToneMark, type Tone } from "./tone.tsx";

export interface ToastMessage {
  tone: Tone;
  title: ReactNode;
  description?: ReactNode;
}

interface Shown extends ToastMessage {
  id: number;
}

const AUTO_DISMISS_MS = 6000;

/** Problems stay until dismissed: a failed payment must not vanish unread. */
const STAYS: ReadonlySet<Tone> = new Set(["danger", "attention"]);

const ToastContext = createContext<((message: ToastMessage) => void) | undefined>(undefined);

/** Returns a function that shows a toast. Needs a ToastProvider above. */
export function useToast(): (message: ToastMessage) => void {
  const show = useContext(ToastContext);
  if (show === undefined) throw new Error("useToast needs a <ToastProvider> above it");
  return show;
}

function Toast(props: { toast: Shown; dismissLabel: string; onDismiss: (id: number) => void }) {
  const { toast, dismissLabel, onDismiss } = props;
  const [held, setHeld] = useState(false);
  const stays = STAYS.has(toast.tone);

  // Not while someone is pointing at it or has focus inside it.
  useEffect(() => {
    if (stays || held) return;
    const timer = setTimeout(() => {
      onDismiss(toast.id);
    }, AUTO_DISMISS_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [stays, held, toast.id, onDismiss]);

  const hold = () => {
    setHeld(true);
  };
  // Still held if focus leaves while the pointer stays, or the other way round.
  const release = (event: SyntheticEvent<HTMLElement>) => {
    setHeld(event.currentTarget.matches(":hover, :focus-within"));
  };
  return (
    <div
      onMouseEnter={hold}
      onMouseLeave={release}
      onFocus={hold}
      onBlur={release}
      className="pointer-events-auto flex w-full items-start gap-3 rounded-xl border border-forest/15 bg-white p-4 text-forest shadow-lg"
    >
      <span className="mt-1 flex">
        <ToneMark tone={toast.tone} />
      </span>
      <div className="grow">
        <p className="font-semibold">{toast.title}</p>
        {toast.description !== undefined && (
          <p className="text-sm text-forest/75">{toast.description}</p>
        )}
      </div>
      <button
        type="button"
        aria-label={dismissLabel}
        onClick={() => {
          onDismiss(toast.id);
        }}
        className="flex size-6 cursor-pointer items-center justify-center rounded-full hover:bg-forest hover:text-white"
      >
        <CrossIcon />
      </button>
    </div>
  );
}

export interface ToastProviderProps {
  /** Translated label for the button that closes a toast. */
  dismissLabel: string;
  children: ReactNode;
}

export function ToastProvider({ dismissLabel, children }: ToastProviderProps) {
  const [toasts, setToasts] = useState<readonly Shown[]>([]);
  const nextId = useRef(0);

  const show = useCallback((message: ToastMessage) => {
    const id = nextId.current++;
    setToasts((current) => [...current, { ...message, id }]);
  }, []);
  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const list = (urgent: boolean) =>
    toasts
      .filter((toast) => (toast.tone === "danger") === urgent)
      .map((toast) => (
        <Toast key={toast.id} toast={toast} dismissLabel={dismissLabel} onDismiss={dismiss} />
      ));

  return (
    <ToastContext value={show}>
      {children}
      {/* Both regions are always in the page: screen readers only announce
          changes to a live region they already know about. */}
      <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col gap-2 sm:left-auto sm:w-96">
        <div role="alert" className="flex flex-col gap-2">
          {list(true)}
        </div>
        <div role="status" className="flex flex-col gap-2">
          {list(false)}
        </div>
      </div>
    </ToastContext>
  );
}
