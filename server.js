import express from 'express';
import cors from 'cors';
import { makeWASocket, useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import qrcodeTerminal from 'qrcode-terminal';
import pino from 'pino';
import fs from 'fs';
import path from 'path';

const app = express();
app.use(cors());
app.use(express.json());

// Quiet Chrome DevTools probes & favicon 404s
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.get('/.well-known/*', (req, res) => res.status(204).end());

const PORT = process.env.PORT || 3001;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

// Storage for active WhatsApp sockets & QR data per branch
const sessions = new Map(); // branchId -> WASocket
const qrStore = new Map();  // branchId -> { qrString, qrDataUrl, status }
const serverLogs = [];       // In-memory log buffer

function addLog(level, message) {
  const logEntry = `[${new Date().toLocaleTimeString()}] [${level.toUpperCase()}] ${message}`;
  console.log(logEntry);
  serverLogs.unshift(logEntry);
  if (serverLogs.length > 100) serverLogs.pop();
}

function ensureDirectoryExists(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

// -------------------------------------------------------------
// Baileys Session Management
// -------------------------------------------------------------
async function startBranchSession(branchId) {
  const sessionDir = path.join('./sessions', `branch_${branchId}`);
  ensureDirectoryExists(sessionDir);

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

  qrStore.set(branchId, { status: 'connecting', qrDataUrl: null });

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      addLog('info', `[Branch ${branchId}] New QR Code generated.`);
      qrcodeTerminal.generate(qr, { small: true });

      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(qr)}`;
      qrStore.set(branchId, { status: 'qr_ready', qrDataUrl: qrUrl, qrRaw: qr });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      addLog('warn', `[Branch ${branchId}] Connection closed (Reason code: ${statusCode}). Reconnecting: ${shouldReconnect}`);

      sessions.delete(branchId);
      qrStore.set(branchId, { status: shouldReconnect ? 'reconnecting' : 'logged_out', qrDataUrl: null });

      if (shouldReconnect) {
        setTimeout(() => startBranchSession(branchId), 3000);
      }
    } else if (connection === 'open') {
      addLog('success', `[Branch ${branchId}] ✅ WhatsApp Connected & Ready!`);
      sessions.set(branchId, sock);
      qrStore.set(branchId, { status: 'connected', qrDataUrl: null });
    }
  });

  // -------------------------------------------------------------
  // 2-Way Interactive Bot Listener
  // -------------------------------------------------------------
  sock.ev.on('messages.upsert', async (m) => {
    try {
      if (m.type !== 'notify') return;

      for (const msg of m.messages) {
        if (!msg.key.fromMe && msg.message) {
          const senderJid = msg.key.remoteJid || '';

          // PRIVACY FILTER: Ignore Group Chats (@g.us), Broadcasts, Channels, and Status Updates
          if (senderJid.endsWith('@g.us') || senderJid.endsWith('@broadcast') || senderJid.endsWith('@newsletter') || senderJid === 'status@broadcast') {
            continue; // Skip group and status messages silently
          }

          const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
          const senderPhone = senderJid ? senderJid.replace(/[^0-9]/g, '') : '';
          const lowerText = text.toLowerCase();

          if (!text || !senderPhone) continue;

          // Log ALL 1-on-1 inbound messages
          addLog('info', `[Bot ${branchId}] Inbound message from ${senderPhone}: "${text}"`);

          const branches = await fetchSupabaseBranches();
          const branchInfo = branches.find(b => b.id === branchId) || {};
          const managerPhone = (branchInfo.phone || '').replace(/[^0-9]/g, '');
          const isFromManager = managerPhone && senderPhone.includes(managerPhone);

          const supabaseUrl = process.env.SUPABASE_URL || 'https://xykoedllapxslyxbvbsd.supabase.co';
          const supabaseKey = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5a29lZGxsYXB4c2x5eGJ2YnNkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUzMzI4MDcsImV4cCI6MjEwMDkwODgwN30.slusGtTHh2z__OFaOjXt_Yf9JaAlLS83Jc0FgFmF_ro';

          // CLIENT REPLY: "YES", "ACCEPT", "NO", "CANCEL"
          if (lowerText === 'yes' || lowerText === 'accept') {
            // Find latest pending/rescheduled appointment for this client
            const res = await fetch(`${supabaseUrl}/rest/v1/Appointment?clientPhone=eq.%2B${senderPhone}&order=createdAt.desc&limit=1`, {
              headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}` }
            });
            const apps = await res.json();
            if (apps && apps.length > 0) {
              const appt = apps[0];
              // Update status to CONFIRMED
              await fetch(`${supabaseUrl}/rest/v1/Appointment?id=eq.${appt.id}`, {
                method: 'PATCH',
                headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'CONFIRMED' })
              });

              await sock.sendMessage(senderJid, {
                text: `🎉 Thank you, ${appt.clientName || 'Client'}! Your appointment for *${appt.serviceName}* is now **CONFIRMED** for *${appt.date} ${appt.time || ''}*.\n\nFor any questions, feel free to call our manager at ${branchInfo.phone || 'our salon'}.`
              });
              addLog('success', `[Bot] Client ${senderPhone} accepted rescheduled appointment.`);
            }
          } else if (lowerText === 'no' || lowerText === 'cancel') {
            const res = await fetch(`${supabaseUrl}/rest/v1/Appointment?clientPhone=eq.%2B${senderPhone}&order=createdAt.desc&limit=1`, {
              headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}` }
            });
            const apps = await res.json();
            if (apps && apps.length > 0) {
              const appt = apps[0];
              await fetch(`${supabaseUrl}/rest/v1/Appointment?id=eq.${appt.id}`, {
                method: 'PATCH',
                headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'CANCELLED' })
              });

              await sock.sendMessage(senderJid, {
                text: `Your appointment request has been cancelled. Feel free to rebook anytime or call us at ${branchInfo.phone || 'our salon'}.`
              });
              addLog('info', `[Bot] Client ${senderPhone} cancelled appointment.`);
            }
          } else {
            // WHATSAPP REVIEW CAPTURE (VOICE NOTE OR TEXT MESSAGE)
            const isAudio = Boolean(msg.message?.audioMessage);
            const reviewText = text || (isAudio ? '🎙️ WhatsApp Voice Review Note' : '');

            if (reviewText || isAudio) {
              addLog('info', `[Review Bot ${branchId}] Processing WhatsApp ${isAudio ? 'Voice' : 'Text'} review from ${senderPhone}`);

              // Analyze sentiment & rating
              let derivedRating = 5;
              let sentiment = 'POSITIVE';
              const cleanTxt = reviewText.toLowerCase();

              if (cleanTxt.includes('bad') || cleanTxt.includes('worst') || cleanTxt.includes('terrible') || cleanTxt.includes('poor') || cleanTxt.includes('dissatisfied')) {
                derivedRating = 1;
                sentiment = 'NEGATIVE';
              } else if (cleanTxt.includes('okay') || cleanTxt.includes('average') || cleanTxt.includes('fine') || cleanTxt.includes('normal')) {
                derivedRating = 3;
                sentiment = 'NEUTRAL';
              } else if (cleanTxt.includes('good') || cleanTxt.includes('nice') || cleanTxt.includes('happy')) {
                derivedRating = 4;
                sentiment = 'POSITIVE';
              }

              // Fetch client name from Client table if available
              let clientName = 'WhatsApp Client';
              try {
                const clientRes = await fetch(`${supabaseUrl}/rest/v1/Client?phone=like.*${senderPhone.slice(-10)}*&limit=1`, {
                  headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}` }
                });
                const clients = await clientRes.json();
                if (clients && clients.length > 0) clientName = clients[0].name;
              } catch {}

              const reviewPayload = {
                id: `rev-wa-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
                clientName: clientName,
                clientPhone: `+${senderPhone}`,
                branchId: branchId,
                branch: branchId === 'blr' ? 'Bengaluru' : branchId === 'klb' ? 'Kalaburagi' : 'Belgaum',
                transcript: isAudio ? `[WhatsApp Voice Note]: "${reviewText || 'Audio Feedback Recorded'}"` : reviewText,
                derivedRating: derivedRating,
                sentiment: sentiment,
                tags: ['WhatsApp', isAudio ? 'Voice Note' : 'Text Feedback'],
                status: 'PUBLISHED',
                source: isAudio ? 'whatsapp_voice' : 'whatsapp_text',
                createdAt: new Date().toISOString()
              };

              // Save to Supabase ClientReview table
              await fetch(`${supabaseUrl}/rest/v1/ClientReview`, {
                method: 'POST',
                headers: {
                  'apikey': supabaseKey,
                  'Authorization': `Bearer ${supabaseKey}`,
                  'Content-Type': 'application/json',
                  'Prefer': 'return=minimal'
                },
                body: JSON.stringify(reviewPayload)
              }).catch(err => addLog('error', `Failed to save WhatsApp review to Supabase: ${err.message}`));

              // Send Thank-You Confirmation back to client
              const thankYouText = `🌟 Thank you for your review, ${clientName}! We've recorded your ${derivedRating}-star feedback for Christalin Mirrors (${reviewPayload.branch}). We look forward to serving you again soon! ✨`;
              await sock.sendMessage(senderJid, { text: thankYouText });
              addLog('success', `[Review Bot] Saved ${isAudio ? 'Voice' : 'Text'} review from ${senderPhone} (${derivedRating} Stars).`);
            }
          }
        }
      }
    } catch (err) {
      addLog('error', `[Bot Error]: ${err.message}`);
    }
  });

  return sock;
}

