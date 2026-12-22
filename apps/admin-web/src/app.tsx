import { Logo } from "@uplifta/ui";
import { useEffect, type ReactNode } from "react";
import { Link, NavLink, Outlet, Route, Routes, useLocation } from "react-router";
import { MODULES, hasRole, modulesFor, type PageLink } from "./modules.ts";
import { BatchPage } from "./pages/batch.tsx";
import { BatchesPage } from "./pages/batches.tsx";
import { EntryPage } from "./pages/entry.tsx";
import { HomePage } from "./pages/home.tsx";
import {
  InsightsMoneyPage,
  InsightsPayoutsPage,
  InsightsProgrammesPage,
  InsightsRiskPage,
} from "./pages/insights.tsx";
import { LedgerPage } from "./pages/ledger.tsx";
import { NewBatchPage } from "./pages/new-batch.tsx";
import { ProgrammePage } from "./pages/programme.tsx";
import { ProgrammesPage } from "./pages/programmes.tsx";
import { GrievancePage } from "./pages/grievance.tsx";
import { GrievancesPage } from "./pages/grievances.tsx";
import { ReconCasePage } from "./pages/recon-case.tsx";
import { ReconciliationPage } from "./pages/reconciliation.tsx";
import { ReviewsPage } from "./pages/reviews.tsx";
import { SignInPage } from "./pages/sign-in.tsx";
import { StatementPage } from "./pages/statement.tsx";
import { StopsPage } from "./pages/stops.tsx";
import { TrailPage } from "./pages/trail.tsx";
import { CasePage } from "./pages/case.tsx";
import { ComparePage } from "./pages/compare.tsx";
import { PersonPage } from "./pages/person.tsx";
import { RegistryPage } from "./pages/registry.tsx";
import { TransferPage } from "./pages/transfer.tsx";
import { VerifyPage } from "./pages/verify.tsx";
import { LINK, Loading, Page } from "./parts.tsx";
import { useSession } from "./session.tsx";
import { ROLE_NAMES, text } from "./text.ts";

const ITEM =
  "flex min-h-10 items-center justify-between gap-2 rounded-lg px-3 text-sm font-semibold " +
  "hover:underline aria-[current=page]:bg-lime aria-[current=page]:text-forest";

