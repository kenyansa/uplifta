import {
  Button,
  Card,
  DataTable,
  EmptyState,
  Input,
  Select,
  StatusBadge,
  useToast,
} from "@uplifta/ui";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAction } from "../action.ts";
import { api, type Country, type Programme } from "../api.ts";
import { hasRole } from "../modules.ts";
import { LINK, Page, Show } from "../parts.tsx";
import { useProgrammes } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, text } from "../text.ts";

const TEMPLATES = ["standard", "emergency"] as const;

/** A programme starts from a template: its rules, how many are called back (§2 Programmes). */
function NewProgramme() {
  const words = text.newProgramme;
  const toast = useToast();
  const navigate = useNavigate();
  const { staff } = useSession();
  const countries = staff.countries.filter((c): c is Country => c in COUNTRY_NAMES);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [country, setCountry] = useState<Country>(countries[0] ?? "KE");
  const [template, setTemplate] = useState<Programme["template"]>("standard");
  const create = useAction(
    (input: { name: string; country: Country; template: Programme["template"] }, key) =>
      api.createProgramme(input, key),
    (made) => {
      toast({ tone: "success", title: words.created });
      void navigate(`/programmes/${made.programme_id}`);
    },
  );
  if (!open) {
    return (
      <Button
        variant="outline"
        onClick={() => {
          setOpen(true);
        }}
      >
        {words.open}
      </Button>
    );
  }
  return (
    <Card title={words.title}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.run({ name: name.trim(), country, template });
        }}
      >
        <Input
          label={words.name}
          value={name}
          required
          minLength={3}
          maxLength={100}
          onChange={({ target }) => {
            setName(target.value);
          }}
        />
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
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 font-semibold">{words.template}</legend>
          {TEMPLATES.map((known) => (
            <label key={known} className="flex min-h-11 items-center gap-3">
              <input
                type="radio"
                name="template"
                className="size-5 accent-forest"
                checked={template === known}
                onChange={() => {
                  setTemplate(known);
                }}
              />
              {text.rules.templates[known]}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap gap-3">
          <Button type="submit" pending={create.isPending}>
            {words.create}
          </Button>
          <Button
            variant="outline"
            disabled={create.isPending}
            onClick={() => {
              setOpen(false);
            }}
          >
            {text.back}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function ProgrammesPage() {
  const words = text.programmes;
  const programmes = useProgrammes();
  const { staff } = useSession();
  return (
    <Page title={words.title} lead={words.lead}>
      {hasRole(staff, ["programme_manager"]) && <NewProgramme />}
      <Show query={programmes}>
        {(found) => (
          <DataTable
            caption={words.table}
            rows={found}
            rowKey={({ programme_id }) => programme_id}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              {
                key: "name",
                header: words.name,
                rowHeader: true,
                cell: ({ programme_id, name }) => (
                  <Link to={`/programmes/${programme_id}`} className={LINK}>
                    {name}
                  </Link>
                ),
              },
              {
                key: "country",
                header: words.country,
                cell: ({ country }) => COUNTRY_NAMES[country],
              },
              { key: "currency", header: words.currency, cell: ({ currency }) => currency },
              {
                key: "state",
                header: words.state,
                cell: ({ ready }) => (
                  <StatusBadge tone={ready ? "success" : "progress"}>
                    {ready ? words.ready : words.notReady}
                  </StatusBadge>
                ),
              },
            ]}
          />
        )}
      </Show>
    </Page>
  );
}
