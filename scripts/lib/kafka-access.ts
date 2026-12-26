// The table of packages/contracts, service by service, for Terraform's IAM policies.
import { KAFKA_SERVICES, kafkaRightsOf } from "@uplifta/contracts";

export const kafkaAccess = () =>
  Object.fromEntries(
    KAFKA_SERVICES.map((service) => {
      const { writes, reads, groups } = kafkaRightsOf(service);
      return [service, { writes, reads, groups: groups ?? null }];
    }),
  );
