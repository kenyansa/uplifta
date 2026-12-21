import { Button, Card, StatusBadge } from "@uplifta/ui";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useField, useOpen } from "../field.tsx";
import { canInstall, install, onInstallable } from "../install.ts";
import { Note, Page } from "../parts.tsx";
import { useLanguage, useText } from "../text.ts";
import { Erase } from "./door.tsx";

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2">
      <dt className="font-semibold">{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Sync() {
  const { online, problem, syncing, sync } = useField();
  const { outbox, tracks, device } = useOpen();
  const text = useText();
  const language = useLanguage();
  const installable = useSyncExternalStore(onInstallable, canInstall);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void navigator.serviceWorker.ready.then(() => {
      setReady(true);
    });
  }, []);
  const waiting = outbox.filter((out) => out.refused === undefined);
  const kindOf = (recordId: string) => tracks.find((t) => t.recordId === recordId)?.kind;
  const households = waiting.filter((out) => kindOf(out.recordId) === "household").length;
  const held = tracks.filter((t) => t.held !== null).length;
  const refused = outbox.length - waiting.length;
  return (
    <Page title={text.syncStatus}>
      <Card>
        <dl className="flex flex-col divide-y divide-forest/15">
          <Fact name={text.waitingToBeSent}>
            {text.households(households)}, {text.enrollments(waiting.length - households)}
          </Fact>
          <Fact name={text.lastSync}>
            {device === null || device.lastSync === null
              ? text.never
              : new Date(device.lastSync).toLocaleString(language, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
          </Fact>
          <Fact name={text.network}>{online ? text.online : text.offline}</Fact>
          <Fact name={text.opensOffline}>
            <StatusBadge tone={ready ? "success" : "attention"}>
              {ready ? text.ready : text.notReady}
            </StatusBadge>
          </Fact>
          <Fact name={text.errors}>{problem === null ? text.none : text[problem]}</Fact>
        </dl>
      </Card>
      {problem !== null && <Note tone="danger">{text[problem]}</Note>}
      {refused > 0 && <Note tone="danger">{text.refusedCount(refused)}</Note>}
      {held > 0 && <Note tone="attention">{text.held(held)}</Note>}
      <Button
        disabled={!online || device?.revoked === true}
        pending={syncing}
        onClick={() => void sync()}
      >
        {text.syncNow}
      </Button>
      {installable && (
        <Button variant="secondary" onClick={() => void install()}>
          {text.install}
        </Button>
      )}
      <Erase label={text.erase} />
    </Page>
  );
}