// Auto-load existing sessions on server boot
function autoLoadExistingSessions() {
  const sessionsDir = './sessions';
  if (fs.existsSync(sessionsDir)) {
    const folders = fs.readdirSync(sessionsDir);
    for (const folder of folders) {
      if (folder.startsWith('branch_')) {
        const branchId = folder.replace('branch_', '');
        addLog('info', `Auto-restoring session for branch: ${branchId}`);
        startBranchSession(branchId);
      }
    }
  }
}
autoLoadExistingSessions();

// -------------------------------------------------------------
// 1. Health & Keep-Alive Endpoint (For Render & UptimeRobot)
// -------------------------------------------------------------
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: `${Math.floor(process.uptime())}s`,
    activeSessions: Array.from(sessions.keys()),
    timestamp: new Date().toISOString()
  });
});

// -------------------------------------------------------------
// 2. Developer & Branch API Endpoints
// -------------------------------------------------------------
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  if (password === ADMIN_PASSWORD) {
    return res.json({ success: true, token: ADMIN_PASSWORD });
  }
  return res.status(401).json({ error: 'Invalid developer password' });
});

async function fetchSupabaseBranches() {
  const supabaseUrl = process.env.SUPABASE_URL || 'https://xykoedllapxslyxbvbsd.supabase.co';
  const supabaseKey = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5a29lZGxsYXB4c2x5eGJ2YnNkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUzMzI4MDcsImV4cCI6MjEwMDkwODgwN30.slusGtTHh2z__OFaOjXt_Yf9JaAlLS83Jc0FgFmF_ro';

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/Branch?select=id,name,phone`, {
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`
      }
    });
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      return data;
    }
  } catch (e) {
    addLog('error', `Failed to fetch dynamic branches from Supabase: ${e.message}`);
  }

  return [
    { id: 'branch_blr', name: 'CM — Bengaluru', phone: '+91 72042 36981' },
    { id: 'branch_klb', name: 'CM — Kalaburagi', phone: '+91 XXXXX XXXXX' }
  ];
}

