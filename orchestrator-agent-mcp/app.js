// orchestrator-agent/app.js
import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import NodeCache from 'node-cache';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import dotenv from 'dotenv';
dotenv.config();
import path from "path";
import fs from 'fs-extra';



// Use your project's server file
import mcpServer from './server.js';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_CLIENT_INFO = Object.freeze({
  name: 'unknown-client',
  version: '0.0.0',
});

const ensureAcceptHeader = (req) => {
  const acceptHeader = req.headers['accept'];
  const needsJson = !acceptHeader || !acceptHeader.includes('application/json');
  const needsSse = !acceptHeader || !acceptHeader.includes('text/event-stream');

  if (needsJson || needsSse) {
    const values = acceptHeader
      ? acceptHeader.split(',').map((entry) => entry.trim()).filter(Boolean)
      : [];
    if (needsJson) values.push('application/json');
    if (needsSse) values.push('text/event-stream');
    req.headers['accept'] = Array.from(new Set(values)).join(', ');
  }
};

const normalizeInitializePayload = (payload) => {
  const normalizeMessage = (message) => {
    if (!message || typeof message !== 'object') return message;
    if (message.method !== 'initialize') return message;
    message.params ??= {};
    message.params.protocolVersion ??= DEFAULT_PROTOCOL_VERSION;
    message.params.capabilities ??= {};
    message.params.clientInfo ??= { ...DEFAULT_CLIENT_INFO };
    return message;
  };

  if (Array.isArray(payload)) {
    return payload.map(normalizeMessage);
  }

  return normalizeMessage(payload);
};

const findInitializeCandidate = (payload) => {
  if (Array.isArray(payload)) {
    return payload.find((message) => message?.method === 'initialize');
  }
  return payload;
};

const app = express();
app.use(express.json());
app.use(express.static(path.join(process.cwd(), "public")));


// Using your original permissive CORS for Cursor compatibility
app.use(cors({ origin: "*" }));

app.get("/manifest.json", async (req, res) => {
  try {
    const manifestPath = path.resolve("./manifest.json");
    const manifest = await fs.readJson(manifestPath);
    res.json(manifest);
  } catch (err) {
    console.error("Error reading manifest.json:", err);
    res.status(500).send("Manifest not found");
  }
});

// Store transports by session ID
const transportCache = new NodeCache({
  stdTTL: 3600, // 1-hour expiry
  checkperiod: 0,
  useClones: false, // CRITICAL: This stores object references
});

// Handle POST requests for client-to-server communication
app.post('/mcp', async (req, res) => {
  ensureAcceptHeader(req);
  req.body = normalizeInitializePayload(req.body);

  const sessionId = req.headers['mcp-session-id']; // string | undefined;
  let transport; // StreamableHTTPServerTransport object

  if (sessionId) {
    transport = transportCache.get(sessionId);
    if (transport) {
      console.log(`ℹ️ Reusing transport for session ${sessionId}`);
    }
  }

  const initializeCandidate = findInitializeCandidate(req.body);

  if (!transport && initializeCandidate && isInitializeRequest(initializeCandidate)) {
    console.log("⚙️ Initializing new MCP transport session...");
    // Create a new transport only for new initialization request
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        // Store the transport by session ID
        console.log(`✅ Session ${newSessionId} initialized and cached.`);
        transportCache.set(newSessionId, transport);
      },
      // Using your original setting for Cursor compatibility
      enableDnsRebindingProtection: false,
    });

    // Clean up transport when closed
    transport.onclose = () => {
      // Find the session ID for this transport instance to clean it up
      const idToClose = transport.sessionId;
      if (idToClose) {
         console.log(`🧹 Cleaning up closed session ${idToClose}.`);
         transportCache.del(idToClose);
      }
    };
    
    // Connect the transport to the imported MCP server singleton
    await mcpServer.connect(transport);

  } else if (!transport) {
    // Invalid request
    console.error("❌ Bad Request: No valid session ID or not an init request.");
    res.status(400).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Bad Request: No valid session ID provided or not an initialize request',
      },
      id: req.body.id || null,
    });
    return;
  }

  // Handle the request
  await transport.handleRequest(req, res, req.body);
});

// Endpoint to expose tool schemas from manifest.json
app.get("/tools", async (req, res) => {
  try {
    const manifestPath = path.resolve("./manifest.json");
    const manifest = await fs.readJson(manifestPath);
    // Return only the tools section
    res.json(manifest.tools || []);
  } catch (err) {
    console.error("Error reading manifest.json:", err);
    res.status(500).send("Tools not found");
  }
});
// Reusable handler for GET and DELETE requests
const handleSessionRequest = async (req, res) => {
  if (req.method === 'GET') {
    const acceptHeader = req.headers['accept'] || '';
    if (!acceptHeader.includes('text/event-stream')) {
      const values = acceptHeader
        ? acceptHeader.split(',').map((entry) => entry.trim()).filter(Boolean)
        : [];
      values.push('text/event-stream');
      req.headers['accept'] = Array.from(new Set(values)).join(', ');
    }
  }

  const sessionId = req.headers['mcp-session-id']; // string | undefined;
  let transport;

  if (sessionId) transport = transportCache.get(sessionId);

  if (!sessionId || !transport) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  // Handle the request
  await transport.handleRequest(req, res);
};

// Handle GET requests for server-to-client notifications via SSE
app.get('/mcp', handleSessionRequest);

// Handle DELETE requests for session termination
app.delete('/mcp', handleSessionRequest);

// Listen on your project's port
app.listen(3007, () => {
    console.log("✅ MCP Orchestrator (with session support) running on port 3007");
});