import { useQuery } from "@tanstack/react-query";
import { Button, DataTable, EmptyState, Select, StatusBadge, useToast } from "@uplifta/ui";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useAction } from "../action.ts";
import { api, type BackCheck, type CallOutcome, type HeldRecord } from "../api.ts";
import { shortId } from "../ids.ts";
import { hasRole } from "../modules.ts";
import { AskWhy, LINK, Page, Pager, ReasonInput, Show, Who, usePages } from "../parts.tsx";
import { PersonLink, ProgrammeSelect, useChosenProgramme } from "../people.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { count, moment, text } from "../text.ts";
import { PeopleTable } from "./registry.tsx";

function Queue({ programme }: { programme: string }) {
  const words = text.verify;
  const pages = usePages();
  const queue = useQuery({
    queryKey: ["verifications", programme, pages.at],
    queryFn: () => api.verifications(programme, pages.at),
  });
  return (
    <Show query={queue}>
      {(found) => (
        <>
          <PeopleTable
            caption={words.queue}
            rows={found.beneficiaries}
            empty={{ title: words.queueEmpty, description: words.queueHint }}
          />
          <Pager pages={pages} next={found.next} />
        </>
      )}
    </Show>
  );
}

const OUTCOMES = Object.keys(text.verify.outcomes) as CallOutcome[];

function CallResult({ check }: { check: BackCheck }) {
  const words = text.verify;
  const toast = useToast();
  const [outcome, setOutcome] = useState<CallOutcome>("confirmed");
  const [reason, setReason] = useState("");
  const record = useAction(
    (input: { outcome: CallOutcome; reason: string }, key) =>
      api.callResult(check.back_check_id, { ...input, version: check.version }, key),
    () => {
      toast({ tone: "success", title: words.recorded });
    },
  );
  return (
    <form
      className="flex min-w-64 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        record.run({ outcome, reason: reason.trim() });
      }}
    >
      <Select
        label={words.outcome}
        value={outcome}
        onChange={({ target }) => {
          setOutcome(target.value as CallOutcome);
        }}
      >
        {OUTCOMES.map((known) => (
          <option key={known} value={known}>
            {words.outcomes[known]}
          </option>
        ))}
      </Select>
      <ReasonInput label={words.callReason} value={reason} onChange={setReason} />
      <Button type="submit" size="sm" pending={record.isPending}>
        {words.record}
      </Button>
    </form>
  );
}

function BackChecks({ programme }: { programme: string }) {
  const words = text.verify;
  const checks = useQuery({
    queryKey: ["back-checks", programme],
    queryFn: () => api.backChecks(programme),
  });
  return (
    <Show query={checks}>
      {(found) => (
        <DataTable
          caption={words.backChecks}
          rows={found}
          rowKey={({ back_check_id }) => back_check_id}
          empty={<EmptyState title={words.backChecksEmpty} description={words.backChecksHint} />}
          columns={[
            {
              key: "person",
              header: text.registry.person,
              rowHeader: true,
              cell: ({ beneficiary_id }) => (
                <PersonLink person={{ beneficiary_id, registration_code: null }} />
              ),
            },
            { key: "why", header: words.why, cell: ({ why }) => words.whys[why] },
            {
              key: "attempts",
              header: words.attempts,
              align: "end",
              cell: ({ attempts }) => count(attempts),
            },
            { key: "result", header: words.outcome, cell: (check) => <CallResult check={check} /> },
          ]}
        />
      )}
    </Show>
  );
}

function HeldDecision({ held }: { held: HeldRecord }) {
  const words = text.verify;
  const toast = useToast();
  const decide = useAction(
    (input: { decision: "apply" | "discard"; reason: string }, key) =>
      api.decideHeld(held.revision_id, input, key),
    () => {
      toast({ tone: "success", title: words.decided });
    },
  );
  const about = shortId(held.record_id);
  return (
    <div className="flex flex-wrap items-start gap-2">
      {held.hold_reason !== "refused" && (
        <AskWhy
          label={words.apply}
          about={about}
          question={words.applyWhy}
          size="sm"
          pending={decide.isPending && decide.input?.decision === "apply"}
          onAnswer={(reason) => {
            decide.run({ decision: "apply", reason });
          }}
        />
      )}
      <AskWhy
        label={words.discard}
        about={about}
        question={words.discardWhy}
        size="sm"
        variant="danger"
        pending={decide.isPending && decide.input?.decision === "discard"}
        onAnswer={(reason) => {
          decide.run({ decision: "discard", reason });
        }}
      />
    </div>
  );
}

