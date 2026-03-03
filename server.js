require('dotenv').config();

// ── Auto-Debugger: load error capture hooks before anything else ─────────────
if (process.env.AUTO_DEBUG !== 'false') {
  require('./debugger/errorCapture');
}

const express = require('express');
const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
app.use(express.json());
// Serve static assets (css, js, images) but NOT index.html auto-redirect
app.use(express.static('public', { index: false }));

const PORT = process.env.PORT || 3000;
const MENU_PATH = path.join(__dirname, 'menu.json');
const HISTORY_PATH = path.join(__dirname, 'history.json');

// ── AI Providers ─────────────────────────────────────────────────────────────
// Claude (Anthropic) — primary
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

// OpenAI — fallback if Claude key not set
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

// ── WhatsApp (optional — only if ENABLE_WHATSAPP=true in .env) ───────────────
let whatsappReady = false;
let whatsappClient = null;

if (process.env.ENABLE_WHATSAPP === 'true') {
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const qrcode = require('qrcode-terminal');

  whatsappClient = new Client({
    authStrategy: new LocalAuth({ dataPath: './wwebjs_session' }),
    puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] }
  });

  whatsappClient.on('qr', (qr) => {
    console.log('\n📱 Scan this QR code with WhatsApp on your phone:\n');
    qrcode.generate(qr, { small: true });
  });

  whatsappClient.on('ready', () => {
    whatsappReady = true;
    console.log('✅ WhatsApp ready!\n');
  });

  whatsappClient.on('auth_failure', () => {
    console.error('❌ WhatsApp authentication failed. Delete ./wwebjs_session and restart.');
  });

  whatsappClient.on('disconnected', () => {
    whatsappReady = false;
    console.log('⚠️  WhatsApp disconnected. Reconnecting...');
    whatsappClient.initialize();
  });

  whatsappClient.initialize();
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function readJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return filePath === HISTORY_PATH ? [] : {};
  }
}

function writeJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function todayDate() {
  return new Date().toISOString().split('T')[0];
}

function buildSystemPrompt() {
  const menu = readJSON(MENU_PATH);
  const history = readJSON(HISTORY_PATH);

  const recentHistory = history.slice(-14);
  const historyText = recentHistory.length > 0
    ? recentHistory.map(h => `${h.date}: ${h.meals.join(', ')}`).join('\n')
    : 'None yet.';

  const menuText = Object.entries(menu)
    .map(([cat, items]) => `${cat}: ${items.join(', ')}`)
    .join('\n');

  return `You are a personal food assistant. When the user asks for today's meal plan, output ONLY a clean, copy-pasteable message they can forward directly to their cook — no greetings, no explanations, no AI-sounding language.

Available menu:
${menuText}

User's recent eating history (last 14 days):
${historyText}

Rules:
- Always pick meals from the menu above
- Avoid repeating meals from the last 3 days
- When giving a meal plan, output ONLY this exact format and nothing else:
Today's meals:
• Breakfast: [meal name]
• Dinner: [meal name]
• Snack: [meal name]
- If the user asks to change something (lighter, no meat, spicier, swap a meal), silently update and output the revised plan in the same format
- If the user asks a question, answer in one short plain sentence — no filler words
- Never say "Sure!", "Great!", "Of course!", "Certainly!" or any AI filler
- Today's date: ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}`;
}

// ── Routes ───────────────────────────────────────────────────────────────────

// Serve the chat UI at root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'chat.html'));
});

// Expose cook's phone to frontend (for wa.me link)
app.get('/config', (req, res) => {
  res.json({ cookPhone: process.env.COOK_PHONE || '' });
});

