'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim();
  }
}
loadEnv();

const PORT = parseInt(process.env.PORT || '3100', 10);
const TOKEN = process.env.RELAY_TOKEN || 'zira-relay-2026';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const AUTH_DIR = path.join(__dirname, 'auth_info');

let sock = null;
let connected = false;
let phone = null;
let qrState = null;
let lastError = null;
let reconnectTimer = null;

const logger = pino({ level: 'silent' });

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    browser: ['Zira OTP Relay', 'Chrome', '1.0.0'],
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (u) => {
    if (u.qr) {
      qrState = { qr: u.qr, at: Date.now() };
      connected = false;
      lastError = null;
    }
    if (u.connection === 'open') {
      connected = true;
      qrState = null;
      lastError = null;
      phone = sock.user ? String(sock.user.id).split(':')[0] : null;
      console.log('[relay] connected as', phone);
    } else if (u.connection === 'close') {
      connected = false;
      const sc = u.lastDisconnect?.error?.output?.statusCode;
      if (sc === 401) lastError = 'الرابط انتهى — امسح رمز QR من جديد لربط الرقم';
      console.log('[relay] connection closed (statusCode ' + (sc || '?') + ') retrying...');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!connected) connect().catch((e) => console.log('[relay] reconnect error', e.message));
      }, 4000);
    }
  });
}

const app = express();
app.use(express.json({ limit: '64kb' }));

const smsEnabled = () =>
  process.env.SMS_ENABLED === 'true' && !!process.env.SMS_URL;

function templateSmsParams(str, digits, text) {
  const map = {
    TO: digits,
    TEXT: text,
    KEY: process.env.SMS_API_KEY || '',
    SENDER: process.env.SMS_SENDER || '',
  };
  return str.replace(/\{([A-Z_]+)\}/g, (m, k) => (k in map ? map[k] : m));
}

async function smsSend(digits, text) {
  if (!smsEnabled()) {
    return { http: 501, ok: false, error: 'sms_disabled' };
  }
  const provider = (process.env.SMS_PROVIDER || 'generic').toLowerCase();
  if (provider === 'local' || provider === 'smsgate') {
    return smsSendSmsgate(digits, text);
  }
  return smsSendGeneric(digits, text);
}

async function smsSendSmsgate(digits, text) {
  const url = process.env.SMS_URL;
  const user = process.env.SMS_USER || '';
  const pass = process.env.SMS_PASS || '';
  const payload = {
    textMessage: { text },
    phoneNumbers: ['+' + digits],
  };
  const headers = { 'Content-Type': 'application/json' };
  if (user) {
    headers['Authorization'] = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
  }
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (resp.ok) return { http: 200, ok: true };
    let detail = '';
    try {
      detail = (await resp.text()).slice(0, 200);
    } catch (e) {}
    console.log('[relay] sms smsgate gateway http ' + resp.status + ' ' + detail);
    return { http: 502, ok: false, error: 'sms_gateway_' + resp.status };
  } catch (e) {
    console.log('[relay] sms smsgate error', e.message);
    return { http: 502, ok: false, error: 'sms_error: ' + e.message };
  }
}

async function smsSendGeneric(digits, text) {
  const url = process.env.SMS_URL;
  const method = (process.env.SMS_METHOD || 'GET').toUpperCase();
  const params = process.env.SMS_PARAMS || 'to={TO}&text={TEXT}';
  const pairs = templateSmsParams(params, digits, text)
    .split('&')
    .map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i), decodeURIComponent(p.slice(i + 1))];
    })
    .filter((kv) => kv[0]);
  const qs = new URLSearchParams();
  pairs.forEach(([k, v]) => qs.append(k, v));
  let requestUrl = url;
  let body = null;
  const headers = {};
  const authHeader = process.env.SMS_AUTH_HEADER;
  if (authHeader) {
    const i = authHeader.indexOf(':');
    headers[authHeader.slice(0, i).trim()] = templateSmsParams(authHeader.slice(i + 1).trim(), digits, text);
  }
  if (method === 'POST') {
    const ct = (process.env.SMS_CONTENT_TYPE || 'json').toLowerCase();
    if (ct === 'json') {
      headers['Content-Type'] = 'application/json';
      const obj = {};
      pairs.forEach(([k, v]) => (obj[k] = v));
      body = JSON.stringify(obj);
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = qs.toString();
    }
  } else {
    requestUrl = url + (url.includes('?') ? '&' : '?') + qs.toString();
  }
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    const resp = await fetch(requestUrl, { method, headers, body, signal: ac.signal });
    clearTimeout(timer);
    const ok = resp.ok;
    if (ok) return { http: 200, ok: true };
    console.log('[relay] sms gateway http ' + resp.status);
    return { http: 502, ok: false, error: 'sms_gateway_' + resp.status };
  } catch (e) {
    console.log('[relay] sms send error', e.message);
    return { http: 502, ok: false, error: 'sms_error: ' + e.message };
  }
}

