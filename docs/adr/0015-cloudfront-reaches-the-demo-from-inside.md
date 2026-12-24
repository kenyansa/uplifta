# ADR-0015: On AWS, CloudFront reaches the demo from inside its network

- **Status:** Proposed
- **Date:** 2026-12-25
- **Spec:** CLAUDE.md §14.2, D12

## Context

§14.2 puts the backend on one EC2 instance "in a public subnet, with a locked-down security group and Caddy for HTTPS", started for a demo and stopped after. Three facts make that hard to do as written:

- We have no domain. Caddy can only get a certificate for a name, and no public authority gives one for the names AWS gives its instances.
- The instance's public address changes every time it starts. A fixed one is billed while the instance is stopped, which §14.2 rules out.
- The apps expect the API on their own origin, so CloudFront has to pass `/api` on in any case.

## Decision

- **CloudFront is the only way in, through a VPC origin.** It reaches the instance at its private address, which stays the same. The security group admits CloudFront's own group on port 80, and nothing else: no SSH, no public port.
- **HTTPS ends at CloudFront**, on the domains it gives for free. From there to Caddy the traffic is plain HTTP inside AWS's network. Caddy stays, to pass requests to the gateway or to Keycloak.
- **Four distributions:** one per app, and one for staff sign-in, which lets through only Uplifta's realm. Keycloak does not share an origin with Admin, which holds staff's tokens.
- **A shell is had through Session Manager.**

## Consequences

- Nothing has to be bought, no address is updated when the demo starts, and nobody can go around CloudFront.
- The addresses are ugly (`d1234.cloudfront.net`). A domain can be added later without changing the rest.
- Traffic between CloudFront and the instance is not encrypted by us. That is acceptable for sandbox data and would not be for real beneficiaries: the `production-shape` profile needs HTTPS there too.
- AWS documents VPC origins for private subnets. Ours is in a public one, because a private one needs a NAT gateway to reach the sandboxes, and that bills by the hour. The instance can still be reached only by CloudFront, but **whether AWS accepts this is proven only by the first `terraform apply`**.
- CloudFront makes the security group we refer to, so the first apply has to make the VPC origin before the rule.

## Alternatives considered

- **Buy a domain, and let Caddy get a certificate.** Works, and costs about $10 a year. It needs an open port 443 and a DNS record updated on every start. The best choice if the VPC origin turns out not to work.
- **A free name such as `sslip.io`.** It shares its certificate limits with everybody else who uses it, so a demo could fail on the day.
- **CloudFront to the instance's public address over HTTP.** Personal data would cross the internet in the clear, and the origin would change with every start.
- **A load balancer.** Billed by the hour, which §14.2 rules out.
