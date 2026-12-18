import { Button, Logo, StatusBadge } from "@uplifta/ui";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useField } from "./field.tsx";
import type { KeptFile } from "./records.ts";
import type { Safe } from "./safe.ts";
import { CHOICES, isLanguage, useLanguage, useText, type Language } from "./text.ts";

/** Always in sight: what was not sent yet, and whether there is a network (§9.3). */
export function SyncStatus() {
  const { waiting, online, problem } = useField();
  const text = useText();
  return (
    <span className="flex flex-wrap items-center justify-end gap-1.5">
      <StatusBadge tone={problem !== null ? "danger" : waiting > 0 ? "attention" : "success"}>
        {text.waiting(waiting)}
      </StatusBadge>
      <StatusBadge tone={online ? "success" : "neutral"}>
        {online ? text.online : text.offline}
      </StatusBadge>
    </span>
  );
}

export function LanguageChoice({ onChoose }: { onChoose: (language: Language) => void }) {
  const text = useText();
  const language = useLanguage();
  return (
    <div role="group" aria-label={text.language} className="flex gap-2">
      {Object.entries(CHOICES).map(([code, name]) => (
        <button
          key={code}
          type="button"
          lang={code}
          aria-pressed={code === language}
          onClick={() => {
            if (isLanguage(code)) onChoose(code);
          }}
          className="min-h-11 cursor-pointer rounded-full px-3 text-sm font-semibold underline-offset-4 aria-pressed:bg-forest aria-pressed:text-white not-aria-pressed:underline"
        >
          {name}
        </button>
      ))}
    </div>
  );
}

export function Header({ onChoose }: { onChoose: (language: Language) => void }) {
  const { phase, lock } = useField();
  const text = useText();
  return (
    <header className="border-b border-forest/15 bg-white">
      <div className="mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2 px-3 py-2">
        {phase === "open" ? (
          <Link to="/" aria-label={text.home} className="shrink-0">
            <Logo variant="symbol" height={40} decorative />
          </Link>
        ) : (
          <Logo variant="symbol" height={40} />
        )}
        {phase === "open" ? (
          <Link to="/sync" className="flex min-h-11 items-center">
            <span className="sr-only">{text.syncStatus}: </span>
            <SyncStatus />
          </Link>
        ) : (
          phase === "locked" && <SyncStatus />
        )}
        <div className="flex w-full items-center justify-between">
          <LanguageChoice onChoose={onChoose} />
          {phase === "open" && (
            <Button size="sm" variant="outline" onClick={lock}>
              {text.lock}
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}

export function Page({ title, children }: { title: string; children: ReactNode }) {
  const { appName } = useText();
  useEffect(() => {
    document.title = `${title} · ${appName}`;
  }, [title, appName]);
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-4 px-3 py-5">
      <h1 className="text-2xl font-bold">{title}</h1>
      {children}
    </main>
  );
}

/** Something went wrong, or something to know. Read out as soon as it appears. */
export function Note({ tone, children }: { tone: "danger" | "attention"; children: ReactNode }) {
  return (
    <p
      role={tone === "danger" ? "alert" : "status"}
      className={`rounded-xl border-l-4 bg-white p-3 font-medium ${
        tone === "danger" ? "border-danger text-danger" : "border-amber"
      }`}
    >
      {children}
    </p>
  );
}

/** A choice of a few, as large buttons. */
export function Choice<T extends string>(props: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-semibold">{props.label}</legend>
      <div className="flex flex-wrap gap-2">
        {props.options.map(({ value, label }) => (
          <label
            key={value}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-forest/60 bg-white px-4 has-checked:border-2 has-checked:border-forest has-checked:font-semibold"
          >
            <input
              type="radio"
              name={name}
              checked={props.value === value}
              onChange={() => {
                props.onChange(value);
              }}
              className="size-4 accent-forest"
            />
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Shows a photo, or plays a recording, out of the safe. */
export function KeptMedia({ safe, file, alt }: { safe: Safe; file: KeptFile; alt: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let made: string | undefined;
    let gone = false;
    void safe.getBytes(`file:${file.id}`).then((bytes) => {
      if (gone || bytes === undefined) return;
      made = URL.createObjectURL(new Blob([bytes], { type: file.type }));
      setUrl(made);
    });
    return () => {
      gone = true;
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [safe, file]);
  if (url === undefined) return null;
  return file.type.startsWith("audio/") ? (
    <audio controls src={url} aria-label={alt} className="w-full" />
  ) : (
    <img src={url} alt={alt} className="max-h-48 rounded-lg border border-forest/15 bg-white" />
  );
}
