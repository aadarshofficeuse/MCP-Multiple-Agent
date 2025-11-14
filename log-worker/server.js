import express from "express";
import bodyParser from "body-parser";
import fs from "fs-extra";
import path from "path";
import morgan from "morgan";

const app = express();
app.use(bodyParser.json());
app.use(morgan("tiny"));

const PORT = process.env.PORT || 4002;
const DATA_FILE = path.resolve("./data.json");

/**
 * Utility: safely read data.json and return random entry
 */
async function pickRandomMock() {
  const list = await fs.readJson(DATA_FILE);
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("Mock data.json is empty or invalid");
  }
  const idx = Math.floor(Math.random() * list.length);
  return list[idx];
}

/**
 * POST /execute
 * Body shape (per manifest):
 * {
 *   tool: "fetchLogs",
 *   params: { incidentId: "INC-1234", serviceName: "AuthService" }
 * }
 */
app.post("/execute", async (req, res) => {
  try {
    const { tool, params } = req.body ?? {};

    if (!tool || tool !== "fetchLogs") {
      return res.status(400).json({
        status: "error",
        error: "Invalid request. Expected { tool: 'fetchLogs', params: { incidentId }}."
      });
    }

    if (!params || !params.incidentId) {
      return res.status(400).json({
        status: "error",
        error: "Missing required parameter: params.incidentId"
      });
    }

    const sample = await pickRandomMock();

    // Build response following outputSchema
    const response = {
      status: "success",
      data: {
        incidentId: params.incidentId,
        serviceName: params.serviceName || null,
        logSummary: sample.message,
        sampleType: sample.type
      }
    };

    return res.json(response);
  } catch (err) {
    console.error("Error in /execute:", err);
    return res.status(500).json({ status: "error", error: "Internal server error" });
  }
});

app.get("/health", (req, res) => res.json({ status: "ok", service: "log-worker" }));

app.listen(PORT, () => {
  console.log(`✅ log-worker running on port ${PORT}`);
});