const HELD_DECIDERS: Record<HeldRecord["hold_reason"], readonly string[]> = {
  quarantined: ["risk_analyst"],
  conflict: ["verifier", "programme_manager", "risk_analyst"],
  refused: ["verifier", "programme_manager", "risk_analyst"],
  late_correction: ["verifier", "programme_manager", "risk_analyst"],
};

function Held({ programme }: { programme: string }) {
  const words = text.verify;
  const { staff } = useSession();
  const held = useQuery({ queryKey: ["held", programme], queryFn: () => api.held(programme) });
  return (
    <Show query={held}>
      {(found) => (
        <DataTable
          caption={words.held}
          rows={found}
          rowKey={({ revision_id }) => revision_id}
          empty={<EmptyState title={words.heldEmpty} description={words.heldHint} />}
          columns={[
            {
              key: "record",
              header: words.kind,
              rowHeader: true,
              cell: ({ kind, beneficiary_id }) => (
                <span className="flex flex-col gap-1">
                  {words.kinds[kind]}
                  <PersonLink person={{ beneficiary_id, registration_code: null }} />
                </span>
              ),
            },
            {
              key: "why",
              header: words.why,
              cell: ({ hold_reason, base_revision, current_revision }) => (
                <span className="flex flex-col gap-1">
                  {words.holdReasons[hold_reason]}
                  <span className="text-sm text-forest/80">
                    {words.revisions(base_revision, current_revision)}
                  </span>
                </span>
              ),
            },
            {
              key: "officer",
              header: words.officer,
              cell: ({ officer_id }) => <Who id={officer_id} />,
            },
            {
              key: "received",
              header: words.received,
              cell: ({ received_at }) => moment(received_at),
            },
            {
              key: "decide",
              header: text.person.decide,
              cell: (record) =>
                hasRole(staff, HELD_DECIDERS[record.hold_reason]) ? (
                  <HeldDecision held={record} />
                ) : (
                  text.none
                ),
            },
          ]}
        />
      )}
    </Show>
  );
}

export const CaseBadge = ({ status }: { status: string }) => {
  const { tone, label } = text.verify.caseStatus[status] ?? {
    tone: "neutral" as const,
    label: status,
  };
  return <StatusBadge tone={tone}>{label}</StatusBadge>;
};

function Cases() {
  const words = text.verify;
  const names = useProgrammeNames();
  const cases = useQuery({ queryKey: ["cases"], queryFn: () => api.cases(null) });
  return (
    <Show query={cases}>
      {(found) => (
        <DataTable
          caption={words.cases}
          rows={found}
          rowKey={({ case_id }) => case_id}
          empty={<EmptyState title={words.casesEmpty} description={words.casesHint} />}
          columns={[
            {
              key: "case",
              header: text.fraudCase.details,
              rowHeader: true,
              cell: ({ case_id }) => (
                <Link to={`/verify/cases/${case_id}`} className={`${LINK} font-mono`}>
                  {shortId(case_id)}
                </Link>
              ),
            },
            {
              key: "subject",
              header: words.subject,
              cell: ({ subject }) => words.subjects[subject.type],
            },
            {
              key: "programme",
              header: words.programme,
              cell: ({ programme_id }) => names.get(programme_id) ?? programme_id,
            },
            { key: "score", header: words.score, align: "end", cell: ({ score }) => count(score) },
            {
              key: "status",
              header: text.registry.status,
              cell: ({ status }) => <CaseBadge status={status} />,
            },
            { key: "opened", header: words.opened, cell: ({ opened_at }) => moment(opened_at) },
          ]}
        />
      )}
    </Show>
  );
}

export function VerifyPage() {
  const words = text.verify;
  const { staff } = useSession();
  const [search, setSearch] = useSearchParams();
  const { programmes, programme } = useChosenProgramme(search.get("programme"));
  const id = programme?.programme_id;
  return (
    <Page title={words.title} lead={words.lead}>
      {programmes !== undefined && programmes.length > 0 && (
        <ProgrammeSelect
          programmes={programmes}
          value={id}
          onChange={(next) => {
            setSearch({ programme: next }, { replace: true });
          }}
        />
      )}
      {id === undefined ? (
        programmes !== undefined && <p>{words.pick}</p>
      ) : (
        <div key={id} className="flex flex-col gap-6">
          {hasRole(staff, ["verifier"]) && <Queue programme={id} />}
          {hasRole(staff, ["verifier", "risk_analyst"]) && <BackChecks programme={id} />}
          <Held programme={id} />
        </div>
      )}
      {hasRole(staff, ["risk_analyst", "auditor"]) && <Cases />}
    </Page>
  );
}
