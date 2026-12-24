// Watches the demo's instance (keeper.tf). It stops it once it has run for
// MAX_HOURS, and shows the "asleep" page whenever it stops.
import { DescribeInstancesCommand, EC2Client, StopInstancesCommand } from "@aws-sdk/client-ec2";
import { CopyObjectCommand, S3Client } from "@aws-sdk/client-s3";

const HOUR = 3_600_000;

/** @param {string} name */
function setting(name) {
  const value = process.env[name] ?? "";
  if (value === "") throw new Error(`Missing environment for the keeper: ${name}`);
  return value;
}

/** @param {string} bucket */
const showAsleep = (bucket) =>
  new CopyObjectCommand({
    Bucket: bucket,
    Key: "index.html",
    CopySource: `${bucket}/asleep.html`,
  });

/**
 * @param {{
 *   ec2: Pick<EC2Client, "send">,
 *   s3: Pick<S3Client, "send">,
 *   now?: () => number,
 * }} clients
 */
export function createKeeper({ ec2, s3, now = Date.now }) {
  /** @param {{ "detail-type"?: string }} event */
  return async (event) => {
    if (event["detail-type"] === "EC2 Instance State-change Notification") {
      const sites = setting("SITES").split(",");
      await Promise.all(sites.map((bucket) => s3.send(showAsleep(bucket))));
      return "asleep";
    }

    const id = setting("INSTANCE_ID");
    const maxHours = Number(setting("MAX_HOURS"));
    if (!(maxHours > 0)) throw new Error("MAX_HOURS must be a number above 0");
    const { Reservations } = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
    const instance = Reservations?.[0]?.Instances?.[0];
    if (instance?.State?.Name !== "running") return "not running";
    // Set anew each time a stopped instance starts. Unknown counts as too long.
    const started = instance.LaunchTime?.getTime() ?? 0;
    if (now() - started < maxHours * HOUR) return "running";
    await ec2.send(new StopInstancesCommand({ InstanceIds: [id] }));
    return "stopped";
  };
}

export const handler = createKeeper({ ec2: new EC2Client(), s3: new S3Client() });
