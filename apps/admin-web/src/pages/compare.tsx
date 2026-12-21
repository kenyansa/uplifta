import { useQuery } from "@tanstack/react-query";
import { Card } from "@uplifta/ui";
import { useParams } from "react-router";
import { api } from "../api.ts";
import { ApiError } from "../errors.ts";
import { hasRole } from "../modules.ts";
import { Page, Show } from "../parts.tsx";
import { PersonLink } from "../people.tsx";
import { useSession } from "../session.tsx";
import { text } from "../text.ts";
import { Files, JUDGES, Private, RecordFacts, REVEALERS } from "./person.tsx";

/** One side. Somebody in a programme the reader does not work on stays a status only. */
function Side({ id, title }: { id: string; title: string }) {
  const { staff } = useSession();
  const person = useQuery({
    queryKey: ["person", id],
    queryFn: () => api.person(id),
    retry: (failures, error) =>
      !(error instanceof ApiError && error.status === 403) && failures < 2,
  });
  const reveals = hasRole(staff, REVEALERS);
  const tokens = useQuery({
    queryKey: ["tokens", id],
    queryFn: () => api.tokens(id),
    enabled: reveals && person.data !== undefined,
  });
  if (person.error instanceof ApiError && person.error.status === 403) {
    return (
      <Card title={title}>
        <p>{text.compare.elsewhere}</p>
      </Card>
    );
  }
  return (
    <Card title={title}>
      <Show query={person}>
        {(found) => (
          <div className="flex flex-col gap-6">
            <p>
              <PersonLink person={found} />
            </p>
            <RecordFacts person={found} />
            {reveals && (
              <Show query={tokens}>
                {(given) => (
                  <div className="flex flex-col gap-6">
                    <Private tokens={given} />
                    {hasRole(staff, JUDGES) && <Files tokens={given} />}
                  </div>
                )}
              </Show>
            )}
          </div>
        )}
      </Show>
    </Card>
  );
}

/** Two records side by side (§9.2 KYB-5). People decide; nobody is merged. */
export function ComparePage() {
  const words = text.compare;
  const { id = "", other = "" } = useParams();
  return (
    <Page title={words.title} lead={words.lead}>
      <div className="grid items-start gap-4 md:grid-cols-2">
        <Side id={id} title={words.first} />
        <Side id={other} title={words.other} />
      </div>
    </Page>
  );
}
