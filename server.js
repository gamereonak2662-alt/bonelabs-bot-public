'use strict';

/**
 * Render web-service wrapper for the headless bot.
 * Serves /health so the platform detects an open port, and keeps the
 * bot child process alive with backoff restarts.
 */

const http = require('http');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const START_DELAY = 4000;

let child = null;
let startedAt = 0;
let restarts = 0;
let lastExit = null;
let stopping = false;

function launch() {
  if (stopping) return;
  startedAt = Date.now();
  child = spawn(process.execPath, ['src/index.js'], {
    cwd: __dirname,
    env: process.env,
    stdio: 'inherit'
  });

  child.on('error', (err) => {
    lastExit = { error: err.message, at: new Date().toISOString() };
    console.log('[wrap] spawn error: ' + err.message);
  });

  child.on('exit', (code, signal) => {
    lastExit = { code, signal, at: new Date().toISOString() };
    child = null;
    if (stopping) return;
    restarts += 1;
    console.log('[wrap] bot exited (' + code + '), restart in ' + START_DELAY + 'ms');
    setTimeout(launch, START_DELAY);
  });
}

const server = http.createServer((req, res) => {
  if (req.url !== '/health' && req.url !== '/') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    wrapper_uptime_s: Math.round(process.uptime()),
    bot_pid: child ? child.pid : null,
    bot_alive: !!child,
    bot_uptime_s: child ? Math.round((Date.now() - startedAt) / 1000) : 0,
    restarts,
    last_exit: lastExit
  }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('[wrap] health on 0.0.0.0:' + PORT);
  launch();
});

function shutdown(signal) {
  stopping = true;
  console.log('[wrap] ' + signal + ', stopping bot');
  if (child) child.kill('SIGTERM');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
