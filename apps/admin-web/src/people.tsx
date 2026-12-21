// Pieces the Registry and Verify pages share.
import { Select, StatusBadge } from "@uplifta/ui";
import { Link } from "react-router";
import type { Person, PersonStatus, Programme } from "./api.ts";
import { shortId } from "./ids.ts";
import { LINK } from "./parts.tsx";
import { useProgrammes } from "./programmes.ts";
import { PERSON_STATUS, text } from "./text.ts";

/** What staff call somebody: their registration code, never their name. */
export const personName = (person: Pick<Person, "registration_code" | "beneficiary_id">) =>
  person.registration_code ?? shortId(person.beneficiary_id);

export const PersonBadge = ({ status }: { status: PersonStatus }) => (
  <StatusBadge tone={PERSON_STATUS[status].tone}>{PERSON_STATUS[status].label}</StatusBadge>
);

export const PersonLink = ({
  person,
}: {
  person: Pick<Person, "registration_code" | "beneficiary_id">;
}) => (
  <Link to={`/registry/people/${person.beneficiary_id}`} className={`${LINK} font-mono`}>
    {personName(person)}
  </Link>
);

/** The programme a page is about, from the address; the first one until somebody picks. */
export function useChosenProgramme(chosen: string | null): {
  programmes: Programme[] | undefined;
  programme: Programme | undefined;
} {
  const { data } = useProgrammes();
  return {
    programmes: data,
    programme: data?.find(({ programme_id }) => programme_id === chosen) ?? data?.[0],
  };
}

export function ProgrammeSelect(props: {
  programmes: Programme[];
  value: string | undefined;
  onChange: (id: string) => void;
}) {
  return (
    <Select
      label={text.registry.programme}
      value={props.value ?? ""}
      onChange={({ target }) => {
        props.onChange(target.value);
      }}
    >
      {props.programmes.map(({ programme_id, name }) => (
        <option key={programme_id} value={programme_id}>
          {name}
        </option>
      ))}
    </Select>
  );
}
