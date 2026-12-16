import { Button, buttonClass } from "@uplifta/ui";
import { format, parse } from "@uplifta/money";
import type { SyntheticEvent } from "react";
import { Link, useNavigate } from "react-router";
import { COUNTRIES } from "../api.ts";
import { presetsFor, toParams, useGiftChoices, useGivingOptions } from "../gift-form.tsx";
import { Choices, PageTitle } from "../parts.tsx";
import { COUNTRY_NAMES, text } from "../text.ts";

const words = text.home;
const SECTION = "mx-auto w-full max-w-6xl px-5 py-14 sm:py-20";
const HEADING = "text-2xl font-extrabold text-balance sm:text-3xl";

function QuickGift() {
  const navigate = useNavigate();
  const { choices, choose } = useGiftChoices(useGivingOptions().data);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    void navigate(`/give?${toParams(choices).toString()}`);
  };
  return (
    <form
      onSubmit={submit}
      aria-label={words.quickTitle}
      className="flex flex-col gap-5 rounded-3xl border border-forest/15 bg-white p-6 sm:p-8"
    >
      <p className="text-xl font-bold">{words.quickTitle}</p>
      <Choices
        legend={text.give.how}
        value={choices.schedule}
        onChange={(schedule) => {
          choose({ schedule });
        }}
        options={[
          { value: "one_off", label: text.give.once },
          { value: "monthly", label: text.give.monthly },
        ]}
      />
      <Choices
        legend={text.give.amount}
        value={choices.amount}
        onChange={(amount) => {
          choose({ amount });
        }}
        options={presetsFor(choices.currency).map((amount) => ({
          value: amount,
          label: format(parse(amount, choices.currency)),
        }))}
      />
      <Button type="submit">{words.quickButton}</Button>
    </form>
  );
}

export function HomePage() {
  return (
    <>
      <section
        className={`${SECTION} grid items-center gap-10 lg:grid-cols-[1.25fr_1fr] lg:gap-16`}
      >
        <div>
          <PageTitle
            title={words.title}
            className="text-5xl leading-[1.05] font-extrabold tracking-tight text-balance sm:text-7xl"
          />
          <p className="mt-6 max-w-prose text-lg text-forest/80 sm:text-xl">{words.lead}</p>
        </div>
        <QuickGift />
      </section>

      <section aria-labelledby="how" className="bg-forest text-ivory">
        <div className={SECTION}>
          <h2 id="how" className={HEADING}>
            {words.howTitle}
          </h2>
          {/* A path with stops, because a gift really passes these in this order. */}
          <ol className="mt-10 grid gap-8 lg:grid-cols-4 lg:gap-0">
            {words.how.map(({ title, body }) => (
              <li
                key={title}
                className="relative border-l-2 border-lime pl-6 lg:border-t-2 lg:border-l-0 lg:pt-7 lg:pr-6 lg:pl-0"
              >
                <span
                  aria-hidden="true"
                  className="absolute top-1 -left-[9px] size-4 rounded-full bg-lime lg:-top-[9px] lg:left-0"
                />
                <h3 className="text-lg font-bold">{title}</h3>
                <p className="mt-2">{body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section aria-labelledby="why" className={SECTION}>
        <h2 id="why" className={HEADING}>
          {words.whyTitle}
        </h2>
        <div className="mt-8 divide-y divide-forest/15 border-y border-forest/15">
          {words.why.map(({ title, body }) => (
            <div key={title} className="grid gap-1 py-6 md:grid-cols-[1fr_1.5fr] md:gap-8">
              <h3 className="text-lg font-bold">{title}</h3>
              <p className="max-w-prose text-forest/80">{body}</p>
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="where" className={`${SECTION} pt-0 sm:pt-0`}>
        <h2 id="where" className={HEADING}>
          {words.whereTitle}
        </h2>
        <p className="mt-2 text-forest/80">{words.whereBody}</p>
        <ul className="mt-6 flex flex-wrap gap-3">
          {COUNTRIES.map((country) => (
            <li key={country}>
              <Link
                to={`/give?country=${country}`}
                aria-label={words.giveTo(COUNTRY_NAMES[country])}
                className={buttonClass("outline")}
              >
                {COUNTRY_NAMES[country]}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
