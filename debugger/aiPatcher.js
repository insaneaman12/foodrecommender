require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const OpenAI = require('openai');
const { buildContext } = require('./contextBuilder');

const PROJECT_ROOT = path.join(__dirname, '..');

// ── SSE client management ────────────────────────────────────────────────────
let sseClients = [];

function registerSSEClient(res) {
  sseClients.push(res);
}

function broadcastDebugEvent(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  sseClients = sseClients.filter((res) => {
    try {
      res.write(data);
      return true;
    } catch {
      return false; // prune dead clients
    }
  });
}

// ── Safety: only allow patching files inside project root ────────────────────
function isSafePath(targetFile) {
  if (!targetFile) return false;
  const resolved = path.resolve(PROJECT_ROOT, targetFile);
  return (
    resolved.startsWith(PROJECT_ROOT) &&
    !resolved.includes('node_modules') &&
    !resolved.includes('.env') &&
    !resolved.includes('wwebjs_session') &&
    !resolved.includes('debugger')   // don't let AI patch itself
  );
}

// ── The core AI fix cycle ────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an expert Node.js debugger. You will receive:
1. An error log from a running Node.js/Express/WhatsApp automation app
2. The full source of the file most likely causing the error

Return ONLY a single JSON object with this exact structure (no markdown, no prose):
{
  "targetFile": "server.js",
  "explanation": "one sentence describing the bug and the fix",
  "fix": "THE COMPLETE CORRECTED FILE CONTENT as a single string"
}

Rules:
- The "fix" field must contain the ENTIRE corrected file, not a diff or partial snippet
- Make the minimal change necessary to fix the bug
- Do not remove any existing functionality
- Do not add new npm dependencies
- Do not modify .env, history.json, menu.json, or session files
- If you cannot safely determine a fix, return: {"targetFile": null, "explanation": "cannot determine safe fix", "fix": null}`;

/**
 * Main entry point called by watchdog.js (on crash) or errorCapture.js (on rejection).
 * @param {string} rawErrorLog  - raw stderr / error string
 * @param {number} retryCount   - which attempt this is (1-based)
 * @param {object} opts         - { restartAfter: bool }
 * @returns {Promise<boolean>}  - true if fix was applied successfully
 */
async function runDebugCycle(rawErrorLog, retryCount = 1, opts = { restartAfter: true }) {
  console.log(`\n[AutoDebugger] 🔧 Starting fix cycle (attempt ${retryCount})...`);
  broadcastDebugEvent({ type: 'debug_start', retryCount, timestamp: Date.now() });

  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const context = buildContext(rawErrorLog);

  const userMessage =
`ERROR LOG:
${context.errorLog}

FILE: server.js (${context.files['server.js'].fullContent.split('\n').length} lines)
\`\`\`javascript
${context.files['server.js'].fullContent}
\`\`\`

Node version: ${context.environment.nodeVersion}
Platform: ${context.environment.platform}
Fix attempt: #${retryCount}`;

  let parsed;
  try {
    console.log('[AutoDebugger] Calling GPT-4o for fix...');
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
      temperature: 0.1,
      max_tokens: 4096,
      response_format: { type: 'json_object' },
    });
    parsed = JSON.parse(completion.choices[0].message.content);
  } catch (err) {
    console.error('[AutoDebugger] OpenAI call failed:', err.message);
    broadcastDebugEvent({ type: 'debug_failed', reason: 'openai_error', error: err.message });
    return false;
  }

  if (!parsed.targetFile || !parsed.fix) {
    console.error('[AutoDebugger] AI could not produce a fix:', parsed.explanation);
    broadcastDebugEvent({ type: 'debug_failed', reason: 'no_fix', explanation: parsed.explanation });
    return false;
  }

  if (!isSafePath(parsed.targetFile)) {
    console.error('[AutoDebugger] Unsafe target path rejected:', parsed.targetFile);
    broadcastDebugEvent({ type: 'debug_failed', reason: 'unsafe_path', file: parsed.targetFile });
    return false;
  }

  // Syntax-check the fix before writing
  try {
    new vm.Script(parsed.fix);
  } catch (syntaxErr) {
    console.error('[AutoDebugger] Fix has syntax errors, not applying:', syntaxErr.message);
    broadcastDebugEvent({ type: 'debug_failed', reason: 'syntax_error', error: syntaxErr.message });
    return false;
  }

  // Backup original
  const targetPath = path.resolve(PROJECT_ROOT, parsed.targetFile);
  const backupPath = targetPath + `.bak.${Date.now()}`;
  try {
    fs.copyFileSync(targetPath, backupPath);
    console.log(`[AutoDebugger] Backup saved: ${path.basename(backupPath)}`);
  } catch (e) {
    console.warn('[AutoDebugger] Could not create backup:', e.message);
  }

  // Write the fix
  fs.writeFileSync(targetPath, parsed.fix, 'utf8');
  console.log(`[AutoDebugger] ✅ Fix applied to ${parsed.targetFile}: ${parsed.explanation}`);

  // Persist fix record to debugState.json
  try {
    const statePath = path.join(__dirname, 'debugState.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.fixes = state.fixes || [];
    state.fixes.push({
      timestamp: new Date().toISOString(),
      file: parsed.targetFile,
      explanation: parsed.explanation,
      attempt: retryCount,
    });
    state.lastUpdated = new Date().toISOString();
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch {}

  broadcastDebugEvent({
    type: 'debug_fixed',
    file: parsed.targetFile,
    explanation: parsed.explanation,
    retryCount,
    timestamp: Date.now(),
  });

  return true;
}

module.exports = { runDebugCycle, registerSSEClient, broadcastDebugEvent };
