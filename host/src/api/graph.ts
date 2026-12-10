/**
 * A vault's numbers and a small, truthful sample of its graph for the landing
 * tiles: the most recently edited note as a seed, its neighbourhood two links
 * out (nodes with their status, for colour), and the knowledge edges among
 * them — three small requests, never the whole graph.
 */
export type GraphNodeLite = { id: string; kind: "note" | "moc"; status: string | null };
export type VaultGraphSample = {
  noteCount: number;
  linkCount: number;
  mocCount: number;
  nodes: GraphNodeLite[];
  edges: [string, string][];
};

type Stats = { noteCount: number; edgeCount: number; mocCount: number };
type RawNode = { documentId: string; status: string | null; documentType: string | null };
type RawConnection = { node: RawNode; depth: number };
type RawMoc = RawNode & { outDegree: number };
type RawLink = { sourceDocumentId: string; targetDocumentId: string; linkType: string | null };

const DERIVED = new Set(["INVOLVES", "PROMOTED_TO"]);
const LINKS_PER_SAMPLE = 12;

/**
 * Where to start the sample: the map of content with the most outgoing links
 * (the vault's structure, and the walk follows outgoing edges), else the most
 * recently edited node. A leaf note as a seed would yield a single dot.
 */
export function chooseSeed(mocs: readonly RawMoc[], recent: readonly RawNode[]): RawNode | null {
  const hub = [...mocs].filter((m) => m.outDegree > 0).sort((a, b) => b.outDegree - a.outDegree)[0];
  return hub ?? recent[0] ?? null;
}

const MIN_CONNECTED = 3;

/**
 * The vault's graph subgraph. Its route is `/graphql/knowledge-graph` from knowledge-note 1.0.54-dev.65 on (the
 * subgraph became a `Subgraph` class, whose name is its route and must be kebab-case) and was
 * `/graphql/knowledgeGraph` before. The app talks to its own engine and to remote vaults, and they are not always on
 * the same side of that change.
 */
const GRAPH_ROUTE = "/graphql/knowledge-graph";
const LEGACY_GRAPH_ROUTE = "/graphql/knowledgeGraph";
/** Engine origins that answered 404 on the current route and serve the legacy one. */
const legacyOrigins = new Set<string>();

export function graphEndpoint(origin: string): string {
  return `${origin}${GRAPH_ROUTE}`;
}

/**
 * POSTs to the graph subgraph on the route the engine serves. A 404 on one route is retried on the other and the
 * route that answered is remembered per origin, in both directions: an engine upgraded while the app runs is found
 * again on the current route. When neither route exists, the first answer is returned.
 */
export async function postGraph(origin: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const legacyFirst = legacyOrigins.has(origin);
  const first = legacyFirst ? LEGACY_GRAPH_ROUTE : GRAPH_ROUTE;
  const second = legacyFirst ? GRAPH_ROUTE : LEGACY_GRAPH_ROUTE;
  const response = await fetchImpl(`${origin}${first}`, init);
  if (response.status !== 404) return response;
  const retry = await fetchImpl(`${origin}${second}`, init);
  if (retry.status === 404) return response;
  if (second === LEGACY_GRAPH_ROUTE) legacyOrigins.add(origin);
  else legacyOrigins.delete(origin);
  return retry;
}

export function forwardLinksQuery(ids: readonly string[]): string {
  const fields = ids
    .map((id, i) => `l${i}: knowledgeGraphForwardLinks(driveId: $driveId, documentId: ${JSON.stringify(id)}) { sourceDocumentId targetDocumentId linkType }`)
    .join("\n");
  return `query Links($driveId: ID!) {\n${fields}\n}`;
}

function kindOf(n: RawNode): GraphNodeLite["kind"] | null {
  if (n.documentType === "bai/moc") return "moc";
  if (n.documentType === "bai/knowledge-note" || n.documentType === "bai/research-claim") return "note";
  return null;
}

export function buildSample(input: {
  stats: Stats;
  seed: RawNode | null;
  connections: RawConnection[];
  links: RawLink[];
  maxNodes: number;
}): VaultGraphSample {
  const nodes: GraphNodeLite[] = [];
  const seen = new Set<string>();
  const push = (n: RawNode) => {
    const kind = kindOf(n);
    if (!kind || seen.has(n.documentId) || nodes.length >= input.maxNodes) return;
    seen.add(n.documentId);
    nodes.push({ id: n.documentId, kind, status: n.status });
  };
  if (input.seed) push(input.seed);
  for (const c of [...input.connections].sort((a, b) => a.depth - b.depth)) push(c.node);
  const edges: [string, string][] = [];
  const pairs = new Set<string>();
  for (const l of input.links) {
    if (l.linkType && DERIVED.has(l.linkType)) continue;
    if (!seen.has(l.sourceDocumentId) || !seen.has(l.targetDocumentId) || l.sourceDocumentId === l.targetDocumentId) continue;
    const key = [l.sourceDocumentId, l.targetDocumentId].sort().join("\u0000");
    if (pairs.has(key)) continue;
    pairs.add(key);
    edges.push([l.sourceDocumentId, l.targetDocumentId]);
  }
  return { noteCount: input.stats.noteCount, linkCount: input.stats.edgeCount, mocCount: input.stats.mocCount, nodes, edges };
}

