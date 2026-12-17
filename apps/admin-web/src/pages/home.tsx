import { useQuery } from "@tanstack/react-query";
import { Card, buttonClass } from "@uplifta/ui";
import { Link } from "react-router";
import { api } from "../api.ts";
import { READ_PAYOUTS, hasRole, modulesFor } from "../modules.ts";
import { LINK, Notice, Page, Show } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { count, text } from "../text.ts";

const MANY = 100;
/** What waits for people. Not how much there is: that can be thousands. */
const some = (n: number, more: boolean) => `${count(n)}${more ? "+" : ""}`;

function Waiting() {
  const batches = useQuery({
    queryKey: ["batches", "risk_screened"],
    queryFn: () => api.batches("risk_screened", MANY),
    refetchInterval: 15_000,
  });
  const reviews = useQuery({
    queryKey: ["reviews", null],
    queryFn: () => api.reviews(null),
    refetchInterval: 15_000,
  });
  const card = (title: string, number: string, to: string) => (
    <Card title={title}>
      <div className="flex items-end justify-between gap-4">
        <p className="text-4xl font-extrabold tabular-nums">{number}</p>
        <Link to={to} className={buttonClass("outline", "sm")}>
          {text.home.open}
          <span className="sr-only">: {title}</span>
        </Link>
      </div>
    </Card>
  );
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div>
        <Show query={batches}>
          {(found) =>
            card(
              text.home.toApprove,
              some(found.length, found.length === MANY),
              "/pay/batches?status=risk_screened",
            )
          }
        </Show>
      </div>
      <div>
        <Show query={reviews}>
          {({ transfers, next }) =>
            card(text.home.toReview, some(transfers.length, next !== null), "/pay/reviews")
          }
        </Show>
      </div>
    </div>
  );
}

export function HomePage() {
  const { staff } = useSession();
  const pages = modulesFor(staff).flatMap((module) => module.pages);
  return (
    <Page title={text.home.title}>
      {pages.length === 0 && <Notice tone="attention">{text.signIn.noRole}</Notice>}
      {hasRole(staff, READ_PAYOUTS) && <Waiting />}
      {pages.length > 0 && (
        <Card title={text.home.modules}>
          <ul className="divide-y divide-forest/15">
            {pages
              .filter(({ later }) => later !== true)
              .map(({ id, path }) => (
                <li key={id} className="flex flex-wrap gap-x-4 gap-y-1 py-3">
                  <Link to={path} className={`${LINK} w-40`}>
                    {text.pages[id].name}
                  </Link>
                  <span className="text-forest/80">{text.pages[id].about}</span>
                </li>
              ))}
          </ul>
        </Card>
      )}
    </Page>
  );
}