function page(body) {
  return '<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="5"><title>خدمة رمز التحقق — واتساب</title><style>' +
    'body{font-family:Segoe UI,Tahoma,Arial;background:#0e2a1d;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;color:#222}' +
    '.card{background:#fff;border-radius:18px;padding:28px;max-width:420px;width:90%;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.35)}' +
    'h1{font-size:20px;margin:0 0 6px}h2{font-size:17px;margin:0 0 12px;color:#0a7c3d}' +
    'img{border-radius:12px;max-width:100%}.ok{background:#e6f9ee;border:1px solid #0a7c3d;color:#0a7c3d;border-radius:12px;padding:14px;font-weight:bold}' +
    '.warn{background:#fff4e0;border:1px solid #c77c00;color:#8a5200;border-radius:12px;padding:12px;margin-top:10px;font-size:13px}' +
    'code{background:#f1f3f2;padding:3px 8px;border-radius:6px;font-size:15px;font-weight:bold}' +
    'input{width:100%;padding:10px;border:1px solid #ccc;border-radius:10px;font-size:15px;box-sizing:border-box;text-align:center}' +
    '.btn{display:inline-block;margin-top:10px;background:#0a7c3d;color:#fff;border:none;border-radius:10px;padding:10px 18px;text-decoration:none;font-size:15px}' +
    '.muted{color:#888;font-size:13px}</style></head><body><div class="card">' + body + '</div></body></html>';
}

function adminAuthOk(req) {
  if (!ADMIN_TOKEN) return true;
  const t = String(req.headers['x-admin-token'] || req.query.token || '');
  return t === ADMIN_TOKEN;
}

