// orchestrator-agent/server.js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import dotenv from "dotenv";
import axios from "axios";
import fs from "fs-extra";
import path from "path";
import OpenAI from "openai";

dotenv.config();

const server = new McpServer({
  name: "orchestrator-agent",
  version: "1.0.0",
});

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

// Define linked worker agents
const WORKERS = {
  logWorker: {
    url: "http://localhost:4002/execute",
    manifestPath: "../log-worker/manifest.json",
  },
  analysisWorker: {
    url: "http://localhost:4003/execute",
    manifestPath: "../analysis-worker/manifest.json",
  },
};

// Helper to load manifest tool info from workers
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

// Call worker tools
async function callWorker(name, tool, params) {
  try {
    const res = await axios.post(WORKERS[name].url, { tool, params });
    return { worker: name, ...res.data };
  } catch (err) {
    console.error(`❌ Error calling ${name}:`, err.message);
    return { worker: name, status: "error", error: err.message };
  }
}

// AI decides which tools to trigger
async function decideTools(incidentId, availableTools) {
  const prompt = `
You are an AI Orchestrator that decides which tools to invoke to handle system incidents.

Incident: ${incidentId}

Available worker tools:
${JSON.stringify(availableTools, null, 2)}

Respond ONLY in JSON:
[
  {"worker": "logWorker", "tool": "fetchLogs"},
  {"worker": "analysisWorker", "tool": "analyzeMetrics"}
]
  `;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are an intelligent orchestration planner." },
      { role: "user", content: prompt },
    ],
    temperature: 0.2,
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
    console.error("❌ Failed to parse model output:", text);
    return [];
  }
}

// Generate RCA hypothesis
async function generateHypothesis(workerResponses) {
  console.log("Hypothesis running with responses:", workerResponses);
  
  const prompt = `
You are an experienced Site Reliability Engineer.

Worker responses:
${JSON.stringify(workerResponses, null, 2)}

Generate a concise Root Cause Hypothesis.
  `;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are a Root Cause Analysis expert." },
      { role: "user", content: prompt },
    ],
    temperature: 0.7,
  });

  return completion.choices[0].message.content.trim();
}

const triggerIncidentTool = {
  name: "triggerIncident",
  description: "Triggers incident workflow, decides workers and tools",
  inputSchema: {
    incidentId: z
      .string()
      .min(1, "incidentId is required")
      .describe("Incident ID"),
  },
};
// Register the orchestration tool
server.registerTool(
  triggerIncidentTool.name,
  triggerIncidentTool,
  async ({ incidentId }) => {
    console.log(`🚀 Triggering incident workflow for ${incidentId}`);

    const availableTools = await loadManifests();
    const decisions = await decideTools(incidentId, availableTools);

    const responses = [];
    for (const { worker, tool } of decisions) {
      console.log(`⚙️ Executing ${tool} on ${worker}`);
      const result = await callWorker(worker, tool, { incidentId });
      responses.push(result);
    }

    const hypothesis = await generateHypothesis(responses);
    console.log(`🧠 Generated Hypothesis: ${hypothesis}`);
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { incidentId, selectedTools: decisions, hypothesis, workerResponses: responses },
            null,
            2
          ),
        },
      ],
    };
  }
);

export default server;
