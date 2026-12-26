// Our image of all services (infra/aws/demo/stack/Dockerfile): built, then
// looked through for known holes before it goes anywhere (threat model S10).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
/** By digest: a tag can be moved to other code, and has been, for scanners. */
const GRYPE =
  "ghcr.io/anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77";

function docker(...args: string[]): void {
  const { status } = spawnSync("docker", args, {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (status !== 0) throw new Error(`docker ${args.slice(0, 2).join(" ")} failed`);
}

export function buildImage(tag: string): void {
  docker(
    ...["buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--load"],
    ...["--tag", tag, "--file", "infra/aws/demo/stack/Dockerfile", "."],
  );
}

/**
 * Fails on a high or critical hole that a newer version closes. The scanner
 * gets the image as a file: not Docker's socket, and none of our credentials.
 */
export function scanImage(tag: string): void {
  const dir = mkdtempSync(join(tmpdir(), "uplifta-image-"));
  try {
    mkdirSync(join(dir, "work"));
    docker("save", tag, "--output", join(dir, "image.tar"));
    docker(
      ...["run", "--rm", "--user", String(process.getuid?.() ?? 0), "--cap-drop", "ALL"],
      ...["--env", "HOME=/tmp"],
      ...["--volume", `${dir}:/scan:ro`, "--volume", `${join(dir, "work")}:/tmp`],
      ...["--volume", `${join(root, ".grype.yaml")}:/grype.yaml:ro`],
      ...[GRYPE, "docker-archive:/scan/image.tar", "--config", "/grype.yaml", "--quiet"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