app.get('/api/admin/status', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader !== `Bearer ${ADMIN_PASSWORD}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const branches = await fetchSupabaseBranches();

  const statusList = branches.map(b => {
    const isConnected = sessions.has(b.id);
    const store = qrStore.get(b.id) || { status: 'offline', qrDataUrl: null };
    return {
      ...b,
      status: isConnected ? 'connected' : store.status,
      qrDataUrl: store.qrDataUrl,
    };
  });

  return res.json({
    uptime: Math.floor(process.uptime()),
    branches: statusList,
    logs: serverLogs.slice(0, 50)
  });
});

app.post('/api/branch/connect', async (req, res) => {
  const { branch_id } = req.body;
  if (!branch_id) return res.status(400).json({ error: 'branch_id is required' });

  if (sessions.has(branch_id)) {
    return res.json({ status: 'connected', message: `Branch ${branch_id} is already connected.` });
  }

  await startBranchSession(branch_id);
  return res.json({ status: 'initiating', message: `Session starting. Check QR code on UI or terminal.` });
});

app.post('/api/branch/disconnect', async (req, res) => {
  const { branch_id } = req.body;
  if (!branch_id) return res.status(400).json({ error: 'branch_id is required' });

  try {
    const sock = sessions.get(branch_id);
    if (sock) {
      try {
        await sock.logout();
      } catch (e) {
        sock.end(undefined);
      }
      sessions.delete(branch_id);
    }

    const sessionDir = path.join('./sessions', `branch_${branch_id}`);
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }

    qrStore.set(branch_id, { status: 'offline', qrDataUrl: null });
    addLog('warn', `[Branch ${branch_id}] Disconnected & session cleared.`);

    return res.json({ success: true, message: `Branch ${branch_id} disconnected & reset.` });
  } catch (err) {
    addLog('error', `Failed to disconnect branch ${branch_id}: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

app.get('/qr/:branchId', (req, res) => {
  const { branchId } = req.params;
  const store = qrStore.get(branchId);

  if (!store || !store.qrDataUrl) {
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>WhatsApp QR - ${branchId}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family:sans-serif; background:#0f172a; color:#fff; text-align:center; padding:50px 20px;">
          <h2>Branch ${branchId}</h2>
          <p>Status: <strong>${store ? store.status : 'Offline / Not Started'}</strong></p>
          <p>If QR is not showing, click below to trigger QR generation:</p>
          <button onclick="fetch('/api/branch/connect', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branch_id:'${branchId}'})}).then(()=>location.reload())" style="padding:10px 20px; font-size:16px; border-radius:8px; border:none; background:#3b82f6; color:#fff; cursor:pointer;">Generate QR</button>
          <script>setTimeout(() => location.reload(), 5000);</script>
        </body>
      </html>
    `);
  }

  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Scan WhatsApp QR - ${branchId}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0b0f19; color: #f8fafc; text-align: center; padding: 40px 20px; }
          .card { background: #1e293b; max-width: 400px; margin: 0 auto; padding: 30px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
          img { width: 250px; height: 250px; border-radius: 12px; border: 4px solid #38bdf8; background: #fff; padding: 10px; }
          .badge { display: inline-block; padding: 6px 12px; border-radius: 20px; font-size: 14px; background: #0284c7; color: #fff; margin-bottom: 15px; }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="badge">Branch: ${branchId}</div>
          <h2>Link WhatsApp Phone</h2>
          <p style="color: #94a3b8; font-size: 14px;">Open WhatsApp on mobile phone &rarr; Linked Devices &rarr; Scan QR Code below:</p>
          <img src="${store.qrDataUrl}" alt="WhatsApp QR Code" />
          <p style="font-size: 12px; color: #64748b; margin-top: 20px;">Page auto-refreshes every 5 seconds until connected.</p>
        </div>
        <script>
          setInterval(() => {
            fetch('/api/admin/status').then(r => r.json()).then(data => {
              const b = data.branches?.find(x => x.id === '${branchId}');
              if (b && b.status === 'connected') {
                document.body.innerHTML = '<div class="card"><h1 style="color:#4ade80;">✅ Connected!</h1><p>WhatsApp is ready for branch ${branchId}</p></div>';
              } else {
                location.reload();
              }
            }).catch(() => location.reload());
          }, 4000);
        </script>
      </body>
    </html>
  `);
});

function toWhatsAppJid(phone) {
  let cleaned = String(phone || '').replace(/[^0-9]/g, '');
  if (cleaned.length === 10) {
    cleaned = '91' + cleaned; // Auto-prepend Indian country code 91 for 10-digit numbers
  }
  return `${cleaned}@s.whatsapp.net`;
}

// -------------------------------------------------------------
// 3. Send Direct WhatsApp Message
// -------------------------------------------------------------
app.post('/api/send-message', async (req, res) => {
  const { branch_id, phone_number, message } = req.body;

  if (!branch_id || !phone_number || !message) {
    return res.status(400).json({ error: 'branch_id, phone_number, and message are required' });
  }

  const sock = sessions.get(branch_id);
  if (!sock) {
    return res.status(404).json({ error: `No active WhatsApp session found for branch: ${branch_id}` });
  }

  try {
    const jid = toWhatsAppJid(phone_number);

    await sock.sendMessage(jid, { text: message });

    addLog('info', `[Branch ${branch_id}] 📤 Message sent to ${phone_number}`);
    return res.json({ success: true, to: phone_number, branch_id });
  } catch (err) {
    addLog('error', `[Branch ${branch_id}] ❌ Failed to send message: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 4. Supabase Database Webhook Endpoint (Receptionist & Confirmation Workflow)
// -------------------------------------------------------------
app.post('/api/supabase-webhook', async (req, res) => {
  try {
    const { type, record, old_record } = req.body;
    if (!record) return res.status(400).json({ error: 'Invalid webhook payload' });

    const { branchId, clientName, clientPhone, serviceName, date, time, status } = record;
    const oldStatus = old_record ? old_record.status : null;

    if (!branchId || !clientPhone) {
      return res.status(400).json({ error: 'Missing branchId or clientPhone in record' });
    }

    const sock = sessions.get(branchId);
    if (!sock) {
      addLog('warn', `[Webhook] Session for branch ${branchId} is offline.`);
      return res.status(400).json({ error: `Branch ${branchId} session is offline.` });
    }

    const formattedDate = date ? `${date} ${time || ''}`.trim() : 'scheduled date';
    const clientJid = toWhatsAppJid(clientPhone);

    // Fetch branch phone to alert manager/receptionist
    const branches = await fetchSupabaseBranches();
    const branchInfo = branches.find(b => b.id === branchId) || {};
    const receptionistPhone = branchInfo.phone;

    // SCENARIO 1: NEW BOOKING REQUEST (INSERT)
    if (type === 'INSERT') {
      // 1A. Alert Receptionist / Branch Manager
      if (receptionistPhone && receptionistPhone !== '+91 XXXXX XXXXX') {
        const receptionistJid = toWhatsAppJid(receptionistPhone);
        const adminAlertMsg = 
          `🚨 *NEW APPOINTMENT REQUEST!*\n\n` +
          `👤 *Client:* ${clientName || 'Guest'}\n` +
          `📞 *Phone:* ${clientPhone}\n` +
          `💇 *Service:* ${serviceName || 'Service'}\n` +
          `📅 *Requested Date:* ${formattedDate}\n\n` +
          `👉 Please log into Admin Dashboard to Confirm or Reschedule.`;

        await sock.sendMessage(receptionistJid, { text: adminAlertMsg });
        addLog('info', `[Webhook] 📲 Alerted Receptionist at ${receptionistPhone} of new booking request.`);
      }

      // 1B. Send Initial Acknowledgment to Client
      const clientAckMsg = 
        `Hi ${clientName || 'Valued Client'}! 📩 We have received your appointment request for *${serviceName || 'our service'}* on *${formattedDate}*.\n\n` +
        `Our branch receptionist is reviewing your booking and will send your final confirmation shortly!`;

      await sock.sendMessage(clientJid, { text: clientAckMsg });
      addLog('success', `[Webhook] 📲 Sent booking acknowledgment to Client ${clientPhone}`);

      return res.json({ success: true, event: 'INSERT_PENDING', recipient: clientPhone });
    }

    // SCENARIO 2: RECEPTIONIST CONFIRMED BOOKING (UPDATE -> CONFIRMED)
    if (type === 'UPDATE' && status === 'CONFIRMED' && oldStatus !== 'CONFIRMED') {
      const confirmMsg = 
        `Hi ${clientName || 'Valued Client'}! 🎉 Your appointment for *${serviceName || 'our service'}* at ${branchInfo.name || 'Christalin Mirrors'} is **CONFIRMED** for *${formattedDate}*.\n\n` +
        `We look forward to welcoming you!`;

      await sock.sendMessage(clientJid, { text: confirmMsg });
      addLog('success', `[Webhook] 📲 Sent CONFIRMED notification to Client ${clientPhone}`);
      return res.json({ success: true, event: 'UPDATE_CONFIRMED', recipient: clientPhone });
    }

    // SCENARIO 3: RECEPTIONIST RESCHEDULED BOOKING (UPDATE -> DATE/TIME CHANGED)
    if (type === 'UPDATE' && old_record && (date !== old_record.date || time !== old_record.time)) {
      const rescheduleMsg = 
        `Hi ${clientName || 'Valued Client'}! 🗓️ Your appointment for *${serviceName || 'our service'}* has been **RESCHEDULED** to *${formattedDate}*.\n\n` +
        `If this time doesn't work, please reply or call us directly.`;

      await sock.sendMessage(clientJid, { text: rescheduleMsg });
      addLog('success', `[Webhook] 📲 Sent RESCHEDULED notification to Client ${clientPhone}`);
      return res.json({ success: true, event: 'UPDATE_RESCHEDULED', recipient: clientPhone });
    }

    // SCENARIO 4: CANCELLED APPOINTMENT (UPDATE -> CANCELLED)
    if (type === 'UPDATE' && (status === 'CANCELLED' || status === 'cancelled')) {
      const cancelMsg = `Hi ${clientName || 'Valued Client'}, your appointment for ${serviceName || 'our service'} has been cancelled.`;
      await sock.sendMessage(clientJid, { text: cancelMsg });
      addLog('success', `[Webhook] 📲 Sent CANCELLED notification to Client ${clientPhone}`);
      return res.json({ success: true, event: 'UPDATE_CANCELLED', recipient: clientPhone });
    }

    return res.json({ status: 'ignored', message: 'Event did not trigger a status change.' });
  } catch (err) {
    addLog('error', `[Webhook Error]: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// POST /send-review-request — Automated Post-Service WhatsApp Feedback Prompt
// -------------------------------------------------------------
app.post('/send-review-request', async (req, res) => {
  try {
    const { phone, clientName, branch, services } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'Client phone number is required' });

    let branchId = 'blr';
    const cleanBranch = (branch || '').toLowerCase();
    if (cleanBranch.includes('kalaburagi') || cleanBranch.includes('klb')) branchId = 'klb';
    else if (cleanBranch.includes('belgaum') || cleanBranch.includes('bgm')) branchId = 'bgm';

    const sock = sessions.get(branchId);
    if (!sock) {
      addLog('warn', `[Review Request] WhatsApp session for branch ${branchId} is offline.`);
      return res.status(400).json({ error: `WhatsApp session for ${branchId} is offline.` });
    }

    const clientJid = toWhatsAppJid(phone);
    const serviceText = services ? ` for *${services}*` : '';

    const reviewPrompt = 
      `✨ *Thank you for visiting Christalin Mirrors (${branch || 'Salon'}) today!* 🌟\n\n` +
      `We hope you loved your experience${serviceText}! Please reply directly to this WhatsApp message with a short **VOICE NOTE** 🎙️ or **TEXT MESSAGE** 💬 sharing your review.\n\n` +
      `Your feedback helps us serve you even better! ✨`;

    await sock.sendMessage(clientJid, { text: reviewPrompt });
    addLog('success', `[Review Request] 📲 Sent post-service review prompt to ${phone} via ${branchId}`);

    return res.json({ success: true, recipient: phone, branch: branchId });
  } catch (err) {
    addLog('error', `[Review Request Error]: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 5. Developer Web UI Dashboard (/ui)
// -------------------------------------------------------------
app.get('/ui', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>WhatsApp Gateway - Developer Dashboard</title>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: 'Inter', sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; line-height: 1.5; }
        .container { max-width: 1100px; margin: 0 auto; }
        header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 20px; border-bottom: 1px solid #334155; margin-bottom: 30px; }
        h1 { font-size: 24px; color: #38bdf8; display: flex; align-items: center; gap: 10px; }
        .badge { padding: 4px 10px; border-radius: 12px; font-size: 12px; font-weight: 600; text-transform: uppercase; }
        .badge-green { background: #059669; color: #fff; }
        .badge-yellow { background: #d97706; color: #fff; }
        .badge-red { background: #dc2626; color: #fff; }
        
        .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; margin-bottom: 30px; }
        .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 4px 12px rgba(0,0,0,0.3); }
        .card h3 { font-size: 18px; margin-bottom: 12px; color: #e2e8f0; display: flex; justify-content: space-between; align-items: center; }
        .card p { color: #94a3b8; font-size: 14px; margin-bottom: 16px; }
        
        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 16px; font-size: 14px; font-weight: 600; border-radius: 8px; border: none; cursor: pointer; transition: 0.2s ease; text-decoration: none; }
        .btn-primary { background: #0284c7; color: white; }
        .btn-primary:hover { background: #0369a1; }
        .btn-secondary { background: #334155; color: #f8fafc; }
        .btn-secondary:hover { background: #475569; }
        
        .qr-container { text-align: center; margin: 15px 0; padding: 15px; background: #0f172a; border-radius: 10px; }
        .qr-container img { width: 200px; height: 200px; border-radius: 8px; background: white; padding: 8px; }

        .logs-box { background: #090d16; border: 1px solid #1e293b; border-radius: 8px; padding: 15px; font-family: monospace; font-size: 13px; max-height: 250px; overflow-y: auto; color: #38bdf8; white-space: pre-wrap; }
        
        /* Modal Login Overlay */
        #auth-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.95); display: flex; align-items: center; justify-content: center; z-index: 1000; }
        .auth-card { background: #1e293b; padding: 35px; border-radius: 16px; border: 1px solid #334155; width: 100%; max-width: 380px; text-align: center; }
        .auth-card input { width: 100%; padding: 12px; margin: 15px 0; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: white; font-size: 16px; }
      </style>
    </head>
    <body>
      <div id="auth-overlay">
        <div class="auth-card">
          <h2>🔒 Developer Login</h2>
          <p style="color:#94a3b8; font-size:14px; margin-top:5px;">Enter admin password to access Gateway UI</p>
          <input type="password" id="pass-input" placeholder="Password (default: admin123)" />
          <button class="btn btn-primary" style="width:100%" onclick="login()">Access Dashboard</button>
          <p id="login-error" style="color:#f87171; font-size:13px; margin-top:10px; display:none;"></p>
        </div>
      </div>

      <div class="container">
        <header>
          <h1>📲 WhatsApp Gateway <span>Developer Dashboard</span></h1>
          <div style="display:flex; gap:10px; align-items:center;">
            <span id="server-uptime" style="font-size:13px; color:#94a3b8;">Uptime: 0s</span>
            <button class="btn btn-secondary" onclick="logout()">Logout</button>
          </div>
        </header>

        <h2 style="font-size:18px; margin-bottom:15px; color:#cbd5e1;">Branch WhatsApp Sockets</h2>
        <div id="branches-grid" class="grid">
          <!-- Dynamically populated -->
        </div>

        <h2 style="font-size:18px; margin-bottom:15px; color:#cbd5e1;">Live System Logs</h2>
        <div id="logs" class="logs-box">Initializing logs...</div>
      </div>

      <script>
        let authToken = localStorage.getItem('gw_token');
        if (authToken) document.getElementById('auth-overlay').style.display = 'none';

        async function login() {
          const pass = document.getElementById('pass-input').value;
          const res = await fetch('/api/admin/login', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({password: pass})
          });
          const data = await res.json();
          if (data.success) {
            authToken = data.token;
            localStorage.setItem('gw_token', authToken);
            document.getElementById('auth-overlay').style.display = 'none';
            fetchDashboard();
          } else {
            const err = document.getElementById('login-error');
            err.innerText = data.error || 'Login failed';
            err.style.display = 'block';
          }
        }

        function logout() {
          localStorage.removeItem('gw_token');
          location.reload();
        }

        async function fetchDashboard() {
          if (!authToken) return;
          try {
            const res = await fetch('/api/admin/status', {
              headers: { 'Authorization': 'Bearer ' + authToken }
            });
            if (res.status === 401) return logout();
            const data = await res.json();

            document.getElementById('server-uptime').innerText = 'Uptime: ' + data.uptime + 's';
            renderBranches(data.branches);
            document.getElementById('logs').innerText = data.logs.join('\\n');
          } catch (e) { console.error(e); }
        }

        function renderBranches(branches) {
          const grid = document.getElementById('branches-grid');
          grid.innerHTML = branches.map(b => {
            let statusBadge = '<span class="badge badge-red">Offline</span>';
            if (b.status === 'connected') statusBadge = '<span class="badge badge-green">Connected 🟢</span>';
            else if (b.status === 'qr_ready') statusBadge = '<span class="badge badge-yellow">Awaiting QR Scan 🟡</span>';

            let qrSection = '';
            if (b.qrDataUrl) {
              qrSection = \`
                <div class="qr-container">
                  <p style="font-size:12px; color:#38bdf8; margin-bottom:8px;">Scan with WhatsApp Mobile App:</p>
                  <img src="\${b.qrDataUrl}" alt="QR Code" />
                </div>
              \`;
            }

            return \`
              <div class="card">
                <h3>\${b.name} \${statusBadge}</h3>
                <p>Branch ID: <code>\${b.id}</code><br/>Default Phone: \${b.phone}</p>
                \${qrSection}
                <div style="display:flex; flex-wrap:wrap; gap:10px; margin-top:15px;">
                  \${b.status !== 'connected' ? \`<button class="btn btn-primary" onclick="connectBranch('\${b.id}')">Generate / Refresh QR</button>\` : ''}
                  <a href="/qr/\${b.id}" target="_blank" class="btn btn-secondary">Share QR Link 🔗</a>
                  <button class="btn btn-danger" style="background:#dc2626; color:white;" onclick="disconnectBranch('\${b.id}')">Disconnect / Reset</button>
                </div>
              </div>
            \`;
          }).join('');
        }

        async function connectBranch(branchId) {
          await fetch('/api/branch/connect', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({branch_id: branchId})
          });
          fetchDashboard();
        }

        async function disconnectBranch(branchId) {
          if (!confirm(\`Are you sure you want to disconnect and un-link WhatsApp for branch \${branchId}?\`)) return;
          await fetch('/api/branch/disconnect', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({branch_id: branchId})
          });
          fetchDashboard();
        }

        if (authToken) fetchDashboard();
        setInterval(() => { if (authToken) fetchDashboard(); }, 3000);
      </script>
    </body>
    </html>
  `);
});

// Start Express Server
app.listen(PORT, () => {
  addLog('info', `==================================================`);
  addLog('info', `🚀 Baileys WhatsApp Gateway running on http://localhost:${PORT}`);
  addLog('info', `🌐 Developer UI available at: http://localhost:${PORT}/ui`);
  addLog('info', `==================================================`);
});
