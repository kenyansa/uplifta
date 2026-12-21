import { useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Input, buttonClass, useToast } from "@uplifta/ui";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { useAction } from "../action.ts";
import {
  api,
  type Decision,
  type Field,
  type PersonDetail,
  type PersonStatus,
  type Tokens,
} from "../api.ts";
import { hasRole } from "../modules.ts";
import { AskWhy, Facts, Page, Show, Who } from "../parts.tsx";
import { PersonBadge, personName } from "../people.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { Revealable, ViewableFile } from "../reveal.tsx";
import { useSession } from "../session.tsx";
import { PERSON_STATUS, moment, railName, text, words as plain } from "../text.ts";

/** Who may see which field, as the vault decides (vault-svc READERS). Only what is offered. */
const FIELD_READERS: Record<Field, readonly string[]> = {
  full_name: ["verifier", "risk_analyst", "field_officer"],
  national_id: ["verifier", "risk_analyst"],
  date_of_birth: ["verifier", "risk_analyst"],
  enrolled_place: ["verifier", "risk_analyst", "field_officer"],
  household_place: ["verifier", "risk_analyst", "field_officer"],
  payout_number: ["verifier", "risk_analyst"],
};
const FIELDS = Object.keys(FIELD_READERS) as Field[];
export const REVEALERS = ["field_officer", "verifier", "risk_analyst"];
export const JUDGES = ["verifier", "risk_analyst"];

/** Who may decide what (registry-svc DECIDERS). The service checks again. */
const DECIDERS: Record<Decision, readonly string[]> = {
  hold: ["verifier", "risk_analyst", "programme_manager"],
  release: ["verifier", "risk_analyst"],
  reject: ["verifier", "risk_analyst"],
  withdraw: ["verifier", "programme_manager"],
  approve: ["programme_manager"],
  graduate: ["programme_manager"],
  return: ["verifier"],
};
const HELD: readonly PersonStatus[] = ["on_hold", "flagged"];
const ENDED: readonly PersonStatus[] = ["rejected", "withdrawn", "graduated"];
/** What can be decided from where they are (registry-svc mayGo). */
const POSSIBLE: Record<Decision, (person: PersonDetail) => boolean> = {
  hold: ({ status }) => !HELD.includes(status) && !ENDED.includes(status),
  release: ({ status, held_from }) => HELD.includes(status) && held_from !== null,
  reject: ({ status }) => !ENDED.includes(status),
  withdraw: ({ status }) => !ENDED.includes(status),
  approve: ({ status }) => status === "eligible",
  graduate: ({ status }) => status === "active",
  return: ({ status, verified_by }) => status === "enrolled" && verified_by === null,
};

/** Hidden by default, each revealed on its own with a reason. */
export function Private({ tokens, show }: { tokens: Tokens; show?: readonly Field[] }) {
  const { staff } = useSession();
  const words = text.person;
  return (
    <Facts
      rows={(show ?? FIELDS).map((field) => [
        words.fields[field],
        <Revealable
          key={field}
          token={tokens[field]}
          label={words.fields[field]}
          allowed={hasRole(staff, FIELD_READERS[field])}
        />,
      ])}
    />
  );
}

export function Files({ tokens }: { tokens: Tokens }) {
  const words = text.person;
  const files = [
    ...tokens.photos.map((token, n) => ({ token, label: words.photo(n + 1) })),
    ...(tokens.consent_evidence === null
      ? []
      : [{ token: tokens.consent_evidence, label: words.evidence }]),
  ];
  if (files.length === 0) return <p>{words.noFiles}</p>;
  return (
    <ul className="flex flex-col gap-4">
      {files.map(({ token, label }) => (
        <li key={token}>
          <ViewableFile token={token} label={label} />
        </li>
      ))}
    </ul>
  );
}

