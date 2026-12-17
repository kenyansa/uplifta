import { useQuery } from "@tanstack/react-query";
import { Button, Card, Select } from "@uplifta/ui";
import { useNavigate, useSearchParams } from "react-router";
import { useAction } from "../action.ts";
import { api } from "../api.ts";
import { hasRole } from "../modules.ts";
import { Amount, Facts, Notice, Page, Show } from "../parts.tsx";
import { useProgrammes } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { count, day, text } from "../text.ts";

function Preview({ cycle }: { cycle: string }) {
  const words = text.newBatch;
  const navigate = useNavigate();
  const found = useQuery({ queryKey: ["cycle", cycle], queryFn: () => api.cycle(cycle) });
  const create = useAction(
    (input: { cycle: string }, key) => api.createBatch(input.cycle, key),
    ({ batch_id }) => void navigate(`/pay/batches/${batch_id}`),
  );
  return (
    <Show query={found}>
      {({ payees, amount, total, pay_on }) => (
        <Card title={words.preview}>
          <Facts
            rows={[
              [words.people, count(payees)],
              [words.each, <Amount key="" value={amount} />],
              [words.total, <Amount key="" value={total} />],
              [text.batch.planned, day(pay_on)],
            ]}
          />
          <div className="mt-4">
            {payees === 0 ? (
              <Notice tone="attention">{words.nobody}</Notice>
            ) : (
              <Button
                pending={create.isPending}
                onClick={() => {
                  create.run({ cycle });
                }}
              >
                {words.button}
              </Button>
            )}
          </div>
        </Card>
      )}
    </Show>
  );
}

function CycleSelect(props: {
  programme: string;
  value: string;
  onChange: (cycle: string) => void;
}) {
  const { programme, value, onChange } = props;
  const words = text.newBatch;
  const cycles = useQuery({
    queryKey: ["cycles", programme],
    queryFn: () => api.cycles(programme),
  });
  return (
    <Show query={cycles}>
      {(found) =>
        found.length === 0 ? (
          <Notice>{words.noCycles}</Notice>
        ) : (
          <Select
            label={words.cycle}
            value={value}
            onChange={({ target }) => {
              onChange(target.value);
            }}
          >
            <option value="">{words.choose}</option>
            {found.map(({ cycle_id, name, pay_on }) => (
              <option key={cycle_id} value={cycle_id}>
                {name} ({day(pay_on)})
              </option>
            ))}
          </Select>
        )
      }
    </Show>
  );
}

export function NewBatchPage() {
  const words = text.newBatch;
  const { staff } = useSession();
  const programmes = useProgrammes();
  const [search, setSearch] = useSearchParams();
  const programme = search.get("programme") ?? "";
  const cycle = search.get("cycle") ?? "";
  if (!hasRole(staff, ["finance_maker"])) {
    return <Page title={text.notYours.title} lead={text.notYours.body} />;
  }
  return (
    <Page title={words.title} lead={words.lead}>
      <div className="flex max-w-xl flex-col gap-5">
        <Show query={programmes}>
          {(found) => (
            <Select
              label={words.programme}
              value={programme}
              onChange={({ target }) => {
                setSearch(target.value === "" ? {} : { programme: target.value }, {
                  replace: true,
                });
              }}
            >
              <option value="">{words.choose}</option>
              {found
                .filter(({ ready }) => ready)
                .map(({ programme_id, name }) => (
                  <option key={programme_id} value={programme_id}>
                    {name}
                  </option>
                ))}
            </Select>
          )}
        </Show>
        {programme !== "" && (
          <CycleSelect
            programme={programme}
            value={cycle}
            onChange={(chosen) => {
              setSearch(
                { programme, ...(chosen === "" ? {} : { cycle: chosen }) },
                { replace: true },
              );
            }}
          />
        )}
        {cycle !== "" && <Preview key={cycle} cycle={cycle} />}
      </div>
    </Page>
  );
}