async function gql<T>(origin: string, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch): Promise<T> {
  const res = await postGraph(origin, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) }, fetchImpl);
  if (!res.ok) throw new Error(`The engine answered HTTP ${res.status}`);
  const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  if (!json.data) throw new Error("The engine answered without data");
  return json.data;
}

export async function fetchVaultGraph(
  origin: string,
  driveId: string,
  opts: { maxNodes: number },
  fetchImpl: typeof fetch = fetch,
): Promise<VaultGraphSample> {
  const first = await gql<{ stats: Stats; mocs: RawMoc[]; recent: RawNode[] }>(
    origin,
    `query Vault($driveId: ID!, $limit: Int!) {
      stats: knowledgeGraphStats(driveId: $driveId) { noteCount edgeCount mocCount }
      mocs: knowledgeGraphNodesByStatus(driveId: $driveId, status: "MOC") { documentId status documentType outDegree }
      recent: knowledgeGraphRecent(driveId: $driveId, limit: $limit) { documentId status documentType }
    }`,
    { driveId, limit: opts.maxNodes },
    fetchImpl,
  );
  const seed = chooseSeed(first.mocs, first.recent);
  if (!seed || first.stats.noteCount === 0) return buildSample({ stats: first.stats, seed: null, connections: [], links: [], maxNodes: opts.maxNodes });
  const second = await gql<{ connections: RawConnection[] }>(
    origin,
    `query Around($driveId: ID!, $seed: String!) {
      connections: knowledgeGraphConnections(driveId: $driveId, documentId: $seed, depth: 2) { node { documentId status documentType } depth }
    }`,
    { driveId, seed: seed.documentId },
    fetchImpl,
  );
  // A thin walk (a seed with few outgoing links) falls back to the most recently edited nodes.
  let connections = second.connections;
  let provisional = buildSample({ stats: first.stats, seed, connections, links: [], maxNodes: opts.maxNodes });
  if (provisional.nodes.length < MIN_CONNECTED) {
    connections = first.recent.map((node) => ({ node, depth: 1 }));
    provisional = buildSample({ stats: first.stats, seed, connections, links: [], maxNodes: opts.maxNodes });
  }
  const ids = provisional.nodes.slice(0, LINKS_PER_SAMPLE).map((n) => n.id);
  let links: RawLink[] = [];
  if (ids.length > 0) {
    const third = await gql<Record<string, RawLink[]>>(origin, forwardLinksQuery(ids), { driveId }, fetchImpl);
    links = Object.values(third).flat();
  }
  return buildSample({ stats: first.stats, seed, connections, links, maxNodes: opts.maxNodes });
}

/** The whole graph, for a tile that can draw it: every note and map with its status, and the knowledge edges between them. */
export type FullGraph = { nodes: GraphNodeLite[]; edges: [string, string][]; noteCount: number; linkCount: number };

export async function fetchFullGraph(origin: string, driveId: string, fetchImpl: typeof fetch = fetch): Promise<FullGraph> {
  const data = await gql<{ nodes: RawNode[]; edges: RawLink[] }>(
    origin,
    `query Full($driveId: ID!) {
      nodes: knowledgeGraphNodes(driveId: $driveId) { documentId status documentType }
      edges: knowledgeGraphEdges(driveId: $driveId) { sourceDocumentId targetDocumentId linkType }
    }`,
    { driveId },
    fetchImpl,
  );
  const nodes: GraphNodeLite[] = [];
  const seen = new Set<string>();
  for (const n of data.nodes) {
    const kind = kindOf(n);
    if (!kind || seen.has(n.documentId)) continue;
    seen.add(n.documentId);
    nodes.push({ id: n.documentId, kind, status: n.status });
  }
  const edges: [string, string][] = [];
  const pairs = new Set<string>();
  for (const l of data.edges) {
    if (l.linkType && DERIVED.has(l.linkType)) continue;
    if (!seen.has(l.sourceDocumentId) || !seen.has(l.targetDocumentId) || l.sourceDocumentId === l.targetDocumentId) continue;
    const key = [l.sourceDocumentId, l.targetDocumentId].sort().join("\u0000");
    if (pairs.has(key)) continue;
    pairs.add(key);
    edges.push([l.sourceDocumentId, l.targetDocumentId]);
  }
  return { nodes, edges, noteCount: nodes.filter((n) => n.kind === "note").length, linkCount: edges.length };
}
