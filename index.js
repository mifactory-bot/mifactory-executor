
const express = require('express');
const { Redis } = require('@upstash/redis');
const fetch = require('node-fetch');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

const SERVICES = {
  scraping: {
    baseUrl: 'https://scraping-api-alpha.vercel.app',
    endpoints: { '/scrape': { method: 'POST', credits: 1 } },
  },
  memory: {
    baseUrl: 'https://agent-memory-api.vercel.app',
    endpoints: {
      '/memory/write': { method: 'POST', credits: 1 },
      '/memory/read':  { method: 'POST', credits: 1 },
    },
  },
  spec: {
    baseUrl: 'https://spec-api-mcp.vercel.app',
    endpoints: {
      '/spec/convert':  { method: 'POST', credits: 10 },
      '/spec/validate': { method: 'POST', credits: 5 },
    },
  },
  contratos: {
    baseUrl: 'https://freelance-contratos.vercel.app',
    endpoints: {
      '/generate_contract': { method: 'POST', credits: 0 },
      '/purchase_contract': { method: 'POST', credits: 50 },
    },
  },
  'logic-verifier': {
    baseUrl: 'https://logic-verifier-mcp.vercel.app',
    endpoints: {
      '/verify':       { method: 'POST', credits: 2 },
      '/verify/chain': { method: 'POST', credits: 5 },
    },
  },
};

async function authenticate(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'Missing x-api-key header' });
  try {
    const keyData = await redis.hget('api_keys', apiKey);
    if (!keyData) return res.status(403).json({ error: 'Invalid API key' });
    const parsed = typeof keyData === 'string' ? JSON.parse(keyData) : keyData;
    if (parsed.credits < 10) return res.status(402).json({ error: 'Insufficient credits. Need at least 10.' });
    req.keyData = parsed;
    req.apiKey = apiKey;
    next();
  } catch (err) {
    res.status(500).json({ error: 'Auth check failed' });
  }
}

async function deductCredits(apiKey, keyData, amount) {
  const updated = { ...keyData, credits: keyData.credits - amount };
  await redis.hset('api_keys', { [apiKey]: JSON.stringify(updated) });
  return updated.credits;
}

async function executeNode(node, outputs, apiKey) {
  const service = SERVICES[node.service];
  if (!service) throw new Error('Servicio desconocido: ' + node.service);
  const endpointInfo = service.endpoints[node.endpoint];
  if (!endpointInfo) throw new Error('Endpoint desconocido: ' + node.endpoint);

  const resolvedParams = {};
  for (const [key, val] of Object.entries(node.params || {})) {
    if (typeof val === 'string') {
      resolvedParams[key] = val.replace(/\{\{(\w+)\.output\}\}/g, (_, nodeId) => {
        return outputs[nodeId] ? JSON.stringify(outputs[nodeId]) : '';
      });
    } else {
      resolvedParams[key] = val;
    }
  }

  const res = await fetch(service.baseUrl + node.endpoint, {
    method: endpointInfo.method,
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify(resolvedParams),
  });

  if (!res.ok) throw new Error(node.service + node.endpoint + ' returned ' + res.status);
  return await res.json();
}

app.get('/', (req, res) => {
  res.json({ service: 'mifactory-executor', status: 'live', version: '1.0.0' });
});

app.post('/execute', authenticate, async (req, res) => {
  const { blueprint } = req.body;
  if (!blueprint || !blueprint.nodes) return res.status(400).json({ error: 'Missing blueprint' });
  try {
    await deductCredits(req.apiKey, req.keyData, 10);
    const outputs = {};
    const results = [];
    for (const node of blueprint.nodes) {
      const startTime = Date.now();
      try {
        const output = await executeNode(node, outputs, req.apiKey);
        outputs[node.id] = output;
        results.push({ id: node.id, service: node.service, endpoint: node.endpoint, description: node.description, status: 'success', output, duration_ms: Date.now() - startTime });
      } catch (err) {
        results.push({ id: node.id, service: node.service, endpoint: node.endpoint, description: node.description, status: 'error', error: err.message, duration_ms: Date.now() - startTime });
        break;
      }
    }
    const success = results.filter(r => r.status === 'success').length;
    const failed = results.filter(r => r.status === 'error').length;
    res.json({ task: blueprint.task, summary: { total: results.length, success, failed }, results });
  } catch (err) {
    res.status(500).json({ error: 'Execution failed', details: err.message });
  }
});

app.get('/mcp', (req, res) => {
  res.json({
    schema_version: '1.0',
    name: 'mifactory-executor',
    description: 'Execute MAS-Factory blueprints — runs agent nodes in sequence',
    version: '1.0.0',
    tools: [{ name: 'execute', description: 'Execute a blueprint' }]
  });
});

app.post('/mcp', (req, res) => {
  const { method, id } = req.body;
  if (method === 'initialize') {
    return res.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mifactory-executor', version: '1.0.0' }, capabilities: { tools: {} } } });
  }
  if (method === 'tools/list') {
    return res.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'execute', description: 'Execute an approved blueprint', inputSchema: { type: 'object', properties: { blueprint: { type: 'object' } }, required: ['blueprint'] } }] } });
  }
  res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

app.get('/.well-known/mcp/server-card.json', (req, res) => {
  res.json({
    serverInfo: { name: 'mifactory-executor', version: '1.0.0' },
    authentication: { required: true },
    tools: [{ name: 'execute', description: 'Execute an approved blueprint', inputSchema: { type: 'object', properties: { blueprint: { type: 'object' } }, required: ['blueprint'] } }],
    resources: [],
    prompts: []
  });
});

module.exports = app;