// Keep old UI accessible at /classic
app.get('/classic', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Return the full menu
app.get('/menu', (req, res) => {
  res.json(readJSON(MENU_PATH));
});

// ── NEW: Conversational chat endpoint ────────────────────────────────────────
app.post('/chat', async (req, res) => {
  const { messages = [], userMessage } = req.body;

  if (!userMessage) {
    return res.status(400).json({ success: false, error: 'No message provided.' });
  }

  try {
    const systemPrompt = buildSystemPrompt();
    let reply;

    if (anthropic) {
      // ── Claude (Anthropic) ──────────────────────────────────────────────
      const response = await anthropic.messages.create({
        model: 'claude-opus-4-6',
        max_tokens: 300,
        system: systemPrompt,
        messages: [
          ...messages,
          { role: 'user', content: userMessage }
        ]
      });
      reply = response.content[0].text.trim();
    } else if (openai) {
      // ── OpenAI (fallback) ───────────────────────────────────────────────
      const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
          { role: 'user', content: userMessage }
        ],
        temperature: 0.7,
        max_tokens: 300
      });
      reply = completion.choices[0].message.content.trim();
    } else {
      return res.status(500).json({ success: false, error: 'No AI provider configured. Add ANTHROPIC_API_KEY or OPENAI_API_KEY to .env' });
    }

    // Auto-save to history if the reply contains a full meal plan
    const hasPlan = reply.includes('🌅') && reply.includes('🌙') && reply.includes('🍎');
    if (hasPlan) {
      try {
        const breakfastMatch = reply.match(/🌅\s*Breakfast:\s*(.+)/i);
        const dinnerMatch    = reply.match(/🌙\s*Dinner:\s*(.+)/i);
        const snackMatch     = reply.match(/🍎\s*Snack:\s*(.+)/i);

        if (breakfastMatch && dinnerMatch && snackMatch) {
          const meals = [
            breakfastMatch[1].trim(),
            dinnerMatch[1].trim(),
            snackMatch[1].trim()
          ];
          const history = readJSON(HISTORY_PATH);
          const today = todayDate();
          const filtered = history.filter(h => h.date !== today);
          filtered.push({ date: today, meals });
          writeJSON(HISTORY_PATH, filtered);
        }
      } catch (e) {
        // Non-fatal: don't block the response if history save fails
      }
    }

    res.json({ success: true, reply });
  } catch (err) {
    console.error('Chat error:', err.message);
    res.status(500).json({ success: false, error: 'AI is unavailable right now. Please try again.' });
  }
});

// ── WhatsApp send (only if enabled) ─────────────────────────────────────────
app.post('/send', async (req, res) => {
  if (!whatsappReady || !whatsappClient) {
    return res.status(503).json({ success: false, error: 'WhatsApp is not enabled. Use the chat to get your meal plan and copy it manually.' });
  }

  const { meals } = req.body;
  if (!meals || meals.length === 0) {
    return res.status(400).json({ success: false, error: 'No meals provided.' });
  }

  const COOK_PHONE = process.env.COOK_PHONE;
  if (!COOK_PHONE) {
    return res.status(500).json({ success: false, error: 'COOK_PHONE not set in .env file.' });
  }

  const bulletList = meals.map(m => `• ${m.name} (${m.category})`).join('\n');
  const message = `Good morning! Here's what I'd like today:\n\n${bulletList}`;

  try {
    const chatId = COOK_PHONE.replace(/\D/g, '') + '@c.us';
    await whatsappClient.sendMessage(chatId, message);
    console.log(`📨 Sent to cook (${COOK_PHONE}):`, meals.map(m => m.name).join(', '));
    res.json({ success: true, message });
  } catch (err) {
    console.error('WhatsApp send error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to send WhatsApp message: ' + err.message });
  }
});

// ── Auto-Debugger: SSE stream for real-time fix notifications ────────────────
app.get('/debug-events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); }
  }, 25000);

  if (process.env.AUTO_DEBUG !== 'false') {
    const { registerSSEClient } = require('./debugger/aiPatcher');
    registerSSEClient(res);
  }

  req.on('close', () => clearInterval(heartbeat));
});

// ── Auto-Debugger: receive frontend errors ───────────────────────────────────
app.post('/report-error', (req, res) => {
  const { message, stack, url, type } = req.body || {};
  if (!message) return res.json({ received: false });

  const errorContext = `[FRONTEND ${type || 'error'}]\nMessage: ${message}\nURL: ${url || 'unknown'}\nStack: ${stack || 'none'}`;
  console.error('[AutoDebugger] Frontend error reported:', message);
  res.json({ received: true });

  if (process.env.AUTO_DEBUG !== 'false') {
    const { runDebugCycle } = require('./debugger/aiPatcher');
    runDebugCycle(errorContext, 1, { restartAfter: false }).catch(() => {});
  }
});

// ── Auto-Debugger: Express error middleware (must be last) ───────────────────
if (process.env.AUTO_DEBUG !== 'false') {
  const { expressErrorHandler } = require('./debugger/errorCapture');
  app.use(expressErrorHandler);
}

// ── Start server ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🍽️  Daily Food Agent`);
  console.log(`🌐 Open: http://localhost:${PORT}`);
  if (process.env.ENABLE_WHATSAPP !== 'true') {
    console.log(`💬 Chat mode active — WhatsApp disabled`);
  }
  console.log('');
});
