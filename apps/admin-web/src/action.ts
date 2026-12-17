import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@uplifta/ui";
import { useState } from "react";
import { isUnclear } from "./errors.ts";
import { newId } from "./ids.ts";
import { messageFor } from "./text.ts";

/**
 * Keeps the key of a request whose outcome nobody knows, so that trying again
 * is the same request and not a second one (§5.2).
 */
class Keeper {
  #open: { input: string; key: string } | undefined;
  /** Set at once, unlike the button's state: a double click is faster than that. */
  busy = false;

  async run<I, O>(input: I, send: (input: I, key: string) => Promise<O>): Promise<O> {
    const text = JSON.stringify(input);
    const open = this.#open?.input === text ? this.#open : { input: text, key: newId() };
    this.#open = open;
    this.busy = true;
    try {
      const answer = await send(input, open.key);
      this.#open = undefined;
      return answer;
    } catch (error) {
      if (!isUnclear(error)) this.#open = undefined;
      throw error;
    } finally {
      this.busy = false;
    }
  }
}

/** Something a person does that changes something. Says so if it fails, and looks at everything anew. */
export function useAction<I, O>(
  send: (input: I, key: string) => Promise<O>,
  onDone?: (answer: O) => void,
) {
  const queries = useQueryClient();
  const toast = useToast();
  const [keeper] = useState(() => new Keeper());
  const mutation = useMutation({
    mutationFn: (input: I) => keeper.run(input, send),
    onSuccess: async (answer) => {
      onDone?.(answer);
      await queries.invalidateQueries();
    },
    onError: async (error) => {
      toast({ tone: "danger", title: messageFor(error) });
      // What they were looking at may be why it was refused.
      await queries.invalidateQueries();
    },
  });
  return {
    isPending: mutation.isPending,
    /** What is being sent, or was sent last. */
    input: mutation.variables,
    run: (input: I) => {
      if (!keeper.busy) mutation.mutate(input);
    },
  };
}
