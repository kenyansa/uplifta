import { useQuery } from "@tanstack/react-query";
import { Button, Card, buttonClass } from "@uplifta/ui";
import { Link, useLocation, useParams } from "react-router";
import { api } from "../api.ts";
import { Failure, Loading, Page, Receipt } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { inCountry, text } from "../text.ts";

const words = text.thanks;

export function ThanksPage() {
  const { id = "" } = useParams();
  const { state } = useSession();
  const emailed = (useLocation().state as { emailed?: boolean } | null)?.emailed === true;
  const donation = useQuery({ queryKey: ["donation", id], queryFn: () => api.donation(id) });
  const { data: gift } = donation;
  if (gift === undefined) {
    return (
      <Page title={words.title}>
        {donation.isError ? (
          <Failure error={donation.error} onRetry={() => void donation.refetch()} />
        ) : (
          <Loading />
        )}
      </Page>
    );
  }
  const { restriction } = gift;
  const country = restriction.kind === "country" ? restriction.country : null;
  return (
    <Page title={words.title} lead={words.lead(inCountry(country))}>
      <Card title={words.receiptTitle}>
        <Receipt gift={gift} />
        <p className="mt-4 text-forest/80">{emailed ? words.sent : words.keep}</p>
      </Card>
      <div className="flex flex-wrap gap-3 print:hidden">
        <Link to={state === "donor" ? "/giving" : "/give"} className={buttonClass()}>
          {state === "donor" ? words.see : words.more}
        </Link>
        <Button
          variant="outline"
          onClick={() => {
            window.print();
          }}
        >
          {words.print}
        </Button>
      </div>
    </Page>
  );
}
