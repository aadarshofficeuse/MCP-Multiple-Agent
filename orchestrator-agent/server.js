import fs from "fs-extra";
import path from "path";
import dotenv from "dotenv";
import axios from "axios";
import OpenAI from "openai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { z } from "zod";

dotenv.config();

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const WORKERS = {
  logWorker: {
    url: "http://localhost:4002/execute",
    manifestPath: "../log-worker/manifest.json"
  },
  analysisWorker: {
    url: "http://localhost:4003/execute",
    manifestPath: "../analysis-worker/manifest.json"
  }
};

// --- Utility functions ---
async function loadManifests() {
  const result = {};
  for (const [name, info] of Object.entries(WORKERS)) {
    try {
      const manifest = await fs.readJson(path.resolve(info.manifestPath));
      result[name] = manifest.tools;
    } catch (err) {
      console.error(`⚠️ Could not load manifest for ${name}: ${err.message}`);
    }
  }
  return result;
}

async function callWorker(name, tool, params) {
  try {
    const res = await axios.post(WORKERS[name].url, { tool, params });
    return { worker: name, ...res.data };
  } catch (err) {
    return { worker: name, status: "error", error: err.message };
  }
}

async function decideTools(incidentId, availableTools) {
  const prompt = `
You are an AI Orchestrator that decides which tools to invoke for a given incident.

Incident: ${incidentId}
Available worker tools:
${JSON.stringify(availableTools, null, 2)}

Rules:
- Choose tools relevant to the incident.
- Respond strictly in JSON:
[
  {"worker": "logWorker", "tool": "fetchLogs"},
  {"worker": "analysisWorker", "tool": "analyzeMetrics"}
]
`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are an intelligent orchestration planner." },
      { role: "user", content: prompt }
    ],
    temperature: 0.2
  });

  let text = completion.choices[0].message.content.trim();
  text = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const jsonStart = text.indexOf("[");
  const jsonEnd = text.lastIndexOf("]");
  if (jsonStart !== -1 && jsonEnd !== -1) {
    text = text.slice(jsonStart, jsonEnd + 1);
  }

  try {
    return JSON.parse(text);
  } catch {
    console.error("❌ JSON parse failed:", text);
    return [];
  }
}

async function generateHypothesis(workerResponses) {
  const prompt = `
You are a Site Reliability Engineer.
Based on these worker results, form a concise root cause hypothesis.

${JSON.stringify(workerResponses, null, 2)}
`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are an RCA expert." },
      { role: "user", content: prompt }
    ]
  });

  return completion.choices[0].message.content.trim();
}

// --- MCP Tool registration ---
const server =new Server({
  name: "orchestrator-agent",
  version: "1.0.0",
  tools: {
    triggerIncident: {
      description: "Triggers the incident workflow",
      inputSchema: z.object({
        incidentId: z.string()
      }),
      execute: async ({ input }) => {
        const { incidentId } = input;
        console.log(`🚀 Triggering workflow for ${incidentId}`);

        const availableTools = await loadManifests();
        const decision = await decideTools(incidentId, availableTools);

        const responses = [];
        for (const { worker, tool } of decision) {
          const result = await callWorker(worker, tool, { incidentId });
          responses.push(result);
        }

        const hypothesis = await generateHypothesis(responses);

        return {
          incidentId,
          selectedTools: decision,
          workerResponses: responses,
          hypothesis
        };
      }
    }
  }
});

await server.listen();
console.log("✅ MCP Orchestrator Agent running...");
