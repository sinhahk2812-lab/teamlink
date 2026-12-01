#!/usr/bin/env node
'use strict';
// Bridge for Claude Desktop: it starts this small program and talks to it on stdin/stdout (MCP "stdio"),
// and every message is passed on to the running TeamLink app on this computer (http://127.0.0.1:<port>/mcp).
// The key comes from the TEAMLINK_MCP_KEY environment variable. No dependencies; also runs with the
// TeamLink program itself (ELECTRON_RUN_AS_NODE=1), so Node does not have to be installed.
const http = require('http');

const PORT = Number(process.env.TEAMLINK_MCP_PORT) || 24253;
const KEY = process.env.TEAMLINK_MCP_KEY || '';

function forward(body) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/mcp', method: 'POST', timeout: 60000,
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer ' + KEY, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 202) return resolve('');
        if (res.statusCode === 200) return resolve(text);
        reject(new Error(res.statusCode === 401 ? 'TeamLink did not accept the key. Create a new key in TeamLink (Settings → Claude connection) and put it in the Claude config.'
          : res.statusCode === 429 ? 'Too many wrong keys; wait a minute.' : `TeamLink answered ${res.statusCode}`));
      });
    });
    rq.on('timeout', () => rq.destroy(new Error('TeamLink did not answer in time')));
    rq.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? 'TeamLink is not running, or the Claude connection is switched off (TeamLink: Settings → Claude connection).' : e.message)));
    rq.end(body);
  });
}

let queue = Promise.resolve(), buffer = '';
function onLine(line) {
  if (!line.trim()) return;
  queue = queue.then(async () => {
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    try {
      const out = await forward(line);
      if (out) process.stdout.write(out.replace(/\r?\n/g, ' ') + '\n');
    } catch (e) {
      const ids = (Array.isArray(msg) ? msg : [msg]).filter((x) => x && x.id !== undefined && x.method).map((x) => x.id);
      for (const id of ids) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message } }) + '\n');
      process.stderr.write('teamlink-mcp: ' + e.message + '\n');
    }
  });
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buffer += d; let i; while ((i = buffer.indexOf('\n')) >= 0) { onLine(buffer.slice(0, i)); buffer = buffer.slice(i + 1); } });
process.stdin.on('end', () => { if (buffer) onLine(buffer); queue.then(() => process.exit(0)); });
