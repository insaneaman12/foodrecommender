/**
 * errorCapture.js
 * Hooks into Node.js process events and Express to capture non-crash errors
 * and trigger the AI fix cycle. Must be required at the top of server.js.
 */

let pendingFix = false; // debounce — only one AI fix at a time

// Handle unhandled promise rejections (non-fatal: don't crash the process)
process.on('unhandledRejection', async (reason) => {
  const msg = reason instanceof Error ? reason.stack : String(reason);
  console.error('[AutoDebugger] Unhandled rejection:', msg);

  if (pendingFix) return; // don't pile up fix requests
  pendingFix = true;

  try {
    const { runDebugCycle } = require('./aiPatcher');
    await runDebugCycle(msg, 1, { restartAfter: false });
  } catch (e) {
    console.error('[AutoDebugger] Error during fix cycle:', e.message);
  } finally {
    pendingFix = false;
  }
});

// Handle uncaught exceptions — re-throw so the watchdog's exit handler fires
// and captures the full log context before deciding to apply a fix + restart.
process.on('uncaughtException', (err) => {
  console.error('[AutoDebugger] Uncaught exception:', err.stack || err.message);
  // Don't try to fix here — the process is in an unclean state.
  // Watchdog will catch the non-zero exit and run the fix cycle.
  process.exit(1);
});

/**
 * Express error-handling middleware.
 * Add as the LAST app.use() in server.js after all routes.
 */
function expressErrorHandler(err, req, res, next) {
  const errContext = `[Express Error] ${req.method} ${req.path}\n${err.stack || err.message}`;
  console.error('[AutoDebugger] Express route error:', errContext);

  // Send error response to client
  if (!res.headersSent) {
    res.status(500).json({ success: false, error: err.message || 'Internal server error' });
  }

  // Queue a non-fatal fix attempt (route errors don't crash the server)
  if (!pendingFix) {
    pendingFix = true;
    const { runDebugCycle } = require('./aiPatcher');
    runDebugCycle(errContext, 1, { restartAfter: false })
      .catch((e) => console.error('[AutoDebugger] Fix cycle error:', e.message))
      .finally(() => { pendingFix = false; });
  }
}

module.exports = { expressErrorHandler };
