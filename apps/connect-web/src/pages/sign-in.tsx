import { useMutation } from "@tanstack/react-query";
import { Button, Input } from "@uplifta/ui";
import { useEffect, useState, type SyntheticEvent } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import { ApiError, api } from "../api.ts";
import { Failure, Notice, Page } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { text } from "../text.ts";

const words = text.signIn;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A page of ours: an address from a link must never lead to another site. */
const ownPage = (path: string | null) =>
  path !== null && /^\/(?![/\\])/.test(path) ? path : "/giving";

/** The click matters: mail scanners open links, and would use this one up. */
function Confirm({ link, next, onInvalid }: { link: string; next: string; onInvalid: () => void }) {
  const session = useSession();
  const navigate = useNavigate();
  const entering = useMutation({
    mutationFn: () => session.signIn(link),
    onSuccess: () => navigate(next, { replace: true }),
    onError: (error) => {
      if (error instanceof ApiError && error.status === 410) onInvalid();
    },
  });
  return (
    <Page title={words.confirmTitle} lead={words.confirmBody}>
      {entering.isError && <Failure error={entering.error} />}
      <div>
        <Button
          pending={entering.isPending || entering.isSuccess}
          onClick={() => {
            entering.mutate();
          }}
        >
          {words.confirm}
        </Button>
      </div>
    </Page>
  );
}

function Ask({ next, expired }: { next: string; expired: boolean }) {
  const [email, setEmail] = useState("");
  const [wrong, setWrong] = useState(false);
  const asking = useMutation({ mutationFn: () => api.requestLink(email.trim(), next) });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const good = EMAIL.test(email.trim());
    setWrong(!good);
    if (good && !asking.isPending) asking.mutate();
  };
  if (asking.isSuccess) {
    return (
      <Page title={words.sentTitle} lead={words.sentBody(email.trim())}>
        <div>
          <Button
            variant="outline"
            onClick={() => {
              asking.reset();
            }}
          >
            {words.other}
          </Button>
        </div>
      </Page>
    );
  }
  return (
    <Page title={words.title} lead={words.lead}>
      {expired && <Notice tone="danger">{words.expired}</Notice>}
      <form noValidate onSubmit={submit} className="flex flex-col gap-5">
        <Input
          label={words.email}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => {
            setEmail(event.currentTarget.value);
          }}
          error={wrong ? text.give.emailWrong : undefined}
        />
        {asking.isError && <Failure error={asking.error} />}
        <Button type="submit" pending={asking.isPending}>
          {words.send}
        </Button>
      </form>
    </Page>
  );
}

export function SignInPage() {
  const { hash, pathname, search } = useLocation();
  const [params] = useSearchParams();
  const session = useSession();
  const [expired, setExpired] = useState(false);
  const [used, setUsed] = useState<{ link: string; next: string | null }>();

  // Taken out of the address at once: it must not stay in the history.
  const secret = new URLSearchParams(hash.slice(1));
  const link = secret.get("link");
  if (link !== null && used?.link !== link) setUsed({ link, next: secret.get("next") });
  useEffect(() => {
    if (link !== null) window.history.replaceState(null, "", pathname + search);
  }, [link, pathname, search]);

  const next = ownPage(used?.next ?? params.get("next"));
  if (used !== undefined && !expired) {
    return (
      <Confirm
        link={used.link}
        next={next}
        onInvalid={() => {
          setExpired(true);
        }}
      />
    );
  }
  if (session.state === "donor") return <Navigate replace to={next} />;
  return <Ask next={next} expired={expired} />;
}
