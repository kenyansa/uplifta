// Money properties get 10x fast-check's default number of cases.
import fc from "fast-check";

fc.configureGlobal({ numRuns: 1000 });
