import { useMutation } from "@tanstack/react-query";
import { compare, format, fromMinor, parse, type CurrencyCode } from "@uplifta/money";
import { Button, Input, Select, buttonClass } from "@uplifta/ui";
import { useRef, useState, type SyntheticEvent } from "react";
import { Link, useNavigate } from "react-router";
import { COUNTRIES, api, type Country, type NewGift } from "../api.ts";
import {
  checkAmount,
  presetsFor,
  toParams,
  useGiftChoices,
  useGivingOptions,
} from "../gift-form.tsx";
import { Choices, Failure, Loading, Notice, Page } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, text } from "../text.ts";

const words = text.give;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME = /\p{L}.*\p{L}/u;

export function GivePage() {
  const options = useGivingOptions();
  const { choices, choose } = useGiftChoices(options.data);
  const session = useSession();
  const navigate = useNavigate();
  const [typedEmail, setTypedEmail] = useState<string>();
  const [typedName, setTypedName] = useState("");
  const [checked, setChecked] = useState(false);
  /** One key for one gift: pressing the button twice makes it once (ING-8). */
  const request = useRef({ gift: "", key: "" });

  const { currency, amount, schedule, country } = choices;
  const email = (typedEmail ?? session.email).trim();
  const result = checkAmount(amount, currency, options.data);
  const amountProblem = "problem" in result ? result.problem : undefined;
  const emailProblem = email !== "" && !EMAIL.test(email) ? words.emailWrong : undefined;
  const offer = options.data?.currencies.find((entry) => entry.currency === currency);
  const needsName =
    offer !== undefined &&
    "amount" in result &&
    compare(result.amount, fromMinor(offer.name_from_minor, currency)) >= 0;
  const name = needsName ? typedName.trim() : "";
  const nameProblem = needsName && !NAME.test(name) ? words.nameMissing : undefined;
  const noMonthly = schedule === "monthly" && offer?.monthly === false;
  const mustSignIn = schedule === "monthly" && !noMonthly && session.state === "guest";

  const giving = useMutation({
    mutationFn: ({ gift, key }: { gift: NewGift; key: string }) => api.give(gift, key),
    onSuccess: (donation, { gift }) =>
      navigate(`/give/${donation.donation_id}`, {
        state: { choices: toParams(choices).toString(), emailed: gift.email !== "" },
      }),
  });

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!("amount" in result) || emailProblem !== undefined || nameProblem !== undefined) return;
    if (noMonthly || mustSignIn) return;
    if (giving.isPending || giving.isSuccess) return;
    const gift: NewGift = {
      amount: result.amount,
      schedule,
      restriction: country === null ? { kind: "unrestricted" } : { kind: "country", country },
      email,
      name,
    };
    const same = JSON.stringify([toParams(choices).toString(), email, name]);
    if (request.current.gift !== same) request.current = { gift: same, key: crypto.randomUUID() };
    giving.mutate({ gift, key: request.current.key });
  };

  if (options.isPending) {
    return (
      <Page title={words.title}>
        <Loading />
      </Page>
    );
  }
  if (options.isError) {
    return (
      <Page title={words.title}>
        <Failure error={options.error} onRetry={() => void options.refetch()} />
      </Page>
    );
  }

  const presets = presetsFor(currency);
  return (
    <Page title={words.title}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-6">
        <Choices
          legend={words.how}
          value={schedule}
          onChange={(next) => {
            choose({ schedule: next });
          }}
          options={[
            { value: "one_off", label: words.once },
            { value: "monthly", label: words.monthly },
          ]}
        />
        <Select
          label={words.currency}
          value={currency}
          onChange={(event) => {
            const next = event.currentTarget.value as CurrencyCode;
            // The same number means something else in another currency.
            choose({ currency: next, amount: presetsFor(next)[1] ?? "" });
          }}
        >
          {options.data.currencies.map((entry) => (
            <option key={entry.currency} value={entry.currency}>
              {entry.currency}
              {entry.method === "mpesa" ? " (M-Pesa)" : ""}
            </option>
          ))}
        </Select>
        <Choices
          legend={words.amount}
          columns="grid-cols-2 sm:grid-cols-4"
          value={amount}
          onChange={(next) => {
            choose({ amount: next });
          }}
          options={presets.map((preset) => ({
            value: preset,
            label: format(parse(preset, currency)),
          }))}
        />
        <Input
          label={words.otherAmount(currency)}
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(event) => {
            choose({ amount: event.currentTarget.value });
          }}
          error={checked ? amountProblem : undefined}
        />
        <Select
          label={words.where}
          value={country ?? ""}
          onChange={(event) => {
            const next = event.currentTarget.value;
            choose({ country: next === "" ? null : (next as Country) });
          }}
        >
          <option value="">{words.anywhere}</option>
          {COUNTRIES.map((code) => (
            <option key={code} value={code}>
              {COUNTRY_NAMES[code]}
            </option>
          ))}
        </Select>
        <Input
          label={words.email}
          hint={words.emailHint}
          type="email"
          autoComplete="email"
          value={typedEmail ?? session.email}
          onChange={(event) => {
            setTypedEmail(event.currentTarget.value);
          }}
          error={checked ? emailProblem : undefined}
        />
        {needsName && (
          <Input
            label={words.name}
            hint={words.nameHint}
            autoComplete="name"
            maxLength={200}
            value={typedName}
            onChange={(event) => {
              setTypedName(event.currentTarget.value);
            }}
            error={checked ? nameProblem : undefined}
          />
        )}
        {noMonthly && <Notice>{words.monthlyCard}</Notice>}
        {giving.isError && <Failure error={giving.error} />}
        {mustSignIn ? (
          <Notice>
            <p>{words.monthlySignIn}</p>
            <div className="mt-3">
              <Link
                to={`/sign-in?${new URLSearchParams({ next: `/give?${toParams(choices).toString()}` }).toString()}`}
                className={buttonClass()}
              >
                {words.signInFirst}
              </Link>
            </div>
          </Notice>
        ) : (
          <Button type="submit" pending={giving.isPending} disabled={noMonthly}>
            {words.next}
          </Button>
        )}
      </form>
    </Page>
  );
}
