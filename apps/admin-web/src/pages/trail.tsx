import { useMutation, useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Input } from "@uplifta/ui";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type Verification } from "../api.ts";
import { shortId } from "../ids.ts";
import { LINK, Notice, Page, Pager, Show, Who, usePages } from "../parts.tsx";
import { count, messageFor, moment, text, words as plain } from "../text.ts";

function Verified({ found }: { found: Verification }) {
  const words = text.trail;
  const { first_break: broken } = found;
  if (broken !== null) {
    return (
      <Notice tone="danger">
        <p className="font-bold">{words.broken(broken.seq)}</p>
        <p>{words.breaks[broken.reason]}</p>
      </Notice>
    );
  }
  return (
    <Notice>
      <p className="font-bold">
        {words.intact(count(Number(found.checked_rows)), found.checked_anchors)}
      </p>
      {found.checked_anchors === 0 && <p>{words.noAnchors}</p>}
    </Notice>
  );
}

function Verify() {
  const words = text.trail;
  // Not a query: it is asked for, and its answer is only true of that moment.
  const verify = useMutation({ mutationFn: api.verifyTrail });
  return (
    <div className="flex flex-col items-start gap-3">
      <Button
        pending={verify.isPending}
        onClick={() => {
          verify.mutate();
        }}
      >
        {verify.isPending ? words.verifying : words.verify}
      </Button>
      {verify.error !== null && <Notice tone="danger">{messageFor(verify.error)}</Notice>}
      {verify.data !== undefined && <Verified found={verify.data} />}
    </div>
  );
}

const search = (names: { record?: string; person?: string }) =>
  `/trace/audit?${new URLSearchParams(names).toString()}`;

function Filter({ record, person }: { record: string; person: string }) {
  const words = text.trail;
  const [, setSearch] = useSearchParams();
  const [wanted, setWanted] = useState({ record, person });
  return (
    <Card>
      <form
        role="search"
        className="grid items-end gap-4 md:grid-cols-[1fr_1fr_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          const given = Object.entries(wanted)
            .map(([name, value]) => [name, value.trim()] as const)
            .filter(([, value]) => value !== "");
          setSearch(Object.fromEntries(given));
        }}
      >
        {(["record", "person"] as const).map((name) => (
          <Input
            key={name}
            label={words[name]}
            value={wanted[name]}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            onChange={({ target }) => {
              setWanted((before) => ({ ...before, [name]: target.value }));
            }}
          />
        ))}
        <div className="flex gap-2">
          <Button type="submit" variant="secondary">
            {words.search}
          </Button>
          {(record !== "" || person !== "") && (
            <Button
              variant="outline"
              onClick={() => {
                setSearch({});
              }}
            >
              {words.clear}
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

function Events({ record, person }: { record: string; person: string }) {
  const words = text.trail;
  const pages = usePages();
  const events = useQuery({
    queryKey: ["trail", record, person, pages.at],
    queryFn: () => api.auditEvents({ target_id: record, actor_id: person }, pages.at),
  });
  return (
    <Show query={events}>
      {({ events: found, next }) => (
        <div className="flex flex-col gap-3">
          <DataTable
            caption={words.table}
            rows={found}
            rowKey={({ seq }) => seq}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              { key: "seq", header: words.row, rowHeader: true, cell: ({ seq }) => seq },
              {
                key: "when",
                header: words.when,
                cell: ({ occurred_at }) => (
                  <span className="whitespace-nowrap">{moment(occurred_at)}</span>
                ),
              },
              {
                key: "who",
                header: words.who,
                cell: ({ actor }) => (
                  <Link to={search({ person: actor.id })} className={LINK}>
                    <Who id={actor.id} />
                  </Link>
                ),
              },
              { key: "did", header: words.did, cell: ({ action }) => plain(action) },
              {
                key: "what",
                header: words.what,
                cell: ({ target }) => (
                  <Link to={search({ record: target.id })} className={LINK} title={target.id}>
                    {plain(target.type)} {target.id.length === 36 ? shortId(target.id) : target.id}
                  </Link>
                ),
              },
              { key: "reason", header: words.reason, cell: ({ reason }) => reason ?? text.none },
              {
                key: "hash",
                header: words.hash,
                cell: ({ hash }) => <span title={hash}>{hash.slice(0, 12)}…</span>,
              },
            ]}
          />
          <Pager pages={pages} next={next} />
        </div>
      )}
    </Show>
  );
}

export function TrailPage() {
  const words = text.trail;
  const [searched] = useSearchParams();
  const record = searched.get("record") ?? "";
  const person = searched.get("person") ?? "";
  const key = `${record} ${person}`;
  return (
    <Page title={words.title} lead={words.lead}>
      <Verify />
      <Filter key={`filter ${key}`} record={record} person={person} />
      <Events key={`events ${key}`} record={record} person={person} />
    </Page>
  );
}
