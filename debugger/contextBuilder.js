const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.join(__dirname, '..');

/**
 * Parses a stack trace string to find the first line number referencing server.js
 */
function extractErrorLine(stackOrLog) {
  const match = stackOrLog.match(/server\.js:(\d+)/);
  return match ? parseInt(match[1]) : null;
}

/**
 * Given file content and an error line number, returns the ±25 lines around it
 * with line numbers prefixed for the LLM context.
 */
function extractSnippet(fileContent, errorLine) {
  if (!errorLine) return null;
  const lines = fileContent.split('\n');
  const start = Math.max(0, errorLine - 25);
  const end = Math.min(lines.length, errorLine + 25);
  return lines
    .slice(start, end)
    .map((l, i) => `${start + i + 1}: ${l}`)
    .join('\n');
}

/**
 * Builds a full error context object to pass to the AI patcher.
 * @param {string} rawErrorLog - The raw stderr/stdout from the crashed server
 * @returns {object} context
 */
function buildContext(rawErrorLog) {
  const serverPath = path.join(PROJECT_ROOT, 'server.js');

  let serverCode = '';
  try {
    serverCode = fs.readFileSync(serverPath, 'utf8');
  } catch (e) {
    serverCode = '// Could not read server.js: ' + e.message;
  }

  const errorLine = extractErrorLine(rawErrorLog);
  const snippet = extractSnippet(serverCode, errorLine);

  return {
    errorLog: rawErrorLog,
    files: {
      'server.js': {
        path: serverPath,
        fullContent: serverCode,
        relevantSnippet: snippet || serverCode, // fallback to full file if no line found
        errorLine,
      }
    },
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      timestamp: new Date().toISOString(),
    }
  };
}

module.exports = { buildContext };
