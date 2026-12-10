import { randomUUID } from "node:crypto";

/** The reactor's `ActionInput` (spec §4.5: template replay goes through `execute`). */
export type ActionInput = { id: string; type: string; timestampUtcMs: string; input: unknown; scope: "global" };

/**
 * The vault's graph subgraph. Its route is `/graphql/knowledge-graph` from knowledge-note 1.0.54-dev.65 on (the
 * subgraph became a `Subgraph` class, whose name is its route and must be kebab-case) and was
 * `/graphql/knowledgeGraph` before.
 */
export const GRAPH_PATH = "/graphql/knowledge-graph";
const LEGACY_GRAPH_PATH = "/graphql/knowledgeGraph";
/** Engine origins that answered 404 on the current graph route and serve the legacy one. */
const legacyGraphOrigins = new Set<string>();

/**
 * POSTs to `path`. For the graph subgraph, a 404 on one route is retried on the other and the route that answered is
 * remembered per origin, in both directions, so an engine on either side of the rename is served. When neither route
 * exists, the first answer is returned.
 */
async function post(origin: string, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  if (path !== GRAPH_PATH) return fetchImpl(`${origin}${path}`, init);
  const legacyFirst = legacyGraphOrigins.has(origin);
  const first = legacyFirst ? LEGACY_GRAPH_PATH : GRAPH_PATH;
  const second = legacyFirst ? GRAPH_PATH : LEGACY_GRAPH_PATH;
  const response = await fetchImpl(`${origin}${first}`, init);
  if (response.status !== 404) return response;
  const retry = await fetchImpl(`${origin}${second}`, init);
  if (retry.status === 404) return response;
  if (second === LEGACY_GRAPH_PATH) legacyGraphOrigins.add(origin);
  else legacyGraphOrigins.delete(origin);
  return retry;
}

/** One GraphQL request; `path` selects the endpoint (the reactor at `/graphql`, the vault's graph subgraph at `GRAPH_PATH`). */
export async function gql<T>(origin: string, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch, path = "/graphql"): Promise<T> {
  const res = await post(origin, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) }, fetchImpl);
  if (!res.ok) {
    // A query the engine cannot run (a field it lacks: `workflowRuntime` while another holder's lease
    // runs out) comes back as HTTP 400 with the reason in the body. Keep the reason.
    const reason = await res
      .json()
      .then((b) => (b as { errors?: Array<{ message?: string }> }).errors?.map((e) => e.message).filter(Boolean).join("; "))
      .catch(() => undefined);
    throw new Error(`The engine answered HTTP ${res.status}${reason ? `: ${reason}` : ""}`);
  }
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  if (!json.data) throw new Error("The engine answered without data");
  return json.data;
}

/** Each document model has its own GraphQL namespace; a fresh document is created there. */
const NAMESPACES: Record<string, string> = { "powerhouse/workflow": "Workflow", "powerhouse/connection": "Connection" };

export async function createDocument(origin: string, documentType: string, name: string, parentId: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const ns = NAMESPACES[documentType];
  if (!ns) throw new Error(`No GraphQL namespace known for ${documentType}`);
  const data = await gql<Record<string, { createDocument: { id: string } }>>(
    origin,
    `mutation($name: String!, $parent: String) { ${ns} { createDocument(name: $name, parentIdOrSlug: $parent) { id } } }`,
    { name, parent: parentId },
    fetchImpl,
  );
  const id = data[ns]?.createDocument?.id;
  if (!id) throw new Error(`${ns}.createDocument answered without an id`);
  return id;
}

/** The last timestamp given to an action, so no two actions this process sends share one. */
let lastStamp = 0;

/**
 * Actions for one write, each stamped at least a millisecond after the one before. The reactor applies a batch in
 * timestamp order (6.3.0-dev.1), and actions sharing a timestamp ran in an arbitrary order: a template's ADD_EDGE
 * before the ADD_STEP it points at ("Edge target step not found").
 */
export function toActions(ops: ReadonlyArray<{ type: string; input: unknown }>, now: () => string = () => new Date().toISOString()): ActionInput[] {
  return ops.map((o) => {
    const asked = Date.parse(now());
    lastStamp = Math.max(Number.isNaN(asked) ? Date.now() : asked, lastStamp + 1);
    return { id: randomUUID(), type: o.type, timestampUtcMs: new Date(lastStamp).toISOString(), input: o.input, scope: "global" };
  });
}

type OperationItem = { index: number; error: string | null; action: { id: string; type: string } };

/**
 * Replay a batch. `execute` answers with the document, not with per-operation results. A reducer that rejects an
 * action still records the operation, with its `error`, and the rest of the batch still applies. So the document's
 * global revision is read first; only the operations written from it on are read back, and each is matched to the
 * batch by action id. Two things can then never hide a rejection: a long history (a workflow updated in place many
 * times) pushing the batch past the page, and an operation another writer adds meanwhile (the runtime records each
 * run on its workflow) being taken for one of ours.
 */
export async function execute(origin: string, documentId: string, actions: ActionInput[], fetchImpl: typeof fetch = fetch): Promise<void> {
  if (actions.length === 0) return;
  const head = await gql<{ document: { document: { revisionsList?: Array<{ scope: string; revision: number }> } | null } | null }>(
    origin,
    `query($id: String!) { document(idOrSlug: $id) { document { revisionsList { scope revision } } } }`,
    { id: documentId },
    fetchImpl,
  );
  const since = head.document?.document?.revisionsList?.find((r) => r.scope === "global")?.revision ?? 0;
  await gql(origin, `mutation($id: String!, $a: [ActionInput!]!) { execute(documentIdOrSlug: $id, actions: $a) { id } }`, { id: documentId, a: actions }, fetchImpl);
  const data = await gql<{ document: { document: { operations: { items: OperationItem[] } } } }>(
    origin,
    // The global scope only: a fresh document also holds CREATE_DOCUMENT / UPGRADE_DOCUMENT in the `document` scope,
    // with their own indexes.
    `query($id: String!, $since: Int!) { document(idOrSlug: $id) { document { operations(filter: { scopes: ["global"], sinceRevision: $since }, paging: { limit: 500 }) { items { index error action { id type } } } } } }`,
    { id: documentId, since },
    fetchImpl,
  );
  const byId = new Map(data.document.document.operations.items.map((op) => [op.action.id, op]));
  const found = actions.filter((a) => byId.has(a.id)).length;
  if (found !== actions.length) throw new Error(`Expected ${actions.length} new operations on ${documentId}, found ${found}`);
  const rejected = actions.map((action) => ({ action, op: byId.get(action.id)! })).find(({ op }) => op.error);
  if (rejected) throw new Error(`Operation ${rejected.action.type} was rejected: ${rejected.op.error}`);
}

export async function deleteDocument(origin: string, id: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await gql(origin, `mutation($id: String!) { deleteDocument(idOrSlug: $id) }`, { id }, fetchImpl);
}
