import { useMutation, useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Input, Select, useToast } from "@uplifta/ui";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { api, type Country, type Person, type PersonStatus } from "../api.ts";
import { hasRole } from "../modules.ts";
import { Page, Pager, Show, Who, usePages } from "../parts.tsx";
import { PersonBadge, PersonLink, ProgrammeSelect, useChosenProgramme } from "../people.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, PERSON_STATUS, messageFor, moment, text } from "../text.ts";

const STATUSES = Object.keys(PERSON_STATUS) as PersonStatus[];
export const SEARCHERS = ["verifier", "risk_analyst"];

/**
 * By a whole ID or mobile number, matched by the vault's blind index (D34).
 * The number is in this form only, and is cleared once it has been asked.
 */
function Search() {
  const words = text.registry;
  const toast = useToast();
  const names = useProgrammeNames();
  const { staff } = useSession();
  const countries = staff.countries.filter((c): c is Country => c in COUNTRY_NAMES);
  const [country, setCountry] = useState<Country>(countries[0] ?? "KE");
  const [kind, setKind] = useState<"national_id" | "phone">("national_id");
  const [value, setValue] = useState("");
  const search = useMutation({
    mutationFn: () => api.search(country, kind, value.trim()),
    onSuccess: () => {
      setValue("");
    },
    onError: (error) => {
      toast({ tone: "danger", title: messageFor(error) });
    },
  });
  return (
    <Card title={words.search}>
      <p className="mb-4 max-w-prose text-forest/80">{words.searchLead}</p>
      <form
        className="flex flex-wrap items-end gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          search.mutate();
        }}
      >
        <Select
          label={words.country}
          value={country}
          onChange={({ target }) => {
            setCountry(target.value as Country);
          }}
        >
          {countries.map((known) => (
            <option key={known} value={known}>
              {COUNTRY_NAMES[known]}
            </option>
          ))}
        </Select>
        <Select
          label={words.kind}
          value={kind}
          onChange={({ target }) => {
            setKind(target.value as typeof kind);
          }}
        >
          <option value="national_id">{words.kinds.national_id}</option>
          <option value="phone">{words.kinds.phone}</option>
        </Select>
        <Input
          label={words.value}
          value={value}
          required
          minLength={5}
          maxLength={40}
          autoComplete="off"
          spellCheck={false}
          inputMode={kind === "phone" ? "tel" : "text"}
          onChange={({ target }) => {
            setValue(target.value);
          }}
        />
        <Button type="submit" pending={search.isPending}>
          {words.find}
        </Button>
      </form>
      {search.data !== undefined && (
        <div className="mt-4">
          <DataTable
            caption={words.found}
            rows={search.data}
            rowKey={({ beneficiary_id }) => beneficiary_id}
            empty={<EmptyState title={words.foundNone} />}
            columns={[
              {
                key: "person",
                header: words.person,
                rowHeader: true,
                cell: (person) => <PersonLink person={person} />,
              },
              {
                key: "programme",
                header: words.programme,
                cell: ({ programme_id }) => names.get(programme_id) ?? programme_id,
              },
              {
                key: "status",
                header: words.status,
                cell: ({ status }) => <PersonBadge status={status} />,
              },
            ]}
          />
        </div>
      )}
    </Card>
  );
}

export function PeopleTable(props: {
  caption: string;
  rows: Person[];
  empty: { title: string; description?: string };
}) {
  const words = text.registry;
  return (
    <DataTable
      caption={props.caption}
      rows={props.rows}
      rowKey={({ beneficiary_id }) => beneficiary_id}
      empty={<EmptyState {...props.empty} />}
      columns={[
        {
          key: "person",
          header: words.person,
          rowHeader: true,
          cell: (person) => <PersonLink person={person} />,
        },
        {
          key: "status",
          header: words.status,
          cell: ({ status }) => <PersonBadge status={status} />,
        },
        {
          key: "enrolled",
          header: words.enrolledAt,
          cell: ({ enrolled_at, enrolled_by }) =>
            enrolled_at === null ? (
              text.none
            ) : (
              <span>
                {moment(enrolled_at)}, <Who id={enrolled_by} />
              </span>
            ),
        },
      ]}
    />
  );
}

/** Starts from the first page whenever what it lists changes: it is keyed by both. */
function PeopleList({ programme, status }: { programme: string; status: PersonStatus | null }) {
  const words = text.registry;
  const pages = usePages();
  const people = useQuery({
    queryKey: ["people", programme, status, pages.at],
    queryFn: () => api.people(programme, status, pages.at),
  });
  return (
    <Show query={people}>
      {(found) => (
        <>
          <PeopleTable
            caption={words.table}
            rows={found.beneficiaries}
            empty={{ title: words.empty, description: words.emptyHint }}
          />
          <Pager pages={pages} next={found.next} />
        </>
      )}
    </Show>
  );
}

export function RegistryPage() {
  const words = text.registry;
  const { staff } = useSession();
  const [search, setSearch] = useSearchParams();
  const status = (search.get("status") as PersonStatus | null) ?? null;
  const { programmes, programme } = useChosenProgramme(search.get("programme"));
  const id = programme?.programme_id ?? "";
  const choose = (next: { programme?: string; status?: string }) => {
    const merged = { programme: id, status: status ?? "", ...next };
    setSearch(Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== "")), {
      replace: true,
    });
  };
  return (
    <Page title={words.title} lead={words.lead}>
      {hasRole(staff, SEARCHERS) && <Search />}
      {programmes !== undefined && programmes.length > 0 && (
        <div className="flex flex-wrap gap-4">
          <ProgrammeSelect
            programmes={programmes}
            value={id}
            onChange={(next) => {
              choose({ programme: next });
            }}
          />
          <Select
            label={words.status}
            value={status ?? ""}
            onChange={({ target }) => {
              choose({ status: target.value });
            }}
          >
            <option value="">{words.all}</option>
            {STATUSES.map((known) => (
              <option key={known} value={known}>
                {PERSON_STATUS[known].label}
              </option>
            ))}
          </Select>
        </div>
      )}
      {programme === undefined ? (
        programmes !== undefined && <p>{words.pick}</p>
      ) : (
        <PeopleList key={`${id}:${status ?? ""}`} programme={id} status={status} />
      )}
    </Page>
  );
}
