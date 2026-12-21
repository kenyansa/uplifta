// Target areas drawn from their H3 cells, with no map beneath: nothing is
// fetched from anywhere to draw them (D35). A basemap is a decision of its own.
import { cellToBoundary } from "h3-js";
import type { Area } from "./api.ts";
import { text } from "./text.ts";

const WIDTH = 640;
/** Brand fills, told apart by the legend's names as well, never by colour alone (§11.2). */
const FILLS = ["fill-sage", "fill-lime", "fill-amber", "fill-forest"];

/** Longitude scaled by the cosine of the middle latitude, so that cells keep their shape. */
function project(areas: readonly Area[]) {
  const rings = areas.map((area) => area.cells.map((cell) => cellToBoundary(cell)));
  const points = rings.flat(2);
  const lats = points.map(([lat]) => lat);
  const lngs = points.map(([, lng]) => lng);
  const [south, north] = [Math.min(...lats), Math.max(...lats)];
  const [west, east] = [Math.min(...lngs), Math.max(...lngs)];
  const squeeze = Math.cos((((south + north) / 2) * Math.PI) / 180);
  const wide = Math.max((east - west) * squeeze, 1e-9);
  const scale = WIDTH / wide;
  const height = Math.max((north - south) * scale, 1);
  const toPoint = ([lat, lng]: number[]) =>
    `${(((lng ?? 0) - west) * squeeze * scale).toFixed(1)},${((north - (lat ?? 0)) * scale).toFixed(1)}`;
  return {
    height,
    polygons: rings.map((cells) => cells.map((ring) => ring.map(toPoint).join(" "))),
  };
}

export function AreaMap({ areas }: { areas: readonly Area[] }) {
  const words = text.areas;
  const drawn = areas.filter(({ cells }) => cells.length > 0);
  if (drawn.length === 0) return <p>{words.none}</p>;
  const { height, polygons } = project(drawn);
  const pad = 12;
  return (
    <figure className="flex flex-col gap-3">
      <svg
        role="img"
        aria-label={words.map(drawn.map(({ name }) => name).join(", "))}
        viewBox={`${String(-pad)} ${String(-pad)} ${String(WIDTH + 2 * pad)} ${(height + 2 * pad).toFixed(1)}`}
        className="h-auto max-h-96 w-full rounded-xl bg-ivory"
      >
        {drawn.map((area, n) => (
          <g
            key={area.area_id}
            className={`${FILLS[n % FILLS.length] ?? "fill-sage"} stroke-forest`}
          >
            <title>{area.name}</title>
            {(polygons[n] ?? []).map((points, cell) => (
              <polygon
                key={area.cells[cell]}
                points={points}
                strokeWidth={0.75}
                fillOpacity={0.7}
              />
            ))}
          </g>
        ))}
      </svg>
      <figcaption>
        <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          {drawn.map((area, n) => (
            <li key={area.area_id} className="flex items-center gap-2">
              <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
                <rect
                  width={12}
                  height={12}
                  rx={2}
                  className={`${FILLS[n % FILLS.length] ?? "fill-sage"} stroke-forest`}
                />
              </svg>
              <span className="font-semibold">{area.name}</span>
              <span className="text-forest/80">{words.cells(area.cells.length)}</span>
            </li>
          ))}
        </ul>
      </figcaption>
    </figure>
  );
}
