// Before the phone is open: signing in the first time, choosing a PIN, and
// entering it.
import { Button, Card, Input, Logo } from "@uplifta/ui";
import { useState } from "react";
import { useField } from "../field.tsx";
import { Note, Page } from "../parts.tsx";
import { isPin } from "../safe.ts";
import { useText } from "../text.ts";

const PIN_INPUT = {
  type: "password",
  inputMode: "numeric",
  autoComplete: "off",
  maxLength: 12,
} as const;

export function Welcome({ wiped }: { wiped: boolean }) {
  const { signIn, problem } = useField();
  const text = useText();
  const [leaving, setLeaving] = useState(false);
  return (
    <Page title={text.appName}>
      {wiped && <Note tone="danger">{text.wiped}</Note>}
      {problem === "signInFailed" && <Note tone="danger">{text.signInFailed}</Note>}
      <Card>
        <div className="flex flex-col gap-4">
          <Logo variant="full" height={80} />
          <p>{text.welcome}</p>
          <p>{text.signInFirst}</p>
          <Button
            pending={leaving}
            onClick={() => {
              setLeaving(true);
              void signIn();
            }}
          >
            {text.signIn}
          </Button>
        </div>
      </Card>
    </Page>
  );
}

export function ChoosePin() {
  const { choosePin } = useField();
  const text = useText();
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<{ pin?: string; again?: string; other?: string }>({});
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!isPin(pin)) {
      setError({ pin: text.pinShape });
      return;
    }
    if (pin !== again) {
      setError({ again: text.pinsDiffer });
      return;
    }
    setError({});
    setBusy(true);
    try {
      await choosePin(pin);
    } catch {
      setError({ other: text.notKept });
      setBusy(false);
    }
  };
  return (
    <Page title={text.choosePin}>
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          {...PIN_INPUT}
          label={text.pin}
          hint={text.choosePinHint}
          value={pin}
          error={error.pin}
          onChange={(event) => {
            setPin(event.target.value);
          }}
        />
        <Input
          {...PIN_INPUT}
          label={text.pinAgain}
          value={again}
          error={error.again}
          onChange={(event) => {
            setAgain(event.target.value);
          }}
        />
        <Note tone="attention">{text.noWayBack}</Note>
        {error.other !== undefined && <Note tone="danger">{error.other}</Note>}
        <Button type="submit" pending={busy}>
          {text.start}
        </Button>
      </form>
    </Page>
  );
}

/** Erasing takes a second look, with what would be lost. */
export function Erase({ label }: { label: string }) {
  const { erase, waiting } = useField();
  const text = useText();
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button
        variant="outline"
        onClick={() => {
          setAsking(true);
        }}
      >
        {label}
      </Button>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Note tone="danger">{text.eraseSure(waiting)}</Note>
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" onClick={() => void erase()}>
          {text.eraseYes}
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            setAsking(false);
          }}
        >
          {text.cancel}
        </Button>
      </div>
    </div>
  );
}

export function Locked({ onWiped }: { onWiped: () => void }) {
  const { enterPin } = useField();
  const text = useText();
  const [pin, setPin] = useState("");
  const [left, setLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    // Never a PIN, so it costs no try.
    if (!isPin(pin) || busy) return;
    setBusy(true);
    const tries = await enterPin(pin);
    if (tries === 0) onWiped();
    if (tries === null || tries === 0) return;
    setLeft(tries);
    setPin("");
    setBusy(false);
  };
  return (
    <Page title={text.locked}>
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          {...PIN_INPUT}
          label={text.pin}
          value={pin}
          error={left === null ? undefined : text.wrongPin(left)}
          onChange={(event) => {
            setPin(event.target.value);
          }}
        />
        <Button type="submit" pending={busy} disabled={!isPin(pin)}>
          {text.unlock}
        </Button>
      </form>
      <Erase label={text.forgot} />
    </Page>
  );
}
