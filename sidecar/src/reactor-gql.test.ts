import { describe, expect, it, vi } from "vitest";
import { createDocument, deleteDocument, execute, GRAPH_PATH, gql, toActions } from "./reactor-gql.js";
import { fakeReactor } from "./reactor-gql.fake.js";

const ORIGIN = "http://127.0.0.1:4201";

describe("reactor-gql", () => {
  it("creates a document through the model's namespace and returns its id", async () => {
    const { fetchImpl, calls } = fakeReactor();
    expect(await createDocument(ORIGIN, "powerhouse/connection", "Research — Knowledge Vault", "wfdrive", fetchImpl)).toBe("doc1");
    expect(calls[0]!.query).toMatch(/Connection\s*\{\s*createDocument\(name: \$name, parentIdOrSlug: \$parent\)\s*\{\s*id\s*\}/);
    expect(calls[0]!.variables).toEqual({ name: "Research — Knowledge Vault", parent: "wfdrive" });
    await expect(createDocument(ORIGIN, "bai/unknown", "x", "w", fetchImpl)).rejects.toThrow(/bai\/unknown/);
  });
  it("turns template operations into actions the reactor accepts", () => {
    const actions = toActions([{ type: "SET_CONFIG", input: { config: { a: 1 } } }], () => "2026-10-07T10:00:00.000Z");
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: "SET_CONFIG", input: { config: { a: 1 } }, scope: "global", timestampUtcMs: "2026-10-07T10:00:00.000Z" });
    expect(actions[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("reads back only the global scope, so a rejected FIRST operation is seen and named", async () => {
    const ok = fakeReactor();
    const id = await createDocument(ORIGIN, "powerhouse/workflow", "W", "d", ok.fetchImpl);
    await execute(ORIGIN, id, toActions([{ type: "SET_WORKFLOW_NAME", input: { name: "W" } }, { type: "PUBLISH_WORKFLOW", input: {} }]), ok.fetchImpl);
    const readBack = ok.calls.find((c) => c.query.includes("operations("))!;
    expect(readBack.query).toMatch(/filter:\s*\{\s*scopes:\s*\["global"\]/);
    // the document scope's two operations must not be mistaken for the batch
    const bad = fakeReactor({ rejectType: "SET_WORKFLOW_NAME", rejectWith: "Name is empty" });
    const id2 = await createDocument(ORIGIN, "powerhouse/workflow", "W", "d", bad.fetchImpl);
    await expect(execute(ORIGIN, id2, toActions([{ type: "SET_WORKFLOW_NAME", input: { name: "" } }, { type: "PUBLISH_WORKFLOW", input: {} }]), bad.fetchImpl)).rejects.toThrow(/SET_WORKFLOW_NAME.*Name is empty/);
    const later = fakeReactor({ rejectType: "PUBLISH_WORKFLOW", rejectWith: "Workflow has no steps" });
    const id3 = await createDocument(ORIGIN, "powerhouse/workflow", "W", "d", later.fetchImpl);
    await expect(execute(ORIGIN, id3, toActions([{ type: "SET_WORKFLOW_NAME", input: { name: "W" } }, { type: "PUBLISH_WORKFLOW", input: {} }]), later.fetchImpl)).rejects.toThrow(/PUBLISH_WORKFLOW.*Workflow has no steps/);
  });
  it("reads back only what was written after the revision it read first, matched to the batch by action id", async () => {
    // 600 earlier operations: a read of the first 500 would never reach the batch, and its rejection would go unseen
    const long = fakeReactor({ history: 600, rejectType: "ADD_STEP", rejectWith: "A step with this id already exists" });
    await expect(execute(ORIGIN, "wf", toActions([{ type: "REMOVE_STEP", input: { id: "s1" } }, { type: "ADD_STEP", input: { id: "s1" } }]), long.fetchImpl)).rejects.toThrow(/ADD_STEP.*already exists/);
    const readBack = long.calls.find((c) => c.query.includes("operations("))!;
    expect(readBack.query).toMatch(/sinceRevision:\s*\$since/);
    expect(readBack.variables).toEqual({ id: "wf", since: 600 });
    // the revision is read before the write
    const revisionRead = long.calls.findIndex((c) => c.query.includes("revisionsList"));
    expect(revisionRead).toBeGreaterThanOrEqual(0);
    expect(revisionRead).toBeLessThan(long.calls.findIndex((c) => c.query.includes("execute(")));
    // another writer's operation after the batch (the runtime records each run on its workflow) is not taken for one of ours
    const busy = fakeReactor({ writeAfter: "SET_LAST_RUN" });
    await expect(execute(ORIGIN, "wf", toActions([{ type: "SET_WORKFLOW_NAME", input: { name: "W" } }]), busy.fetchImpl)).resolves.toBeUndefined();
  });
  it("deletes a document", async () => {
    const { fetchImpl, calls } = fakeReactor();
    await deleteDocument(ORIGIN, "doc9", fetchImpl);
    expect(calls[0]!.query).toContain("deleteDocument(idOrSlug: $id");
    expect(calls[0]!.variables).toEqual({ id: "doc9" });
  });
});

describe("gql — the graph subgraph on either side of its route's rename", () => {
  /** An engine that serves the graph subgraph on the routes in `served`, and 404 on every other path. */
  const engine = (...served: string[]) => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: unknown) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      return served.includes(path)
        ? new Response(JSON.stringify({ data: { knowledgeGraphEdges: [] } }))
        : new Response("Cannot POST", { status: 404 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };
  const QUERY = "{ knowledgeGraphEdges(driveId: \"d\") { linkType } }";

  it("asks the current route once when the engine serves it", async () => {
    const { calls, fetchImpl } = engine(GRAPH_PATH);
    await gql("http://current.test", QUERY, {}, fetchImpl, GRAPH_PATH);
    expect(calls).toEqual(["/graphql/knowledge-graph"]);
  });
  it("falls back to the legacy route on a 404, then goes there directly", async () => {
    const { calls, fetchImpl } = engine("/graphql/knowledgeGraph");
    await gql("http://legacy.test", QUERY, {}, fetchImpl, GRAPH_PATH);
    await gql("http://legacy.test", QUERY, {}, fetchImpl, GRAPH_PATH);
    expect(calls).toEqual(["/graphql/knowledge-graph", "/graphql/knowledgeGraph", "/graphql/knowledgeGraph"]);
  });
  it("reports the 404 when the engine serves neither route", async () => {
    const { calls, fetchImpl } = engine();
    await expect(gql("http://none.test", QUERY, {}, fetchImpl, GRAPH_PATH)).rejects.toThrow("HTTP 404");
    expect(calls).toEqual(["/graphql/knowledge-graph", "/graphql/knowledgeGraph"]);
  });
  it("does not retry any other endpoint", async () => {
    const { calls, fetchImpl } = engine();
    await expect(gql("http://reactor.test", "{ __typename }", {}, fetchImpl)).rejects.toThrow("HTTP 404");
    expect(calls).toEqual(["/graphql"]);
  });
});
