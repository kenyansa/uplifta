// One reconciliation case (D37, D38): taken, then settled by its owner with
// a reason, or by an adjustment that somebody else approves.
import { useQuery } from "@tanstack/react-query";
import { parse, toMinorString, type CurrencyCode } from "@uplifta/money";
import { Button, Card, Input, StatusBadge } from "@uplifta/ui";
import { useState } from "react";
import { useParams } from "react-router";
import { useAction } from "../action.ts";
import { api, type ReconAdjustment, type ReconCase } from "../api.ts";
import { shortId } from "../ids.ts";
import { FINANCE, hasRole, mayApprove } from "../modules.ts";
import { Amount, Facts, Page, ReasonInput, Show, TransferLink, Who } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { RECON_KIND, RECON_STATUS, day, moment, railName, text } from "../text.ts";

const words = text.reconCase;

function Explain({ found }: { found: ReconCase }) {
  const [reason, setReason] = useState("");
  const explain = useAction((said: { reason: string; version: number }, key) =>
    api.explainCase(found.case_id, said, key),
  );
  return (
    <Card title={words.explain}>
      <form
        className="flex max-w-xl flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          explain.run({ reason: reason.trim(), version: found.version });
        }}
      >
        <p>{words.explainLead}</p>
        <ReasonInput label={words.explainWhy} value={reason} onChange={setReason} />
        <div>
          <Button type="submit" variant="outline" pending={explain.isPending}>
            {words.explainDo}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function Propose({ found }: { found: ReconCase }) {
  const currency = found.amount.currency;
  const [direction, setDirection] = useState<"loss" | "gain">(
    found.kind === "missing_on_rail" ? "gain" : "loss",
  );
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [wrong, setWrong] = useState<string | undefined>();
  const propose = useAction(
    (
      said: {
        direction: "loss" | "gain";
        amount: { amount_minor: string; currency: CurrencyCode };
        reason: string;
        version: number;
      },
      key,
    ) => api.proposeAdjustment(found.case_id, said, key),
  );
  return (
    <Card title={words.propose}>
      <form
        className="flex max-w-xl flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          let minor: string;
          try {
            minor = toMinorString(parse(amount.trim(), currency));
          } catch {
            setWrong(words.badAmount);
            return;
          }
          setWrong(undefined);
          propose.run({
            direction,
            amount: { amount_minor: minor, currency },
            reason: reason.trim(),
            version: found.version,
          });
        }}
      >
        <p>{words.proposeLead}</p>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-sm font-semibold">{words.direction}</legend>
          {(["loss", "gain"] as const).map((value) => (
            <label key={value} className="flex cursor-pointer items-start gap-3">
              <input
                type="radio"
                name="direction"
                value={value}
                checked={direction === value}
                onChange={() => {
                  setDirection(value);
                }}
                className="mt-1 size-4 accent-forest"
              />
              <span>{words[value]}</span>
            </label>
          ))}
        </fieldset>
        <Input
          label={words.howMuch(currency)}
          inputMode="decimal"
          autoComplete="off"
          required
          value={amount}
          {...(wrong === undefined ? {} : { error: wrong })}
          onChange={({ target }) => {
            setAmount(target.value);
          }}
        />
        <ReasonInput label={words.why} value={reason} onChange={setReason} />
        <div>
          <Button type="submit" pending={propose.isPending}>
            {words.proposeDo}
          </Button>
        </div>
      </form>
    </Card>
  );
}

const ADJUSTMENT_TONE = {
  proposed: "attention",
  approved: "success",
  rejected: "neutral",
} as const;

