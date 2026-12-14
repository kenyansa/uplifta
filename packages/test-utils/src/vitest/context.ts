// What the global setups provide to tests: `inject("pgUrl")`, `inject("kafkaBrokers")`.
declare module "vitest" {
  export interface ProvidedContext {
    pgUrl: string;
    kafkaBrokers: string[];
  }
}
export {};
