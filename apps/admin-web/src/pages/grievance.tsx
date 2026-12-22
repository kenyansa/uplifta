// One grievance (§9.2 KYB-7): taken by one person, who may pause the
// beneficiary's payouts and resolves it with what was found. What they said
// is revealed from the vault with a reason, by those who may read it (D41).
import { useQuery } from "@tanstack/react-query";
import { Button, Card, StatusBadge } from "@uplifta/ui";
import { useState } from "react";
import { useParams } from "react-router";
import { useAction } from "../action.ts";
import { api, type Grievance } from "../api.ts";
import { shortId } from "../ids.ts";
import { GRIEVANCE_HANDLERS, INTEGRITY, hasRole } from "../modules.ts";
import { Facts, Page, ReasonInput, Show, Who } from "../parts.tsx";
import { PersonLink } from "../people.tsx";
import { Revealable } from "../reveal.tsx";
import { useSession } from "../session.tsx";
import { CHANNEL_NAMES, COUNTRY_NAMES, GRIEVANCE_KIND, moment, text } from "../text.ts";
import { GrievanceBadge } from "./grievances.tsx";

const words = text.grievance;
const list = text.grievances;

/** A reason, then one action: pausing payouts or resolving. */
function WithReason(props: {
  title: string;
  lead: string;
  why: string;
  label: string;
  primary?: boolean;
  send: (reason: string, key: string) => Promise<Grievance>;
}) {
  const [reason, setReason] = useState("");
  const act = useAction((said: string, key) => props.send(said, key));
  return (
    <Card title={props.title}>
      <form
        className="flex max-w-xl flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          act.run(reason.trim());
        }}
      >
        <p>{props.lead}</p>
        <ReasonInput label={props.why} value={reason} onChange={setReason} />
        <div>
          <Button
            type="submit"
            variant={props.primary === true ? "primary" : "outline"}
            pending={act.isPending}
          >
            {props.label}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function GrievancePage() {
  const { id = "" } = useParams();
  const { staff } = useSession();
  const query = useQuery({ queryKey: ["grievance", id], queryFn: () => api.grievance(id) });
  const take = useAction((version: number, key) => api.takeGrievance(id, version, key));
  return (
    <Page
      title={query.data === undefined ? text.pages.grievances.name : words.name(query.data.number)}
      lead={
        query.data !== undefined && (
          <div role="status" className="flex flex-wrap gap-2">
            <GrievanceBadge status={query.data.status} />
            {query.data.holding && <StatusBadge tone="attention">{list.paused}</StatusBadge>}
          </div>
        )
      }
    >
      <Show query={query}>
        {(found) => {
          const misconduct = found.kind === "staff_misconduct";
          const handles = hasRole(staff, misconduct ? INTEGRITY : GRIEVANCE_HANDLERS);
          const mine = found.status === "taken" && found.owner === staff.id;
          return (
            <>
              <Card title={GRIEVANCE_KIND[found.kind]}>
                {!found.complete && <p className="mb-4">{words.restricted}</p>}
                <Facts
                  rows={[
                    [
                      list.number,
                      <span key="" className="font-mono">
                        {found.number}
                      </span>,
                    ],
                    [list.channel, CHANNEL_NAMES[found.channel]],
                    [list.country, COUNTRY_NAMES[found.country]],
                    [list.filed, moment(found.filed_at)],
                    !found.complete
                      ? null
                      : [
                          words.person,
                          found.beneficiary_id === null ? (
                            words.nobody
                          ) : misconduct ? (
                            // Integrity officers do not read the registry.
                            <span key="" className="font-mono">
                              {shortId(found.beneficiary_id)}
                            </span>
                          ) : (
                            <PersonLink
                              key=""
                              person={{
                                beneficiary_id: found.beneficiary_id,
                                registration_code: null,
                              }}
                            />
                          ),
                        ],
                    !found.complete
                      ? null
                      : [
                          words.words,
                          found.words_token === null ? (
                            words.noWords
                          ) : (
                            <Revealable
                              key=""
                              token={found.words_token}
                              label={words.wordsLabel}
                              allowed={handles}
                            />
                          ),
                        ],
                    !found.complete
                      ? null
                      : [
                          list.owner,
                          found.owner === null ? list.nobody : <Who key="" id={found.owner} />,
                        ],
                    found.resolution === null ? null : [words.resolution, found.resolution],
                    found.resolved_at === null
                      ? null
                      : [
                          words.resolvedBy,
                          <span key="">
                            {found.resolved_by === null ? (
                              text.none
                            ) : (
                              <Who id={found.resolved_by} />
                            )}
                            , {moment(found.resolved_at)}
                          </span>,
                        ],
                  ]}
                />
                {found.status === "open" && handles && found.complete && (
                  <div className="mt-4 flex flex-col gap-3">
                    <p>{words.takeLead}</p>
                    <div>
                      <Button
                        pending={take.isPending}
                        onClick={() => {
                          take.run(found.version);
                        }}
                      >
                        {words.take}
                      </Button>
                    </div>
                  </div>
                )}
              </Card>
              {mine && !found.holding && found.beneficiary_id !== null && (
                <WithReason
                  title={words.hold}
                  lead={words.holdLead}
                  why={words.holdWhy}
                  label={words.holdDo}
                  send={(reason, key) =>
                    api.holdForGrievance(id, { version: found.version, reason }, key)
                  }
                />
              )}
              {mine && (
                <WithReason
                  title={words.resolve}
                  lead={words.resolveLead}
                  why={words.resolveWhy}
                  label={words.resolveDo}
                  primary
                  send={(resolution, key) =>
                    api.resolveGrievance(id, { version: found.version, resolution }, key)
                  }
                />
              )}
            </>
          );
        }}
      </Show>
    </Page>
  );
}