function Navigation() {
  const { staff } = useSession();
  return (
    <nav
      aria-label={text.nav.label}
      className="bg-forest px-3 py-4 text-ivory lg:w-60 lg:shrink-0 lg:py-6"
    >
      <ul className="flex flex-wrap gap-x-4 gap-y-3 lg:flex-col lg:gap-y-5">
        <li className="lg:w-full">
          <NavLink to="/" end className={ITEM}>
            {text.nav.home}
          </NavLink>
        </li>
        {modulesFor(staff).map(({ id, pages }) => {
          const single =
            pages.length === 1 && text.pages[pages[0]?.id ?? "registry"].name === text.modules[id];
          const links = pages.map((page) => (
            <li key={page.id}>
              <NavLink to={page.path} className={ITEM}>
                {text.pages[page.id].name}
                {page.later === true && (
                  <span className="rounded-full border border-current px-2 text-xs font-medium">
                    {text.nav.later}
                  </span>
                )}
              </NavLink>
            </li>
          ));
          if (single) return links;
          return (
            <li key={id} className="lg:w-full">
              <p className="px-3 pb-1 text-xs font-bold tracking-wide text-lime uppercase">
                {text.modules[id]}
              </p>
              <ul className="flex flex-wrap lg:flex-col">{links}</ul>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function Header() {
  const { state, staff, signOut } = useSession();
  return (
    <header className="border-b border-forest/15 bg-ivory">
      <p className="bg-forest px-5 py-2 text-center text-sm text-ivory lg:border-b lg:border-ivory/20">
        {text.demo}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-x-4 px-3 py-2 sm:px-5">
        <Link to="/" className="rounded-lg">
          <span className="hidden sm:block">
            <Logo variant="full" height={56} />
          </span>
          <span className="block sm:hidden">
            <Logo variant="symbol" height={40} />
          </span>
        </Link>
        {state === "staff" && (
          <div className="flex items-center gap-4 text-sm">
            <p>{staff.roles.map((role) => ROLE_NAMES[role] ?? role).join(", ")}</p>
            <button
              type="button"
              onClick={signOut}
              className="min-h-11 cursor-pointer rounded-full px-3 font-semibold hover:underline"
            >
              {text.nav.signOut}
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

function Layout() {
  const { state } = useSession();
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:bg-white focus:p-3"
      >
        {text.skip}
      </a>
      <Header />
      <div className="flex grow flex-col lg:flex-row">
        {state === "staff" && <Navigation />}
        <main
          id="content"
          tabIndex={-1}
          className="min-w-0 grow px-4 py-6 focus:shadow-none focus:outline-none sm:px-8 sm:py-8"
        >
          <div className="mx-auto max-w-6xl">
            {/* Where they are stays in the address bar, and they come back to it. */}
            {state === "loading" ? <Loading /> : state === "guest" ? <SignInPage /> : <Outlet />}
          </div>
        </main>
      </div>
    </div>
  );
}

/** Says so instead of asking a service that will refuse. The service is what keeps people out. */
function For({ page, children }: { page: PageLink["id"]; children: ReactNode }) {
  const { staff } = useSession();
  const roles = MODULES.flatMap(({ pages }) => pages).find(({ id }) => id === page)?.roles ?? [];
  return hasRole(staff, roles) ? (
    children
  ) : (
    <Page title={text.notYours.title} lead={text.notYours.body} />
  );
}

const Later = ({ page }: { page: PageLink["id"] }) => (
  <Page title={text.pages[page].name} lead={text.later} />
);

/** Every page with an id of its own starts from nothing when the id changes. */
function Fresh({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <div key={pathname}>{children}</div>;
}

const NotFound = () => (
  <Page
    title={text.notFound.title}
    lead={
      <Link to="/" className={LINK}>
        {text.notFound.home}
      </Link>
    }
  />
);

const PAGES: readonly (readonly [string, PageLink["id"], ReactNode])[] = [
  ["programmes", "programmes", <ProgrammesPage key="" />],
  ["programmes/:id", "programmes", <ProgrammePage key="" />],
  ["registry", "registry", <RegistryPage key="" />],
  ["registry/people/:id", "registry", <PersonPage key="" />],
  ["verify", "verify", <VerifyPage key="" />],
  ["registry/duplicates/:id/:other", "registry", <ComparePage key="" />],
  ["verify/cases/:id", "verify", <CasePage key="" />],
  ["beneficiary/grievances", "grievances", <GrievancesPage key="" />],
  ["beneficiary/grievances/:id", "grievances", <GrievancePage key="" />],
  ["pay/batches", "batches", <BatchesPage key="" />],
  ["pay/batches/new", "batches", <NewBatchPage key="" />],
  ["pay/batches/:id", "batches", <BatchPage key="" />],
  ["pay/payments/:id", "batches", <TransferPage key="" />],
  ["pay/reviews", "reviews", <ReviewsPage key="" />],
  ["pay/stops", "stops", <StopsPage key="" />],
  ["pay/reconciliation", "reconciliation", <ReconciliationPage key="" />],
  ["pay/reconciliation/:id", "reconciliation", <ReconCasePage key="" />],
  ["insights/programmes", "insights-programmes", <InsightsProgrammesPage key="" />],
  ["insights/payouts", "insights-payouts", <InsightsPayoutsPage key="" />],
  ["insights/money", "insights-money", <InsightsMoneyPage key="" />],
  ["insights/risk", "insights-risk", <InsightsRiskPage key="" />],
  ["trace/audit", "trail", <TrailPage key="" />],
  ["trace/ledger", "ledger", <LedgerPage key="" />],
  ["trace/ledger/accounts/:code", "ledger", <StatementPage key="" />],
  ["trace/ledger/entries/:id", "ledger", <EntryPage key="" />],
  ...MODULES.flatMap(({ pages }) => pages)
    .filter(({ later }) => later === true)
    .map(({ id, path }) => [path.slice(1), id, <Later key="" page={id} />] as const),
];

export const App = () => (
  <Routes>
    <Route element={<Layout />}>
      <Route index element={<HomePage />} />
      {PAGES.map(([path, page, element]) => (
        <Route
          key={path}
          path={path}
          element={
            <For page={page}>
              <Fresh>{element}</Fresh>
            </For>
          }
        />
      ))}
      <Route path="*" element={<NotFound />} />
    </Route>
  </Routes>
);
