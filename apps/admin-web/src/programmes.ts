import { useQuery } from "@tanstack/react-query";
import { api } from "./api.ts";

export const useProgrammes = () =>
  useQuery({ queryKey: ["programmes"], queryFn: api.programmes, staleTime: 60_000 });

const NONE: ReadonlyMap<string, string> = new Map();
/** Programmes' names by id. Empty until they are known: pages then show ids. */
export function useProgrammeNames(): ReadonlyMap<string, string> {
  const { data } = useProgrammes();
  return data === undefined
    ? NONE
    : new Map(data.map(({ programme_id, name }) => [programme_id, name]));
}
