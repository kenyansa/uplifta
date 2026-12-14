// Settings every workspace's vitest.config.ts spreads in.
//
// Workspace packages export a "@uplifta/source" condition pointing at their
// TypeScript source. Tests must resolve sibling packages through it, or they
// silently run against a stale dist/. Vitest runs tests in its SSR
// environment, so the condition is needed there too, not only in `resolve`.
const conditions = ["@uplifta/source"];

export const workspaceTestDefaults = {
  resolve: { conditions },
  ssr: { resolve: { conditions } },
};