function Decisions({ person }: { person: PersonDetail }) {
  const words = text.person;
  const toast = useToast();
  const { staff } = useSession();
  const decide = useAction(
    (input: { decision: Decision; reason: string }, key) =>
      api.decideAbout(person.beneficiary_id, { ...input, version: person.version }, key),
    () => {
      toast({ tone: "success", title: words.decided });
    },
  );
  const offered = (Object.keys(DECIDERS) as Decision[]).filter(
    (decision) => hasRole(staff, DECIDERS[decision]) && POSSIBLE[decision](person),
  );
  if (offered.length === 0) return null;
  return (
    <Card title={words.decide}>
      <div className="flex flex-wrap items-start gap-3">
        {offered.map((decision) => (
          <AskWhy
            key={decision}
            label={words.decisions[decision].label}
            question={words.decisions[decision].question}
            variant={decision === "reject" ? "danger" : "outline"}
            pending={decide.isPending && decide.input?.decision === decision}
            onAnswer={(reason) => {
              decide.run({ decision, reason });
            }}
          />
        ))}
      </div>
    </Card>
  );
}

/** The verifier types the number from the card; it is sent once and not kept here. */
function Verify({ person }: { person: PersonDetail }) {
  const words = text.person;
  const toast = useToast();
  const [number, setNumber] = useState("");
  const verify = useAction(
    (input: { national_id: string }, key) =>
      api.verifyPerson(person.beneficiary_id, { ...input, version: person.version }, key),
    (answer) => {
      setNumber("");
      toast({ tone: "success", title: words.verified(PERSON_STATUS[answer.status].label) });
    },
  );
  return (
    <Card title={words.verify}>
      <p className="mb-4 max-w-prose text-forest/80">{words.verifyLead}</p>
      <form
        className="flex flex-wrap items-end gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          verify.run({ national_id: number.trim() });
        }}
      >
        <Input
          label={words.cardNumber}
          value={number}
          required
          minLength={5}
          maxLength={40}
          autoComplete="off"
          spellCheck={false}
          onChange={({ target }) => {
            setNumber(target.value);
          }}
        />
        <Button type="submit" pending={verify.isPending}>
          {words.verify}
        </Button>
      </form>
    </Card>
  );
}

function Duplicates({ id }: { id: string }) {
  const words = text.person;
  const names = useProgrammeNames();
  const found = useQuery({ queryKey: ["duplicates", id], queryFn: () => api.duplicates(id) });
  return (
    <Show query={found}>
      {({ looked, duplicates }) => (
        <DataTable
          caption={words.duplicates}
          rows={duplicates}
          rowKey={({ beneficiary_id }) => beneficiary_id}
          empty={<EmptyState title={looked ? words.noDuplicates : words.notLooked} />}
          columns={[
            {
              key: "why",
              header: text.verify.why,
              rowHeader: true,
              cell: ({ why }) => words.why_[why],
            },
            {
              key: "score",
              header: words.score,
              align: "end",
              cell: ({ score }) => (score === null ? text.none : words.nameScore(score)),
            },
            {
              key: "programme",
              header: words.programme,
              cell: ({ programme_id }) => names.get(programme_id) ?? text.none,
            },
            {
              key: "status",
              header: words.status,
              cell: ({ status }) => <PersonBadge status={status} />,
            },
            {
              key: "compare",
              header: words.compare,
              cell: ({ beneficiary_id }) => (
                <Link
                  to={`/registry/duplicates/${id}/${beneficiary_id}`}
                  className={buttonClass("outline", "sm")}
                >
                  {words.compare}
                  <span className="sr-only">: {beneficiary_id.slice(-8)}</span>
                </Link>
              ),
            },
          ]}
        />
      )}
    </Show>
  );
}

function History({ id }: { id: string }) {
  const words = text.person;
  const history = useQuery({ queryKey: ["history", id], queryFn: () => api.history(id) });
  return (
    <Show query={history}>
      {(lines) => (
        <DataTable
          caption={words.history}
          rows={lines}
          rowKey={({ version, at }) => `${String(version)}:${at}`}
          empty={<EmptyState title={words.noHistory} />}
          columns={[
            { key: "when", header: words.when, rowHeader: true, cell: ({ at }) => moment(at) },
            {
              key: "what",
              header: words.what,
              cell: ({ action, status, previous_status }) => (
                <span className="flex flex-col gap-1">
                  <span>{plain(action.replace(/^beneficiary\./, ""))}</span>
                  <span className="text-sm text-forest/80">
                    {words.became(
                      previous_status === null ? null : PERSON_STATUS[previous_status].label,
                      PERSON_STATUS[status].label,
                    )}
                  </span>
                </span>
              ),
            },
            {
              key: "who",
              header: words.who,
              cell: ({ actor }) =>
                actor.type === "user" ? (
                  <Who id={actor.id} />
                ) : (
                  (words.actorTypes[actor.type] ?? actor.id)
                ),
            },
            {
              key: "reason",
              header: words.reason,
              cell: ({ reason, review_reasons }) =>
                [reason, ...review_reasons.map(plain)]
                  .filter((part) => part !== null)
                  .join(" · ") || text.none,
            },
          ]}
        />
      )}
    </Show>
  );
}