function Adjustment({ adjustment }: { adjustment: ReconAdjustment }) {
  const { staff } = useSession();
  const [reason, setReason] = useState("");
  const decide = useAction((said: { decision: "approve" | "reject"; reason: string }, key) =>
    api.decideAdjustment(adjustment.adjustment_id, said, key),
  );
  const own = adjustment.proposed_by === staff.id;
  const decides = adjustment.status === "proposed" && mayApprove(staff);
  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-bold">
          {words[adjustment.direction]}: <Amount value={adjustment.amount} />
        </span>
        <StatusBadge tone={ADJUSTMENT_TONE[adjustment.status]}>
          {words.adjustmentStatus[adjustment.status]}
        </StatusBadge>
      </div>
      <Facts
        rows={[
          [words.why, adjustment.reason],
          [
            words.proposedBy,
            <span key="">
              <Who id={adjustment.proposed_by} />, {moment(adjustment.proposed_at)}
            </span>,
          ],
          adjustment.decided_at === null
            ? null
            : [
                words.decidedBy,
                <span key="">
                  <Who id={adjustment.decided_by} />, {moment(adjustment.decided_at)}
                  {adjustment.decision_reason === null ? "" : `: ${adjustment.decision_reason}`}
                </span>,
              ],
          adjustment.entry_id === null ? null : [words.entry, adjustment.entry_id],
        ]}
      />
      {adjustment.status === "proposed" && own && <p className="text-sm">{words.own}</p>}
      {decides && !own && (
        <form
          className="flex max-w-xl flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <ReasonInput label={words.decideWhy} value={reason} onChange={setReason} />
          <div className="flex flex-wrap gap-3">
            {(["approve", "reject"] as const).map((what) => (
              <Button
                key={what}
                variant={what === "approve" ? "primary" : "outline"}
                disabled={decide.isPending || reason.trim().length < 5}
                pending={decide.isPending && decide.input?.decision === what}
                onClick={() => {
                  decide.run({ decision: what, reason: reason.trim() });
                }}
              >
                {words[what]}
              </Button>
            ))}
          </div>
        </form>
      )}
    </li>
  );
}

export function ReconCasePage() {
  const { id = "" } = useParams();
  const { staff } = useSession();
  const query = useQuery({
    queryKey: ["recon-case", id],
    queryFn: () => api.reconCase(id),
  });
  const take = useAction((version: number, key) => api.takeCase(id, version, key));
  const works = hasRole(staff, FINANCE) && !hasRole(staff, ["admin"]);
  return (
    <Page
      title={words.name(shortId(id))}
      lead={
        query.data !== undefined && (
          <div role="status">
            <StatusBadge tone={RECON_STATUS[query.data.status].tone}>
              {RECON_STATUS[query.data.status].label}
            </StatusBadge>
          </div>
        )
      }
    >
      <Show query={query}>
        {(found) => {
          const mine = found.status === "taken" && found.owner === staff.id;
          const waiting = found.adjustments.some(({ status }) => status === "proposed");
          return (
            <>
              <Card title={RECON_KIND[found.kind]}>
                <Facts
                  rows={[
                    [words.detail, found.detail],
                    [text.recon.provider, railName(found.rail)],
                    [text.recon.day, day(found.day)],
                    [text.recon.amount, <Amount key="" value={found.amount} />],
                    found.expected === null
                      ? null
                      : [words.expected, <Amount key="" value={found.expected} />],
                    found.transfer_id === null
                      ? null
                      : [words.payment, <TransferLink key="" id={found.transfer_id} />],
                    found.reference === null ? null : [words.reference, found.reference],
                    found.rail_id === null ? null : [words.railId, found.rail_id],
                    [words.opened, moment(found.opened_at)],
                    [words.due, moment(found.due_at)],
                    [
                      words.owner,
                      found.owner === null ? text.recon.nobody : <Who key="" id={found.owner} />,
                    ],
                    found.resolution === null
                      ? null
                      : [
                          words.resolution,
                          `${words.resolutions[found.resolution]}: ${found.reason ?? ""}`,
                        ],
                  ]}
                />
                {found.status === "open" && works && (
                  <div className="mt-4">
                    <Button
                      pending={take.isPending}
                      onClick={() => {
                        take.run(found.version);
                      }}
                    >
                      {words.take}
                    </Button>
                  </div>
                )}
              </Card>
              {found.adjustments.length > 0 && (
                <Card title={words.adjustments}>
                  <ul className="divide-y divide-forest/15">
                    {found.adjustments.map((adjustment) => (
                      <Adjustment key={adjustment.adjustment_id} adjustment={adjustment} />
                    ))}
                  </ul>
                </Card>
              )}
              {mine && !waiting && hasRole(staff, ["finance_maker"]) && <Propose found={found} />}
              {mine && !waiting && <Explain found={found} />}
            </>
          );
        }}
      </Show>
    </Page>
  );
}
