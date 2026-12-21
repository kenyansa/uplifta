import { useQuery } from "@tanstack/react-query";
import { Card, DataTable, EmptyState, useToast } from "@uplifta/ui";
import { useState } from "react";
import { useParams } from "react-router";
import { useAction } from "../action.ts";
import { api, type CaseDecision, type FraudCase } from "../api.ts";
import { shortId } from "../ids.ts";
import { hasRole } from "../modules.ts";
import { AskWhy, Facts, Notice, Page, Show, Who } from "../parts.tsx";
import { PersonLink } from "../people.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { count, moment, text, words as plain } from "../text.ts";
import { CaseBadge } from "./verify.tsx";

/** Nothing is confirmed or cleared before somebody has looked into it (risk-svc MOVES). */
const FROM: Record<CaseDecision, FraudCase["status"]> = {
  investigate: "open",
  confirm: "investigating",
  clear: "investigating",
  close: "confirmed",
};

/** Whom the case is about, and whom its signals point to. */
const peopleOf = (found: FraudCase): string[] => [
  ...new Set([
    ...(found.subject.type === "beneficiary" ? [found.subject.id] : []),
    ...found.people.map(({ beneficiary_id }) => beneficiary_id),
  ]),
];

function Decide({ found }: { found: FraudCase }) {
  const words = text.fraudCase;
  const toast = useToast();
  const [fraud, setFraud] = useState<ReadonlySet<string>>(new Set());
  const decide = useAction(
    (input: { decision: CaseDecision; reason: string }, key) =>
      api.decideCase(
        found.case_id,
        {
          ...input,
          version: found.version,
          beneficiary_ids: input.decision === "confirm" ? [...fraud] : [],
        },
        key,
      ),
    () => {
      toast({ tone: "success", title: words.decided });
    },
  );
  const offered = (Object.keys(FROM) as CaseDecision[]).filter((d) => FROM[d] === found.status);
  if (offered.length === 0) return null;
  const people = peopleOf(found);
  return (
    <Card title={text.person.decide}>
      <div className="flex flex-col gap-4">
        {offered.includes("confirm") && (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 font-semibold">{words.pickFraud}</legend>
            {people.length === 0 && <p>{words.none}</p>}
            {people.map((id) => (
              <label key={id} className="flex min-h-11 items-center gap-3">
                <input
                  type="checkbox"
                  className="size-5 accent-forest"
                  checked={fraud.has(id)}
                  onChange={({ target }) => {
                    setFraud((before) => {
                      const next = new Set(before);
                      if (target.checked) next.add(id);
                      else next.delete(id);
                      return next;
                    });
                  }}
                />
                <span className="font-mono">{shortId(id)}</span>
              </label>
            ))}
          </fieldset>
        )}
        <div className="flex flex-wrap items-start gap-3">
          {offered.map((decision) =>
            decision === "confirm" && fraud.size === 0 ? (
              <Notice key={decision} tone="attention">
                {words.pickSomebody}
              </Notice>
            ) : (
              <AskWhy
                key={decision}
                label={words.decisions[decision].label}
                question={words.decisions[decision].question}
                variant={decision === "confirm" ? "danger" : "outline"}
                pending={decide.isPending && decide.input?.decision === decision}
                onAnswer={(reason) => {
                  decide.run({ decision, reason });
                }}
              />
            ),
          )}
        </div>
      </div>
    </Card>
  );
}

export function CasePage() {
  const words = text.fraudCase;
  const { id = "" } = useParams();
  const { staff } = useSession();
  const names = useProgrammeNames();
  const found = useQuery({ queryKey: ["case", id], queryFn: () => api.fraudCase(id) });
  return (
    <Page title={words.title(shortId(id))}>
      <Show query={found}>
        {(it) => (
          <>
            <div className="grid items-start gap-4 md:grid-cols-2">
              <Card title={words.details}>
                <Facts
                  rows={[
                    [text.registry.status, <CaseBadge key="" status={it.status} />],
                    [
                      text.verify.subject,
                      it.subject.type === "officer" ? (
                        <span key="">
                          {text.verify.subjects.officer} <Who id={it.subject.id} />
                        </span>
                      ) : (
                        <PersonLink
                          key=""
                          person={{ beneficiary_id: it.subject.id, registration_code: null }}
                        />
                      ),
                    ],
                    [text.registry.programme, names.get(it.programme_id) ?? it.programme_id],
                    [text.verify.score, count(it.score)],
                    [
                      words.fraud,
                      it.fraud === null
                        ? words.notKnown
                        : it.fraud
                          ? text.person.yes
                          : text.person.no,
                    ],
                    [words.analyst, <Who key="" id={it.analyst} />],
                    [text.verify.opened, moment(it.opened_at)],
                    it.closed_at === null ? null : [words.closed, moment(it.closed_at)],
                  ]}
                />
              </Card>
              <Card title={words.peopleIn}>
                {it.people.length === 0 ? (
                  <p>{words.none}</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {it.people.map(({ beneficiary_id, fraud }) => (
                      <li key={beneficiary_id} className="flex items-center gap-3">
                        <PersonLink person={{ beneficiary_id, registration_code: null }} />
                        {fraud && <CaseBadge status="confirmed" />}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>
            <DataTable
              caption={words.signals}
              rows={it.signals}
              rowKey={({ signal }) => signal}
              empty={<EmptyState title={words.none} />}
              columns={[
                {
                  key: "signal",
                  header: words.signal,
                  rowHeader: true,
                  cell: ({ signal }) => plain(signal),
                },
                {
                  key: "score",
                  header: text.verify.score,
                  align: "end",
                  cell: ({ score }) => count(score),
                },
                {
                  key: "people",
                  header: words.people,
                  align: "end",
                  cell: ({ people }) => count(people),
                },
              ]}
            />
            {hasRole(staff, ["risk_analyst"]) && <Decide found={it} />}
          </>
        )}
      </Show>
    </Page>
  );
}