/** Their record, as anybody who works on it sees it: no personal data. */
export function RecordFacts({ person }: { person: PersonDetail }) {
  const words = text.person;
  const names = useProgrammeNames();
  return (
    <Facts
      rows={[
        [words.status, <PersonBadge key="" status={person.status} />],
        person.held_from === null ? null : [words.heldFrom, PERSON_STATUS[person.held_from].label],
        [words.programme, names.get(person.programme_id) ?? person.programme_id],
        [words.inCensus, person.in_census ? words.yes : words.no],
        [words.enrolledBy, <Who key="" id={person.enrolled_by} />],
        [words.enrolledAt, person.enrolled_at === null ? text.none : moment(person.enrolled_at)],
        [words.verifiedBy, <Who key="" id={person.verified_by} />],
        [words.language, person.language],
      ]}
    />
  );
}

export function PersonPage() {
  const words = text.person;
  const { id = "" } = useParams();
  const { staff } = useSession();
  const person = useQuery({ queryKey: ["person", id], queryFn: () => api.person(id) });
  const reveals = hasRole(staff, REVEALERS);
  const tokens = useQuery({
    queryKey: ["tokens", id],
    queryFn: () => api.tokens(id),
    enabled: reveals,
  });
  const title = person.data === undefined ? text.loading : words.name(personName(person.data));
  return (
    <Page title={title}>
      <Show query={person}>
        {(found) => (
          <>
            <div className="grid items-start gap-4 md:grid-cols-2">
              <Card title={words.about}>
                <RecordFacts person={found} />
              </Card>
              {reveals && (
                <Card title={words.private}>
                  <p className="mb-4 max-w-prose text-sm text-forest/80">{words.privateLead}</p>
                  <Show query={tokens}>{(given) => <Private tokens={given} />}</Show>
                </Card>
              )}
              <Card title={words.reasons}>
                {found.review_reasons.length === 0 ? (
                  <p>{words.noReasons}</p>
                ) : (
                  <ul className="list-disc pl-5">
                    {found.review_reasons.map(({ reason, opened_at }) => (
                      <li key={reason}>
                        {plain(reason)}{" "}
                        <span className="text-sm text-forest/80">({moment(opened_at)})</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <Card title={words.payout}>
                {found.payout === null ? (
                  <p>{words.noPayout}</p>
                ) : (
                  <Facts
                    rows={[
                      [words.rail, railName(found.payout.rail)],
                      [words.agent, found.payout.agent_id],
                      [words.registered, moment(found.payout.registered_at)],
                      [
                        words.nameCheck,
                        found.payout.name_score === null
                          ? plain(found.payout.name_check ?? "not_checked")
                          : words.nameScore(found.payout.name_score),
                      ],
                    ]}
                  />
                )}
              </Card>
              {hasRole(staff, JUDGES) && (
                <Card title={words.files}>
                  <p className="mb-4 max-w-prose text-sm text-forest/80">{words.filesLead}</p>
                  <Show query={tokens}>{(given) => <Files tokens={given} />}</Show>
                </Card>
              )}
            </div>
            {found.status === "enrolled" && hasRole(staff, ["verifier"]) && (
              <Verify person={found} />
            )}
            <Decisions person={found} />
            {hasRole(staff, ["verifier", "risk_analyst", "programme_manager", "auditor"]) && (
              <Duplicates id={id} />
            )}
            <History id={id} />
          </>
        )}
      </Show>
    </Page>
  );
}
