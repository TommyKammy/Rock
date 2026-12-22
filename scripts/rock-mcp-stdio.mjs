#!/usr/bin/env node
// Rock MCP stdio bridge: forwards newline-delimited JSON-RPC messages from stdin to the Rock HTTP MCP endpoint.
// Usage: ROCK_API_TOKEN=rock_pat_... [ROCK_MCP_URL=http://127.0.0.1:8790/api/mcp] node scripts/rock-mcp-stdio.mjs
// The token inherits its linked user's role and visibility; only read-only tools are exposed server-side.
import readline from 'node:readline';

const url = process.env.ROCK_MCP_URL || 'http://127.0.0.1:8790/api/mcp';
const token = process.env.ROCK_API_TOKEN || '';
if (!token) { process.stderr.write('ROCK_API_TOKEN is required\n'); process.exit(1); }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let id = null;
  try { id = JSON.parse(line).id ?? null; } catch { /* let the server return parse error for this line */ }
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, accept: 'application/json' }, body: line, signal: AbortSignal.timeout(30000) });
    if (res.status === 202) return;
    const text = await res.text();
    if (text) process.stdout.write(text.replace(/\r?\n/g, ' ') + '\n');
    else if (id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'empty response from Rock MCP (' + res.status + ')' } }) + '\n');
  } catch (e) {
    if (id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Rock MCP request failed: ' + String(e?.message ?? e).slice(0, 200) } }) + '\n');
    else process.stderr.write('Rock MCP notification failed: ' + String(e?.message ?? e) + '\n');
  }
});
