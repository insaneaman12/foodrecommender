/**
 * watchdog.js
 * Process manager for Daily Food Agent.
 * Run this instead of server.js: `npm run watch`
 *
 * What it does:
 *  - Spawns server.js as a child process
 *  - Captures stdout/stderr in a rolling 100-line buffer
 *  - On non-zero exit (crash): calls GPT-4o via aiPatcher to fix the code
 *  - Applies the fix, waits, then restarts
 *  - Gives up after MAX_DEBUG_RETRIES attempts on the same error
 */

require('dotenv').config();

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = __dirname;
const STATE_PATH = path.join(PROJECT_ROOT, 'debugger', 'debugState.json');
const AUTO_DEBUG = process.env.AUTO_DEBUG !== 'false';
const MAX_RETRIES = parseInt(process.env.MAX_DEBUG_RETRIES || '3', 10);

let recentLogs = [];   // rolling buffer of last 100 lines
let childProcess = null;
let isShuttingDown = false;

// ── State helpers ────────────────────────────────────────────────────────────
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { retryCount: 0, lastErrorHash: null, fixes: [], lastUpdated: null };
  }
}

function saveState(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('[Watchdog] Could not save state:', e.message);
  }
}

// Simple djb2 hash — identical error output = identical hash
function hashString(str) {
  let h = 5381;
  for (let i = 0; i < Math.min(str.length, 2000); i++) {
    h = (h * 33) ^ str.charCodeAt(i);
  }
  return (h >>> 0).toString(16);
}

// ── Main spawn loop ──────────────────────────────────────────────────────────
function startApp() {
  if (isShuttingDown) return;

  console.log('\n[Watchdog] 🚀 Starting server.js...\n');

  childProcess = spawn('node', ['server.js'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, IS_CHILD: '1' },
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  // Capture output into rolling buffer (and still print to terminal)
  const capture = (stream, label) => {
    stream.on('data', (chunk) => {
      const text = chunk.toString();
      const lines = text.split('\n');
      lines.forEach((line) => {
        if (line.trim()) {
          recentLogs.push({ ts: Date.now(), label, line });
          if (recentLogs.length > 100) recentLogs.shift();
        }
      });
      // Pass through to terminal
      (label === 'stderr' ? process.stderr : process.stdout).write(chunk);
    });
  };

  capture(childProcess.stdout, 'stdout');
  capture(childProcess.stderr, 'stderr');

  childProcess.on('exit', async (code, signal) => {
    if (isShuttingDown) return;

    if (code === 0 || signal === 'SIGTERM') {
      console.log('[Watchdog] Server exited cleanly. Shutting down.');
      process.exit(0);
    }

    console.log(`\n[Watchdog] ⚠️  Server crashed (exit code: ${code}, signal: ${signal})`);

    if (!AUTO_DEBUG) {
      console.log('[Watchdog] AUTO_DEBUG is disabled. Not attempting fix. Exiting.');
      process.exit(1);
    }

    // Collect the last 30 log lines as crash context
    const crashLog = recentLogs
      .slice(-30)
      .map((e) => (e.label === 'stderr' ? `[ERR] ${e.line}` : e.line))
      .join('\n');

    const errorHash = hashString(crashLog);
    const state = loadState();

    // Anti-loop: same hash = same fix didn't work → increment counter
    if (errorHash === state.lastErrorHash) {
      state.retryCount = (state.retryCount || 0) + 1;
    } else {
      state.retryCount = 1;
      state.lastErrorHash = errorHash;
    }

    if (state.retryCount > MAX_RETRIES) {
      console.error(`\n[Watchdog] ❌ Gave up after ${MAX_RETRIES} failed fix attempts for the same error.`);
      console.error('[Watchdog] Last crash log:\n' + crashLog);
      console.error('[Watchdog] To recover: restore a backup (server.js.bak.*) or fix manually.');
      saveState(state);
      process.exit(1);
    }

    saveState(state);

    console.log(`\n[Watchdog] 🤖 Calling AI to fix the crash (attempt ${state.retryCount}/${MAX_RETRIES})...`);

    let patchSuccess = false;
    try {
      const { runDebugCycle } = require('./debugger/aiPatcher');
      patchSuccess = await runDebugCycle(crashLog, state.retryCount, { restartAfter: true });
    } catch (err) {
      console.error('[Watchdog] Error running debug cycle:', err.message);
    }

    if (patchSuccess) {
      console.log('[Watchdog] ✅ Fix applied. Restarting in 2 seconds...\n');
      await delay(2000);
      recentLogs = []; // clear logs so next crash gets a fresh context
      startApp();
    } else {
      console.error('[Watchdog] AI could not produce a fix. Exiting.');
      process.exit(1);
    }
  });

  childProcess.on('error', (err) => {
    console.error('[Watchdog] Failed to spawn server.js:', err.message);
    process.exit(1);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Clean shutdown on Ctrl+C ─────────────────────────────────────────────────
process.on('SIGINT', () => {
  console.log('\n[Watchdog] Received SIGINT. Shutting down...');
  isShuttingDown = true;
  if (childProcess) childProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('SIGTERM', () => {
  isShuttingDown = true;
  if (childProcess) childProcess.kill('SIGTERM');
  process.exit(0);
});

// ── Start ────────────────────────────────────────────────────────────────────
console.log('╔══════════════════════════════════════════╗');
console.log('║  🍽️  Daily Food Agent — Watchdog Mode    ║');
console.log(`║  Auto-debug: ${AUTO_DEBUG ? 'ON ' : 'OFF'} | Max retries: ${MAX_RETRIES}       ║`);
console.log('╚══════════════════════════════════════════╝');

startApp();
