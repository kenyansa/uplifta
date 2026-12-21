// Personal data on a page (ADR-0011). It comes from the vault, one value at a
// time, for a reason the vault writes in the audit trail. It is kept in this
// component only: not in the query cache, not in storage, gone with the page.
import { useMutation } from "@tanstack/react-query";
import { Button, useToast } from "@uplifta/ui";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { AskWhy } from "./parts.tsx";
import { messageFor, text } from "./text.ts";

function useVault<O>(read: (reason: string) => Promise<O>) {
  const toast = useToast();
  return useMutation({
    mutationFn: read,
    onError: (error) => {
      toast({ tone: "danger", title: messageFor(error) });
    },
  });
}

/** One field: hidden, or what the vault said once somebody gave a reason. */
export function Revealable(props: { token: string | null; label: string; allowed: boolean }) {
  const { token, label, allowed } = props;
  const words = text.person;
  const [value, setValue] = useState<string | null>(null);
  const reveal = useVault((reason: string) => api.reveal(token ?? "", reason));
  if (token === null) return <span>{words.notGiven}</span>;
  if (value !== null) {
    return (
      <span className="flex flex-wrap items-center gap-3">
        <span className="font-semibold">{value}</span>
        <Button
          size="sm"
          variant="outline"
          aria-label={`${words.hide}: ${label}`}
          onClick={() => {
            setValue(null);
          }}
        >
          {words.hide}
        </Button>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-3">
      <span className="tracking-widest" aria-label={words.hidden}>
        ••••••
      </span>
      {allowed && (
        <AskWhy
          label={words.reveal}
          about={label}
          question={words.why}
          size="sm"
          pending={reveal.isPending}
          onAnswer={(reason) => {
            reveal.mutate(reason, {
              onSuccess: (answer) => {
                setValue(answer.value);
              },
            });
          }}
        />
      )}
    </span>
  );
}

const bytesOf = (base64: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** A photo or consent evidence: hidden, or shown from memory once somebody gave a reason. */
export function ViewableFile({ token, label }: { token: string; label: string }) {
  const words = text.person;
  const [shown, setShown] = useState<{ url: string; type: string } | null>(null);
  const read = useVault((reason: string) => api.readFile(token, reason));
  useEffect(
    () => () => {
      if (shown !== null) URL.revokeObjectURL(shown.url);
    },
    [shown],
  );
  if (shown === null) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-semibold">{label}</span>
        <AskWhy
          label={words.view}
          about={label}
          question={words.why}
          size="sm"
          pending={read.isPending}
          onAnswer={(reason) => {
            read.mutate(reason, {
              onSuccess: ({ content_type: type, data }) => {
                const blob = new Blob([bytesOf(data)], { type });
                setShown({ url: URL.createObjectURL(blob), type });
              },
            });
          }}
        />
      </div>
    );
  }
  return (
    <figure className="flex flex-col gap-2">
      {shown.type.startsWith("audio/") ? (
        <audio controls src={shown.url} aria-label={label} />
      ) : (
        <img
          src={shown.url}
          alt={words.shown(label)}
          className="max-h-80 w-auto rounded-xl border border-forest/20"
        />
      )}
      <figcaption className="flex items-center gap-3">
        {label}
        <Button
          size="sm"
          variant="outline"
          aria-label={`${words.hide}: ${label}`}
          onClick={() => {
            setShown(null);
          }}
        >
          {words.hide}
        </Button>
      </figcaption>
    </figure>
  );
}
