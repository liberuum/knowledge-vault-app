import { describe, expect, it } from "vitest";
import { describeFromKnowledge, modelKey } from "./model-knowledge.js";
import { MODEL_SNAPSHOT } from "./model-knowledge.data.js";

const bare = (id: string) => ({ id, name: id, free: false });

/**
 * A Gemini model the shipped catalog describes as taking JSON output, by the name Google's own API gives it. Read
 * from the catalog, not written here: the catalog is refreshed for every release and models leave it
 * (gemini-2.5-flash did in December 2026, and took this test with it).
 */
function geminiInCatalog(): string {
  type Listed = { id: string; context_length?: number; supported_parameters?: string[] };
  const found = (MODEL_SNAPSHOT as readonly Listed[]).find(
    (m) => /^google\/gemini-[^:]+$/.test(m.id) && (m.context_length ?? 0) > 64_000 && (m.supported_parameters ?? []).includes("response_format"),
  );
  if (!found) throw new Error("the model catalog lists no Gemini model with JSON output");
  return found.id.slice("google/".length);
}

describe("model knowledge", () => {
  it("spells a model one way however its provider names it", () => {
    expect(modelKey("anthropic/claude-sonnet-4.5")).toBe(modelKey("claude-sonnet-4-5-20250929"));
    expect(modelKey("google/gemini-2.5-flash")).toBe(modelKey("models/gemini-2.5-flash"));
    expect(modelKey("openai/gpt-4.1:batch")).toBe(modelKey("gpt-4.1"));
  });

  it("fills in what a provider's own list leaves out, and nothing it cannot match", () => {
    const gemini = geminiInCatalog();
    const [listed, unlisted] = describeFromKnowledge("https://generativelanguage.googleapis.com/v1beta/openai", [bare(gemini), bare("no-such-model-anywhere")]);
    expect(listed).toMatchObject({ id: gemini, jsonOutput: true, describedBy: "catalog" });
    expect(listed?.contextLength).toBeGreaterThan(64_000);
    expect(unlisted).toEqual(bare("no-such-model-anywhere"));
    // OpenRouter and other services describe their own models: left as they are.
    expect(describeFromKnowledge("https://openrouter.ai/api/v1", [bare(gemini)])[0]).toEqual(bare(gemini));
  });
});
