import { Logo, buttonClass, useToast } from "@uplifta/ui";
import { useEffect } from "react";
import { Link, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from "react-router";
import { GiftPage } from "./pages/gift.tsx";
import { GivePage } from "./pages/give.tsx";
import { GivingPage } from "./pages/giving.tsx";
import { HomePage } from "./pages/home.tsx";
import { ImpactPage } from "./pages/impact.tsx";
import { PayPage } from "./pages/pay.tsx";
import { SignInPage } from "./pages/sign-in.tsx";
import { ThanksPage } from "./pages/thanks.tsx";
import { Page, messageFor } from "./parts.tsx";
import { useSession } from "./session.tsx";
import { text } from "./text.ts";

const LINK =
  "inline-flex min-h-11 cursor-pointer items-center rounded-full px-3 font-semibold hover:underline aria-[current=page]:underline";

function Header() {
  const session = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const leave = async () => {
    try {
      await session.signOut();
      await navigate("/");
    } catch (error) {
      toast({ tone: "danger", title: messageFor(error) });
    }
  };
  return (
    <header className="border-b border-forest/15 bg-ivory print:hidden">
      <p className="bg-forest px-5 py-2 text-center text-sm text-ivory">{text.demo}</p>
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-4 px-3 py-2 sm:px-5">
        <Link to="/" className="rounded-lg">
          <span className="hidden sm:block">
            <Logo variant="full" height={64} />
          </span>
          <span className="block sm:hidden">
            <Logo variant="symbol" height={44} />
          </span>
        </Link>
        <nav aria-label={text.nav.label} className="flex items-center gap-1 text-sm sm:text-base">
          <NavLink to="/impact" className={LINK}>
            {text.nav.impact}
          </NavLink>
          {session.state === "guest" && (
            <NavLink to="/sign-in" className={LINK}>
              {text.nav.signIn}
            </NavLink>
          )}
          {session.state === "donor" && (
            <>
              <NavLink to="/giving" className={LINK}>
                {text.nav.giving}
              </NavLink>
              <button type="button" className={LINK} onClick={() => void leave()}>
                {text.nav.signOut}
              </button>
            </>
          )}
          <Link to="/give" className={buttonClass()}>
            {text.nav.give}
          </Link>
        </nav>
      </div>
    </header>
  );
}

function Layout() {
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
      <main id="content" tabIndex={-1} className="grow focus:outline-none focus:shadow-none">
        <Outlet />
      </main>
      <footer className="border-t border-forest/15 px-5 py-8 text-center text-sm text-forest/75 print:hidden">
        {text.footer.values}
      </footer>
    </div>
  );
}

const NotFound = () => (
  <Page title={text.notFound.title} lead={text.notFound.body}>
    <div>
      <Link to="/" className={buttonClass()}>
        {text.notFound.home}
      </Link>
    </div>
  </Page>
);

export const App = () => (
  <Routes>
    <Route element={<Layout />}>
      <Route index element={<HomePage />} />
      <Route path="impact" element={<ImpactPage />} />
      <Route path="give" element={<GivePage />} />
      <Route path="give/:id" element={<PayPage />} />
      <Route path="thank-you/:id" element={<ThanksPage />} />
      <Route path="sign-in" element={<SignInPage />} />
      <Route path="giving" element={<GivingPage />} />
      <Route path="giving/:id" element={<GiftPage />} />
      <Route path="*" element={<NotFound />} />
    </Route>
  </Routes>
);
