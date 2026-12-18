// Fetches an officer's assignments from the gateway.
import type { Country } from "./checks.ts";
import type { Assignments } from "./records.ts";
import type { SignedIn } from "./sign-in.ts";

export async function downloadAssignments(officer: SignedIn): Promise<Assignments> {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(`/api${path}`, {
      headers: { authorization: `Bearer ${officer.token}` },
    });
    if (!response.ok) throw new Error(`the gateway answered ${String(response.status)}`);
    return (await response.json()) as T;
  };
  const { programmes } = await get<{
    programmes: { programme_id: string; name: string; country: Country }[];
  }>("/programmes");
  return {
    officerId: officer.id,
    downloadedAt: new Date().toISOString(),
    programmes: await Promise.all(
      programmes.map(async ({ programme_id: id, name, country }) => {
        const { areas } = await get<{ areas: { area_id: string; name: string }[] }>(
          `/programmes/${encodeURIComponent(id)}/areas`,
        );
        return { id, name, country, areas: areas.map((a) => ({ id: a.area_id, name: a.name })) };
      }),
    ),
  };
}
