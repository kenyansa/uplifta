// Who is eligible in a programme, and the programme manager's way to change it.
import { useQuery } from "@tanstack/react-query";
import { Button, Card, Input, useToast } from "@uplifta/ui";
import { useState } from "react";
import { useAction } from "./action.ts";
import { api, type Rule, type RuleSet } from "./api.ts";
import { Facts, Notice, ReasonInput, Show, Who } from "./parts.tsx";
import { day, text } from "./text.ts";

type YesOrNoFact = Exclude<Rule["fact"], "household_members">;
const YES_OR_NO: readonly YesOrNoFact[] = [
  "in_census",
  "counted_before_announcement",
  "in_target_area",
];
/** The ids rules have had since the templates (registry-svc TEMPLATE_RULES). */
const IDS: Record<Rule["fact"], string> = {
  in_census: "in_census",
  counted_before_announcement: "counted_in_time",
  in_target_area: "in_target_area",
  household_members: "household_size",
};

export function ruleText(rule: Rule): string {
  const words = text.rules;
  if (rule.fact === "household_members") return words.members(rule.at_least, rule.at_most);
  return `${rule.is ? words.must : words.mustNot}: ${rule.description}`;
}

/** Which facts are asked for. Each rule asks that a fact holds. */
function Editor({ current, programme }: { current: RuleSet; programme: string }) {
  const words = text.rules;
  const toast = useToast();
  const known = new Map(current.rules.map((rule) => [rule.fact, rule]));
  const [on, setOn] = useState<ReadonlySet<Rule["fact"]>>(new Set(known.keys()));
  const members = known.get("household_members");
  const [least, setLeast] = useState(
    members?.fact === "household_members" && members.at_least !== undefined
      ? String(members.at_least)
      : "",
  );
  const [most, setMost] = useState(
    members?.fact === "household_members" && members.at_most !== undefined
      ? String(members.at_most)
      : "",
  );
  const [reason, setReason] = useState("");
  const save = useAction(
    (input: { rules: Rule[]; reason: string }, key) =>
      api.changeRules(programme, { ...input, version: current.version }, key),
    () => {
      setReason("");
      toast({ tone: "success", title: words.saved });
    },
  );
  const rules: Rule[] = [
    ...YES_OR_NO.filter((fact) => on.has(fact)).map((fact): Rule => {
      const before = known.get(fact);
      return before ?? { id: IDS[fact], fact, is: true, description: words.facts[fact] };
    }),
    ...(on.has("household_members") && (least !== "" || most !== "")
      ? [
          {
            id: known.get("household_members")?.id ?? IDS.household_members,
            fact: "household_members" as const,
            description: words.facts.household_members,
            ...(least === "" ? {} : { at_least: Number(least) }),
            ...(most === "" ? {} : { at_most: Number(most) }),
          },
        ]
      : []),
  ];
  const toggle = (fact: Rule["fact"], checked: boolean) => {
    setOn((before) => {
      const next = new Set(before);
      if (checked) next.add(fact);
      else next.delete(fact);
      return next;
    });
  };
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.run({ rules, reason: reason.trim() });
      }}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-semibold">{words.change}</legend>
        {[...YES_OR_NO, "household_members" as const].map((fact) => (
          <label key={fact} className="flex min-h-11 items-center gap-3">
            <input
              type="checkbox"
              className="size-5 accent-forest"
              checked={on.has(fact)}
              onChange={({ target }) => {
                toggle(fact, target.checked);
              }}
            />
            {words.facts[fact]}
          </label>
        ))}
      </fieldset>
      {on.has("household_members") && (
        <div className="flex flex-wrap gap-4">
          <Input
            label={words.atLeast}
            type="number"
            min={0}
            max={50}
            inputMode="numeric"
            value={least}
            onChange={({ target }) => {
              setLeast(target.value);
            }}
          />
          <Input
            label={words.atMost}
            type="number"
            min={0}
            max={50}
            inputMode="numeric"
            value={most}
            onChange={({ target }) => {
              setMost(target.value);
            }}
          />
        </div>
      )}
      <ReasonInput label={words.reason} value={reason} onChange={setReason} />
      {rules.length === 0 && <Notice tone="attention">{words.pickOne}</Notice>}
      <div>
        <Button type="submit" pending={save.isPending} disabled={rules.length === 0}>
          {words.save}
        </Button>
      </div>
    </form>
  );
}

export function Rules({ programme, manages }: { programme: string; manages: boolean }) {
  const words = text.rules;
  const sets = useQuery({
    queryKey: ["rule-sets", programme],
    queryFn: () => api.ruleSets(programme),
  });
  return (
    <Card title={words.title}>
      <Show query={sets}>
        {([current, ...earlier]) =>
          current === undefined ? (
            <p>{words.none}</p>
          ) : (
            <div className="flex flex-col gap-6">
              <div>
                <h3 className="mb-2 font-semibold">{words.current(current.version)}</h3>
                <ul className="list-disc pl-5">
                  {current.rules.map((rule) => (
                    <li key={rule.id}>{ruleText(rule)}</li>
                  ))}
                </ul>
                <Facts
                  rows={[
                    [words.by, <Who key="" id={current.created_by} />],
                    [text.person.reason, current.reason],
                    [text.person.when, day(current.created_at.slice(0, 10))],
                  ]}
                />
              </div>
              {earlier.length > 0 && (
                <details>
                  <summary className="cursor-pointer font-semibold">{words.earlier}</summary>
                  <ol className="mt-2 flex flex-col gap-3">
                    {earlier.map((set) => (
                      <li key={set.version}>
                        <span className="font-semibold">{set.version}</span>:{" "}
                        {set.rules.map(ruleText).join("; ")}
                        <span className="block text-sm text-forest/80">{set.reason}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
              {manages && <Editor key={current.version} current={current} programme={programme} />}
            </div>
          )
        }
      </Show>
    </Card>
  );
}