function requireAdmin(req, res, next) {
  if (adminAuthOk(req)) return next();
  if (req.path === '/status' || req.path === '/pair') {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  return res.status(401).send(page('<div class="warn">غير مصرح — أضف <code>?token=…</code> للرابط أو هيدر <code>x-admin-token</code></div>'));
}

app.get('/', (req, res) => res.redirect('/qr'));

app.get('/status', requireAdmin, (req, res) => {
  res.json({ connected, phone, hasQr: !!qrState, lastError, smsEnabled: smsEnabled() });
});

app.get('/qr', requireAdmin, async (req, res) => {
  let body;
  if (connected) {
    body = '<h1>خدمة رمز التحقق — واتساب</h1><div class="ok">متصل برقم<br><br><b>' + (phone || '') + '</b></div>' +
      '<p class="muted">الخدمة جاهزة لإرسال أكواد التحقق إلى الزبائن.</p>';
  } else if (qrState) {
    const dataUrl = await QRCode.toDataURL(qrState.qr, { width: 320, margin: 1 });
    body = '<h1>ربط رقم واتساب</h1><h2>امسح رمز QR من هاتف المتجر</h2>' +
      '<img src="' + dataUrl + '" alt="QR">' +
      '<p class="muted">واتساب ← الأجهزة المرتبطة ← ربط جهاز ← امسح الرمز<br>امسح بسرعة قبل تغيّر الرمز (كل ~20 ثانية)</p>' +
      '<hr style="margin:18px 0;border:none;border-top:1px solid #eee">' +
      '<h2>أو الربط برمز (أنجح عند فشل المسح)</h2>' +
      '<p class="muted">أدخل رقم هاتف المتجر بصيغة دولية (96279...) واضغط الزر، ثم اكتب الرمز داخل واتساب:</p>' +
      '<input id="np" inputmode="numeric" placeholder="مثال: 962796567279" dir="ltr">' +
      '<div><a class="btn" id="pb" href="#">احصل على رمز ربط</a></div>' +
      '<div id="pc" style="margin-top:12px"></div>' +
      '<p class="muted" style="margin-top:14px">في واتساب: الأجهزة المرتبطة ← ربط جهاز ← «الربط برمز» ← اكتب الرمز</p>' +
      '<script>const i=document.getElementById("np");document.getElementById("pb").onclick=function(e){e.preventDefault();' +
      'const v=i.value.replace(/\\D/g,"");if(v.length<7){document.getElementById("pc").innerHTML="<span class=\'warn\'>أدخل الرقم كاملاً</span>";return;}' +
      'fetch("/pair?phone="+encodeURIComponent(v)).then(r=>r.json()).then(d=>{' +
      'if(d.ok){const c="<div style=margin:6px 0;padding:14px;background:#0a2f1d;color:#7CFC9B;border-radius:12px;font-size:26px;letter-spacing:6px;font-weight:bold>"+d.code+"</div>";' +
      'document.getElementById("pc").innerHTML="اكتب هذا الرمز داخل واتساب الآن:"+c;}' +
      'else{document.getElementById("pc").innerHTML="<span class=\'warn\'>فشل: "+d.error+"</span>";}});};</script>' +
      '<hr style="margin:18px 0;border:none;border-top:1px solid #eee">' +
      '<p class="muted">عالق؟ <a href="/reset">توليد رابط جديد من الصفر</a> (يمسح الجلسة الحالية)</p>';
  } else {
    body = '<h1>ربط رقم واتساب</h1><p>بانتظار رمز QR — يظهر خلال ثوانٍ…</p>';
  }
  if (lastError) body += '<div class="warn">' + lastError + '</div>';
  res.send(page(body));
});

app.get('/pair', requireAdmin, async (req, res) => {
  try {
    if (!sock) return res.status(503).json({ ok: false, error: 'not_ready' });
    const num = String(req.query.phone || '').replace(/[^\d]/g, '');
    if (!/^[1-9]\d{7,14}$/.test(num)) return res.status(400).json({ ok: false, error: 'bad_phone' });
    const code = await sock.requestPairingCode(num);
    res.json({ ok: true, code });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/reset', requireAdmin, async (req, res) => {
  try {
    if (sock) {
      connected = false;
      try { sock.end('manual reset'); } catch (e) {}
      sock = null;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    qrState = null;
    lastError = null;
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    connect().catch((e) => console.log('[relay] connect-after-reset error', e.message));
    res.send(page('<h1>تم التصفير</h1><p class="muted">تم توليد رمز جديد — انتظر ثوانٍ ثم امسح الرمز أو استخدم طريقة الربط بالرمز.</p>'));
  } catch (e) {
    res.status(500).send(page('<div class="warn">فشل التصفير: ' + e.message + '</div>'));
  }
});

app.post('/send', async (req, res) => {
  if (req.headers['x-relay-token'] !== TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const { to, text, channel } = req.body || {};
  const digits = String(to || '').replace(/[^\d]/g, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return res.status(400).json({ ok: false, error: 'bad_to' });
  }
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ ok: false, error: 'bad_text' });
  }
  if (channel === 'sms') {
    const r = await smsSend(digits, text.trim());
    return res.status(r.http).json({ ok: r.ok, error: r.error });
  }
  if (!connected || !sock) {
    return res.status(503).json({ ok: false, error: 'not_connected' });
  }
  try {
    const r = await sock.sendMessage(digits + '@s.whatsapp.net', { text: text.trim() });
    res.json({ ok: true, id: r?.key?.id || null });
  } catch (e) {
    console.log('[relay] send error', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('[relay] listening on http://0.0.0.0:' + PORT);
  console.log('[relay] QR page: http://192.168.100.7:' + PORT + '/qr');
});

connect().catch((e) => console.log('[relay] init error', e.message));