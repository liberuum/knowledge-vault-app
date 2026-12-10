// A stand-in for the reactor's GraphQL API, for the tests of everything that writes through reactor-gql.ts. In a
// module of its own because a test file that imports another test file runs that file's tests a second time.
import { vi } from "vitest";

type Call = { query: string; variables: Record<string, unknown> };
type Op = { index: number; scope: "document" | "global"; error: string | null; action: { id: string; type: string } };
/**
 * A reactor like the installed one. A fresh document already holds CREATE_DOCUMENT and UPGRADE_DOCUMENT in the
 * `document` scope, with their own index sequence. Executed actions land in `global` with theirs. A rejected action is
 * recorded with its error, and the rest of the batch still applies. `operations()` answers every scope unless
 * `filter: { scopes: […] }` narrows it, from `$since` on when given, and at most `paging.limit` items.
 * `history` gives a document that many earlier global operations. `writeAfter` has another writer add a failed
 * operation right after each batch, as the runtime records runs on a workflow. `states` answers `document { state }`.
 */
export function fakeReactor(opts: { rejectType?: string; rejectWith?: string; history?: number; writeAfter?: string; states?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  const ops = new Map<string, Op[]>();
  let n = 0;
  const opsOf = (id: string): Op[] => {
    let list = ops.get(id);
    if (!list) {
      list = Array.from({ length: opts.history ?? 0 }, (_, i): Op => ({ index: i, scope: "global", error: null, action: { id: `earlier-${i}`, type: "SET_WORKFLOW_NAME" } }));
      ops.set(id, list);
    }
    return list;
  };
  const globalCount = (id: string) => opsOf(id).filter((o) => o.scope === "global").length;
  const reply = (data: unknown) => ({ ok: true, json: async () => ({ data }) });
  const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Call;
    calls.push(body);
    const q = body.query;
    const ns = /(Connection|Workflow)\s*\{/.exec(q)?.[1];
    if (q.includes("createDocument") && ns) {
      const id = `doc${++n}`;
      ops.set(id, [
        { index: 0, scope: "document", error: null, action: { id: `create-${id}`, type: "CREATE_DOCUMENT" } },
        { index: 1, scope: "document", error: null, action: { id: `upgrade-${id}`, type: "UPGRADE_DOCUMENT" } },
      ]);
      return reply({ [ns]: { createDocument: { id } } });
    }
    if (q.includes("execute(")) {
      const id = body.variables.id as string;
      const list = opsOf(id);
      for (const a of body.variables.a as Array<{ id: string; type: string }>) list.push({ index: globalCount(id), scope: "global", error: a.type === opts.rejectType ? (opts.rejectWith ?? "rejected") : null, action: { id: a.id, type: a.type } });
      if (opts.writeAfter) list.push({ index: globalCount(id), scope: "global", error: "another writer's failure", action: { id: `other-${list.length}`, type: opts.writeAfter } });
      return reply({ execute: { id } });
    }
    if (q.includes("revisionsList")) {
      const id = body.variables.id as string;
      return reply({ document: { document: { revisionsList: [{ scope: "document", revision: opsOf(id).filter((o) => o.scope === "document").length }, { scope: "global", revision: globalCount(id) }] } } });
    }
    if (q.includes("operations(")) {
      const id = body.variables.id as string;
      const scoped = /scopes:\s*\[\s*"global"\s*\]/.test(q) ? opsOf(id).filter((o) => o.scope === "global") : opsOf(id);
      const since = typeof body.variables.since === "number" ? body.variables.since : 0;
      const limit = Number(/limit:\s*(\d+)/.exec(q)?.[1] ?? Infinity);
      const items = [...scoped].filter((o) => o.index >= since).sort((a, b) => a.index - b.index).slice(0, limit).map(({ index, error, action }) => ({ index, error, action }));
      return reply({ document: { document: { operations: { items, hasNextPage: false, cursor: null } } } });
    }
    if (q.includes("document { state }")) return reply({ document: { document: { state: { global: opts.states?.[body.variables.id as string] ?? {} } } } });
    if (q.includes("deleteDocument")) return reply({ deleteDocument: true });
    throw new Error(`unexpected query: ${q}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, ops };
}
