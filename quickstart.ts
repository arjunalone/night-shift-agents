import { createOpenAIAdaptiveProvider, OmegaRuntime, ProviderRegistry, SkillRegistry, ToolRegistry, type AgentSpec  } from "@future-agi/omega-core";
import agentJson from "./omega.agent.json" with { type: "json" };
import { nightShiftTools } from "./tools.js";
import { scaffoldSkills } from "./skills.js";

const agent = agentJson as AgentSpec;
const openRouterKey = process.env.OPENROUTER_API_KEY;

if (!openRouterKey) {
  throw new Error("OPENROUTER_API_KEY is missing from the environment.");
}

const providers = new ProviderRegistry().register(
  createOpenAIAdaptiveProvider({
    id: "openrouter",
    model: "openrouter/free",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: openRouterKey,
    apiMode: "chat",
    timeoutMs: 120000
  })
);
const tools = new ToolRegistry();
for (const tool of nightShiftTools) {
  tools.register(tool);
}
// The spec's skills are registered too: a spec that declares a skill nothing registers is blocked
// by the agent contract, so the generated app must supply every capability its own spec names.
const skills = new SkillRegistry();
for (const skill of scaffoldSkills) {
  skills.register(skill);
}
const runtime = new OmegaRuntime({ providers, tools, skills });

const output = await runtime.run(agent, {
  input: "Use the search_sonar_issues tool to retrieve up to 10 unresolved issues from the configured SonarQube project. Report the project key, total issues, and the issue details returned. Do not invent issues.",
  sessionId: "init-session",
  userId: "local-user",
  workspaceId: "local-workspace"
});

console.log("\\n===== NIGHTSHIFT AGENT RESPONSE =====");
console.log(output.content);

console.log("\\n===== RUN METADATA =====");
console.log(JSON.stringify({
  runId: output.id,
  traceId: output.traceId,
  modelSelection: output.modelSelection,
  usage: output.usage,
  stopReason: output.stopReason,
  toolResults: output.toolResults
}, null, 2));
