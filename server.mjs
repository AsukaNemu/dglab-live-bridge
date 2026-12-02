import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import {
  COYOTE_WAVEFORM,
  COYOTE_WAVEFORMS,
  DglabSocket,
  V4Channel,
} from 'dglab-kit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8925);
const RULES_PATH = path.join(__dirname, 'rules.json');
const RULES_EXAMPLE_PATH = path.join(__dirname, 'rules.example.json');

const WAVEFORM_LIST = Object.keys(COYOTE_WAVEFORMS);

function loadConfig() {
  try {
    if (!fs.existsSync(RULES_PATH) && fs.existsSync(RULES_EXAMPLE_PATH)) {
      fs.copyFileSync(RULES_EXAMPLE_PATH, RULES_PATH);
    }
    return JSON.parse(fs.readFileSync(RULES_PATH, 'utf8'));
  } catch (e) {
    return {
      relayUrl: 'wss://trex.dungeon-lab.cn/v4',
      enabled: true,
      platforms: { douyin: true, bilibili: true },
      waveform: 'PULSE',
      autoRotateWaveform: true,
      waveformRotateSeconds: 10,
      maxStrength: 60,
      fullFireStrength: 40,
      fullFireSeconds: 10,
      multiplyByCount: false,
      autoZeroWhenTimerEnds: true,
      rules: [],
    };
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(RULES_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

let config = loadConfig();

const state = {
  socketState: 'idle',
  targetId: '',
  qrDataUrl: '',
  qrText: '',
  clientId: '',
  slotId: '',
  deviceName: '',
  deviceConnected: false,
  strength: 0,
  appliedA: 0,
  appliedB: 0,
  remainingSeconds: 0,
  bChannel: false,
  fireRemainingSeconds: 0,
  currentWaveform: 'PULSE',
  lastEventText: '等待手机 DG-LAB 4.0 扫码配对…',
  lastEventTime: 0,
  giftStats: {},
  logs: [],
};

function addLog(text, level = 'info') {
  const ts = new Date().toTimeString().slice(0, 8);
  state.logs.unshift({ ts, text, level });
  if (state.logs.length > 60) state.logs.length = 60;
  state.lastEventText = text;
  state.lastEventTime = Date.now();
  console.log(`[${ts}] ${text}`);
}

let socket = null;
let reconnectTimer = null;

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    initSocket();
  }, 5000);
}

async function initSocket() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (socket) {
    const old = socket;
    old._manualClose = true;
    socket = null;
    try { old.disconnect(); } catch {}
  }
  state.clientId = '';
  state.slotId = '';
  state.deviceName = '';
  state.deviceConnected = false;
  state.appliedA = 0;
  state.appliedB = 0;
  state.socketState = 'connecting';

  const relayUrl = config.relayUrl || 'wss://trex.dungeon-lab.cn/v4';
  const s = new DglabSocket({ url: relayUrl });
  s._manualClose = false;
  socket = s;

  s.on('state', (curr) => {
    if (socket !== s) return;
    state.socketState = String(curr);
  });

  function syncDeviceInfo(dev) {
    if (!dev) return;
    const nextSlot = dev.slotId || state.slotId;
    const nextName = dev.name || dev.type || state.deviceName || 'DG-LAB 设备';
    const changed = !state.deviceConnected || state.slotId !== nextSlot;
    state.slotId = nextSlot;
    state.deviceName = nextName;
    state.deviceConnected = true;
    const p = dev.props || dev;
    if (!syncing && (Date.now() - lastSyncAt > 2500)) {
      if (typeof p.intensityA === 'number') state.appliedA = p.intensityA;
      if (typeof p.intensityB === 'number') state.appliedB = p.intensityB;
    }
    if (changed) addLog(`📱 已识别设备：${state.deviceName} (slot=${state.slotId})`, 'safe');
  }

  s.on('devices', (devices, clientId) => {
    if (socket !== s) return;
    if (!state.clientId) state.clientId = clientId;
    if (Array.isArray(devices) && devices.length > 0) syncDeviceInfo(devices[0]);
  });

  s.on('device', (device, clientId) => {
    if (socket !== s) return;
    if (!state.clientId) state.clientId = clientId;
    syncDeviceInfo(device);
  });

  s.on('client-attached', async (clientId) => {
    if (socket !== s) return;
    state.clientId = clientId;
    addLog(`✅ DG-LAB 4.0 APP 已接入！(${clientId.slice(0, 8)}…)`, 'safe');
    try {
      const res = await s.requestDevices(clientId);
      const devices = res?.devices || [];
      if (devices.length > 0) {
        state.slotId = devices[0].slotId;
        state.deviceName = devices[0].name || devices[0].type || 'DG-LAB 设备';
        state.deviceConnected = true;
        addLog(`⚡ 已就绪设备：${state.deviceName}`, 'safe');
        await syncOutput();
      } else {
        addLog('⚠️ APP 已连接，但未检测到已连接蓝牙的郊狼主机，请在 APP 内连接主机并允许 Socket 控制', 'warn');
      }
    } catch (e) {
      addLog(`读取设备列表失败：${e?.message || e}`, 'warn');
    }
  });

  s.on('client-detached', (clientId) => {
    if (socket !== s) return;
    if (state.clientId === clientId) {
      state.clientId = '';
      state.slotId = '';
      state.deviceName = '';
      state.deviceConnected = false;
      state.appliedA = 0;
      state.appliedB = 0;
      addLog('🔌 DG-LAB 4.0 APP 已断开连接', 'warn');
    }
  });

  s.on('close', () => {
    if (s._manualClose || socket !== s) return;
    state.socketState = 'disconnected';
    addLog('⚠️ 与官方 V4 中继断开，5 秒后自动重连…', 'warn');
    scheduleReconnect();
  });

  s.on('error', (err) => {
    console.error('[dglab-kit] socket error:', err?.message || err);
  });

  try {
    const { targetId } = await s.connect();
    if (socket !== s) return;
    state.targetId = targetId;
    const base = relayUrl.replace(/\/$/, '');
    const appSocketUrl = `${base}?tid=${targetId}`;
    state.deepLink = `dglab4://s?v=1&action=socket&url=${encodeURIComponent(appSocketUrl)}`;
    state.qrText = `https://dungeon-lab.cn/s/?v=1&action=socket&url=${encodeURIComponent(appSocketUrl)}`;
    state.qrDataUrl = await QRCode.toDataURL(state.qrText, { width: 220, margin: 1 });
    addLog(`🔗 V4 中继已就绪 (${targetId})，请用 DG-LAB 4.0 APP 扫码配对`);
  } catch (e) {
    if (s._manualClose || socket !== s) return;
    state.socketState = 'error';
    addLog(`❌ 连接官方 V4 中继失败：${e?.message || e}，5 秒后重试`, 'danger');
    scheduleReconnect();
  }
}

let waveformTickCounter = 0;

function pickNextWaveform() {
  if (WAVEFORM_LIST.length <= 1) return WAVEFORM_LIST[0] || COYOTE_WAVEFORM.PULSE;
  let next = state.currentWaveform;
  for (let i = 0; i < 6 && next === state.currentWaveform; i++) {
    next = WAVEFORM_LIST[Math.floor(Math.random() * WAVEFORM_LIST.length)];
  }
  state.currentWaveform = next;
  return next;
}

function getWaveformFrames() {
  const key = (config.autoRotateWaveform !== false)
    ? (COYOTE_WAVEFORMS[state.currentWaveform] ? state.currentWaveform : COYOTE_WAVEFORM.PULSE)
    : (config.waveform && COYOTE_WAVEFORMS[config.waveform] ? config.waveform : COYOTE_WAVEFORM.PULSE);
  return COYOTE_WAVEFORMS[key].raw;
}

let syncing = false;
let lastSyncAt = 0;
let syncTimer = null;
let syncQueue = Promise.resolve();
let eventQueue = Promise.resolve();

async function applyChannelIntensity(channel, targetVal) {
  if (!socket || !state.clientId || !state.slotId) return;
  const current = channel === V4Channel.A ? state.appliedA : state.appliedB;
  const clamped = Math.max(0, Math.min(Number(config.maxStrength || 60), Math.round(targetVal)));
  if (clamped === current && clamped !== 0) return;
  if (channel === V4Channel.A) state.appliedA = clamped;
  else state.appliedB = clamped;
  lastSyncAt = Date.now();
  try {
    if (clamped === 0) {
      if (current !== 0) {
        await socket.resetIntensity(state.clientId, state.slotId, channel);
        await socket.clearOperate(state.clientId, { slotId: state.slotId, channel });
      }
    } else if (clamped > current) {
      await socket.addIntensity(state.clientId, state.slotId, channel, clamped - current);
    } else if (clamped < current) {
      await socket.reduceStrength(state.clientId, state.slotId, channel, current - clamped);
    }
  } catch (e) {
    console.warn('[dglab-kit] intensity err:', e?.message || e);
  } finally {
    lastSyncAt = Date.now();
  }
}

function syncOutput(immediate = false) {
  const run = () => {
    syncQueue = syncQueue.then(async () => {
      if (!socket || !state.clientId || !state.slotId) return;
      syncing = true;
      try {
        const active = (!config.autoZeroWhenTimerEnds || state.remainingSeconds > 0);
        const targetA = active ? state.strength : 0;
        const targetB = (active && state.bChannel) ? state.strength : 0;
        await applyChannelIntensity(V4Channel.A, targetA);
        await applyChannelIntensity(V4Channel.B, targetB);
      } finally {
        syncing = false;
        lastSyncAt = Date.now();
      }
    }).catch(() => {});
    return syncQueue;
  };
  if (immediate) {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    return run();
  }
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { syncTimer = null; run(); }, 120);
  return Promise.resolve();
}

let pulseBusy = false;
async function pushPulseTick() {
  if (pulseBusy || !socket || !state.clientId || !state.slotId) return;
  const active = (!config.autoZeroWhenTimerEnds || state.remainingSeconds > 0);
  if (!active || state.strength <= 0) return;
  pulseBusy = true;
  const frames = getWaveformFrames();
  try {
    const tasks = [socket.sendPulse(state.clientId, state.slotId, V4Channel.A, 2000, frames)];
    if (state.bChannel) {
      tasks.push(socket.sendPulse(state.clientId, state.slotId, V4Channel.B, 2000, frames));
    }
    await Promise.all(tasks);
  } catch (e) {
    console.warn('[dglab-kit] pulse err:', e?.message || e);
  } finally {
    pulseBusy = false;
  }
}

async function executeAction(rule, meta = {}) {
  const user = meta.user || '测试';
  const gift = meta.gift || rule.name;
  const rawCount = Math.max(1, Number(meta.count || 1));
  const count = config.multiplyByCount ? rawCount : 1;
  const maxStr = Math.max(1, Number(config.maxStrength || 60));

  if (rule.id) {
    const prev = state.giftStats[rule.id] || { count: 0, lastHitAt: 0, lastUser: '' };
    state.giftStats[rule.id] = {
      count: prev.count + rawCount,
      lastHitAt: Date.now(),
      lastUser: user,
    };
  }

  switch (rule.action) {
    case 'add_strength': {
      const delta = (Number(rule.value) || 10) * count;
      const before = state.strength;
      const after = Math.min(maxStr, state.strength + delta);
      state.strength = after;
      const hint = (config.autoZeroWhenTimerEnds && state.remainingSeconds <= 0) ? '（倒计时为0，加时间后开始输出）' : '';
      addLog(`[${user}] 送出「${gift}」→ 档位 +${delta} (${before} → ${after}档)${hint}`);
      syncOutput();
      break;
    }
    case 'sub_strength': {
      const delta = (Number(rule.value) || 10) * count;
      const before = state.strength;
      const after = Math.max(0, state.strength - delta);
      state.strength = after;
      addLog(`[${user}] 送出「${gift}」→ 档位 -${delta} (${before} → ${after}档)`);
      syncOutput();
      break;
    }
    case 'add_time': {
      const sec = (Number(rule.value) || 60) * count;
      state.remainingSeconds += sec;
      const rem = state.remainingSeconds;
      addLog(`[${user}] 送出「${gift}」→ 惩罚时间 +${sec}秒 (剩余 ${rem}秒)`);
      syncOutput();
      pushPulseTick();
      break;
    }
    case 'sub_time': {
      const sec = (Number(rule.value) || 60) * count;
      state.remainingSeconds = Math.max(0, state.remainingSeconds - sec);
      const rem = state.remainingSeconds;
      addLog(`[${user}] 送出「${gift}」→ 惩罚时间 -${sec}秒 (剩余 ${rem}秒)`);
      if (rem === 0 && config.autoZeroWhenTimerEnds) syncOutput(true);
      break;
    }
    case 'blindbox_time': {
      const minS = Math.max(0, Number(rule.minSeconds ?? 0));
      const maxS = Math.max(minS, Number(rule.maxSeconds ?? 300));
      let totalAdd = 0;
      for (let i = 0; i < count; i++) {
        totalAdd += Math.floor(Math.random() * (maxS - minS + 1)) + minS;
      }
      state.remainingSeconds += totalAdd;
      const rem = state.remainingSeconds;
      addLog(`[${user}] 盲盒「${gift}」随机抽中 +${totalAdd}秒！(剩余 ${rem}秒)`, 'highlight');
      syncOutput();
      pushPulseTick();
      break;
    }
    case 'clear_strength': {
      state.strength = 0;
      state.remainingSeconds = 0;
      state.fireRemainingSeconds = 0;
      addLog(`[${user}] 送出「${gift}」→ 全部档位与时间已清空归零！`, 'safe');
      syncOutput(true);
      if (socket && state.clientId) {
        socket.clearOperate(state.clientId).catch(() => {});
      }
      break;
    }
    case 'enable_b': {
      state.bChannel = true;
      addLog(`[${user}] 送出「${gift}」→ 已开启 B 通道！`, 'warn');
      syncOutput();
      break;
    }
    case 'full_fire': {
      const secs = Math.max(1, Number(rule.seconds || config.fullFireSeconds || 10));
      const str = Math.min(maxStr, Number(rule.strength || config.fullFireStrength || 40));
      state.fireRemainingSeconds = Math.max(state.fireRemainingSeconds, secs);
      addLog(`[${user}] 送出「${gift}」→ 🔥 火力全开 ${secs}秒 (强度 ${str})！`, 'danger');
      if (socket && state.clientId && state.slotId) {
        const frames = getWaveformFrames();
        const cid = state.clientId, sid = state.slotId;
        Promise.all([
          socket.setTempIntensity(cid, sid, V4Channel.A, str, secs * 1000).catch(() => {}),
          socket.sendPulse(cid, sid, V4Channel.A, secs * 1000, frames).catch(() => {}),
          ...(state.bChannel ? [
            socket.setTempIntensity(cid, sid, V4Channel.B, str, secs * 1000).catch(() => {}),
            socket.sendPulse(cid, sid, V4Channel.B, secs * 1000, frames).catch(() => {})
          ] : [])
        ]).catch(() => {});
      }
      break;
    }
  }
}

async function handleIncomingEvent(evt) {
  if (!config.enabled) return { matched: false, reason: 'disabled' };
  const platform = String(evt.platform || 'douyin').toLowerCase();
  if (platform === 'douyin' && !config.platforms.douyin) return { matched: false, reason: 'platform_off' };
  if (platform === 'bilibili' && !config.platforms.bilibili) return { matched: false, reason: 'platform_off' };

  const giftName = String(evt.gift_name || evt.giftName || '').trim();
  const type = String(evt.type || '');
  if (!giftName && type !== '礼物') return { matched: false, reason: 'not_gift' };

  const user = String(evt.user || evt.nickname || '观众');
  const count = Math.max(1, Number(evt.quantity || evt.count || 1));

  let matchedCount = 0;
  for (const rule of (config.rules || [])) {
    if (!rule.enabled) continue;
    const list = (rule.gifts || []).map(g => String(g).trim()).filter(Boolean);
    if (list.some(g => g === giftName || (rule.action === 'blindbox_time' && giftName.includes(g)))) {
      await executeAction(rule, { user, gift: giftName, count, platform });
      matchedCount++;
    }
  }
  return { matched: matchedCount > 0, matchedCount };
}

// 1-second ticker: countdown + 10s waveform auto-rotation + smooth waveform delivery
setInterval(async () => {
  if (state.fireRemainingSeconds > 0) state.fireRemainingSeconds--;
  const isOutputting = (state.fireRemainingSeconds > 0) || ((!config.autoZeroWhenTimerEnds || state.remainingSeconds > 0) && state.strength > 0);
  if (isOutputting && config.autoRotateWaveform !== false) {
    waveformTickCounter++;
    const intervalSec = Math.max(3, Number(config.waveformRotateSeconds || 10));
    if (waveformTickCounter >= intervalSec) {
      waveformTickCounter = 0;
      const w = pickNextWaveform();
      const cn = COYOTE_WAVEFORMS[w]?.label?.cn || w;
      addLog(`🌊 波形已自动切换 → ${cn} (${w})`);
    }
  } else {
    waveformTickCounter = 0;
  }
  let pulsed = false;
  if (state.remainingSeconds > 0) {
    state.remainingSeconds--;
    if (state.remainingSeconds === 0 && config.autoZeroWhenTimerEnds) {
      syncOutput(true);
      addLog('⏱ 惩罚倒计时归零，已自动停止输出 (强度归零)', 'safe');
    } else if (state.strength > 0) {
      pushPulseTick();
      pulsed = true;
    }
  } else if (!config.autoZeroWhenTimerEnds && state.strength > 0) {
    pushPulseTick();
    pulsed = true;
  }
  if (!pulsed && state.fireRemainingSeconds > 0) {
    pushPulseTick();
  }
}, 1000);

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  });
}

const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DG-LAB 4.0 官方协议 × 直播礼物联动控制台</title>
<style>
body{margin:0;background:#0f172a;color:#e2e8f0;font-family:"Microsoft YaHei",sans-serif;padding:16px}
.wrap{max-width:1020px;margin:0 auto}
h1{font-size:20px;margin:0 0 12px;display:flex;align-items:center;justify-content:space-between}
.top-grid{display:grid;grid-template-columns:250px 1fr;gap:14px;margin-bottom:14px}
.panel{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:14px;margin-bottom:14px}
.qr-box{display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px}
.qr-box img{width:190px;height:190px;border-radius:10px;background:#fff;padding:6px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:12px}
.card{background:#0f172a;border:1px solid #334155;border-radius:10px;padding:12px}
.card .lbl{font-size:12px;color:#94a3b8}.card .val{font-size:24px;font-weight:700;margin-top:4px;color:#7dd3fc}
.btn{background:#38bdf8;color:#0f172a;border:none;border-radius:8px;padding:7px 13px;font-weight:700;cursor:pointer;font-size:13px}
.btn:hover{opacity:.9}.btn.red{background:#fb7185;color:#fff}.btn.gray{background:#334155;color:#e2e8f0}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:7px 8px;border-bottom:1px solid #334155;text-align:left}
input[type=text],input[type=number],select{background:#0f172a;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 8px;box-sizing:border-box}
input[type=text]{width:100%}
.logs{max-height:160px;overflow-y:auto;font-family:Consolas,monospace;font-size:12px;line-height:1.65}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
label{font-size:13px;display:flex;align-items:center;gap:5px}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;background:#334155;color:#cbd5e1}
.pill.ok{background:#064e3b;color:#6ee7b7}.pill.wait{background:#1e3a8a;color:#93c5fd}
</style></head><body><div class="wrap">
<h1>⚡ DG-LAB 4.0 官方协议 (dglab-kit) × 直播礼物联动
  <div class="row">
    <a href="/menu" target="_blank" style="color:#7dd3fc;font-size:13px;text-decoration:none">🎁 OBS 礼物菜单 (/menu)</a>
    <a href="/obs" target="_blank" style="color:#f9a8d4;font-size:13px;text-decoration:none">⚡ OBS 状态挂件 (/obs)</a>
    <button class="btn red" onclick="emergencyStop()">🛑 一键急停归零</button>
  </div>
</h1>

<div class="top-grid">
  <div class="panel qr-box" style="margin-bottom:0">
    <span class="pill wait" id="conn-pill">正在连接官方 V4 中继…</span>
    <img id="qr-img" alt="DG-LAB 4.0 扫码配对" />
    <div style="font-size:12px;color:#94a3b8" id="dev-info">打开手机 <b>DG-LAB 4.0 App</b> → Socket 控制扫码</div>
    <button class="btn gray" style="width:100%" onclick="reconnect()">🔄 刷新二维码 / 重连</button>
  </div>
  <div class="panel" style="margin-bottom:0;display:flex;flex-direction:column;justify-content:space-between">
    <div class="cards">
      <div class="card"><div class="lbl">当前设定档位</div><div class="val" id="v-str">0 档</div></div>
      <div class="card"><div class="lbl">剩余倒计时</div><div class="val" id="v-time" style="color:#f9a8d4">00:00</div></div>
      <div class="card"><div class="lbl">B 通道状态</div><div class="val" id="v-b" style="color:#c084fc">关闭</div></div>
      <div class="card"><div class="lbl">火力全开</div><div class="val" id="v-fire" style="color:#fb7185">待机</div></div>
    </div>
    <div class="row" style="margin-bottom:10px">
      <label><input type="checkbox" id="c-en"> 启用联动</label>
      <label><input type="checkbox" id="c-dy"> 抖音生效</label>
      <label><input type="checkbox" id="c-bl"> B站生效</label>
      <label><input type="checkbox" id="c-mul"> 按连击数翻倍</label>
      <label><input type="checkbox" id="c-zero"> 倒计时归零自动停机</label>
    </div>
    <div class="row">
      <label>安全最大档位: <input type="number" id="c-max" style="width:68px" min="1" max="200"></label>
      <label>内置波形: <select id="c-wave"></select></label>
      <label><input type="checkbox" id="c-rot"> 每10秒自动随机换波形</label>
      <button class="btn" onclick="saveAll()">💾 保存全部设置</button>
    </div>
  </div>
</div>

<div class="panel">
  <div style="font-weight:700;margin-bottom:8px">礼物触发规则（多个礼物名用逗号隔开，修改后点「保存全部设置」立刻生效）</div>
  <table><thead><tr><th style="width:36px">启用</th><th style="width:165px">功能</th><th>触发礼物名（逗号分隔）</th><th style="width:155px">参数</th><th style="width:74px">测试</th></tr></thead>
  <tbody id="rules-body"></tbody></table>
</div>

<div class="panel" style="margin-bottom:0">
  <div style="font-weight:700;margin-bottom:6px">实时状态与触发日志</div>
  <div class="logs" id="logs"></div>
</div>
</div>
<script>
let cfg = null;
const WAVES = ${JSON.stringify(WAVEFORM_LIST)};
function fmt(s){const m=Math.floor(s/60),r=s%60;return String(m).padStart(2,'0')+':'+String(r).padStart(2,'0');}
async function loadCfg(){
  cfg = await (await fetch('/api/config')).json();
  document.getElementById('c-en').checked = !!cfg.enabled;
  document.getElementById('c-dy').checked = !!cfg.platforms.douyin;
  document.getElementById('c-bl').checked = !!cfg.platforms.bilibili;
  document.getElementById('c-mul').checked = !!cfg.multiplyByCount;
  document.getElementById('c-zero').checked = !!cfg.autoZeroWhenTimerEnds;
  document.getElementById('c-rot').checked = cfg.autoRotateWaveform !== false;
  document.getElementById('c-max').value = cfg.maxStrength || 60;
  const ws = document.getElementById('c-wave');
  ws.innerHTML = WAVES.map(w => '<option value="'+w+'" '+(cfg.waveform===w?'selected':'')+'>'+w+'</option>').join('');
  const tb = document.getElementById('rules-body');
  tb.innerHTML = '';
  cfg.rules.forEach((r, idx) => {
    let paramHtml = '-';
    if (r.action === 'add_strength' || r.action === 'sub_strength') paramHtml = '档位: <input type="number" style="width:65px" value="'+(r.value||10)+'" oninput="cfg.rules['+idx+'].value=Number(this.value)">';
    else if (r.action === 'add_time' || r.action === 'sub_time') paramHtml = '秒数: <input type="number" style="width:65px" value="'+(r.value||60)+'" oninput="cfg.rules['+idx+'].value=Number(this.value)">';
    else if (r.action === 'blindbox_time') paramHtml = '<input type="number" style="width:52px" value="'+(r.minSeconds??0)+'" oninput="cfg.rules['+idx+'].minSeconds=Number(this.value)"> ~ <input type="number" style="width:58px" value="'+(r.maxSeconds??300)+'" oninput="cfg.rules['+idx+'].maxSeconds=Number(this.value)">秒';
    else if (r.action === 'full_fire') paramHtml = '强度<input type="number" style="width:50px" value="'+(r.strength||40)+'" oninput="cfg.rules['+idx+'].strength=Number(this.value)"> <input type="number" style="width:45px" value="'+(r.seconds||10)+'" oninput="cfg.rules['+idx+'].seconds=Number(this.value)">秒';
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><input type="checkbox" '+(r.enabled?'checked':'')+' onchange="cfg.rules['+idx+'].enabled=this.checked;saveAll(true)"></td>'
      + '<td>'+r.name.replace(/\\s*\\([^)]*\\)/,'')+'</td>'
      + '<td><input type="text" value="'+(r.gifts||[]).join(', ')+'" oninput="cfg.rules['+idx+'].gifts=this.value.split(/[,，]/).map(s=>s.trim()).filter(Boolean)"></td>'
      + '<td>'+paramHtml+'</td>'
      + '<td><button class="btn gray" onclick="testRule(\\''+r.id+'\\')">测试</button></td>';
    tb.appendChild(tr);
  });
}
async function saveAll(silent){
  cfg.enabled = document.getElementById('c-en').checked;
  cfg.platforms.douyin = document.getElementById('c-dy').checked;
  cfg.platforms.bilibili = document.getElementById('c-bl').checked;
  cfg.multiplyByCount = document.getElementById('c-mul').checked;
  cfg.autoZeroWhenTimerEnds = document.getElementById('c-zero').checked;
  cfg.autoRotateWaveform = document.getElementById('c-rot').checked;
  cfg.maxStrength = Number(document.getElementById('c-max').value) || 60;
  cfg.waveform = document.getElementById('c-wave').value;
  await fetch('/api/config', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(cfg)});
  if (!silent) {
    const b = document.querySelector('button[onclick="saveAll()"]');
    if (b) { const old = b.textContent; b.textContent = '✅ 已保存生效'; setTimeout(() => b.textContent = old, 1500); }
  }
}
async function testRule(id){ await saveAll(true); await fetch('/api/test', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ruleId:id})}); refreshState(); }
async function emergencyStop(){ await fetch('/api/stop', {method:'POST'}); refreshState(); }
async function reconnect(){ await fetch('/api/reconnect', {method:'POST'}); refreshState(); }
async function adbConnect(){
  const b = document.getElementById('adb-btn');
  const old = b.textContent;
  b.textContent = '⏳ 正在推送到手机…';
  try {
    const r = await (await fetch('/api/adb-connect', {method:'POST'})).json();
    b.textContent = r.ok ? '✅ 已推送到手机，请点确认' : ('❌ ' + (r.error || '未检测到插线手机'));
  } catch { b.textContent = '❌ 推送失败'; }
  setTimeout(() => b.textContent = old, 2500);
  refreshState();
}
async function refreshState(){
  const s = await (await fetch('/api/state')).json();
  document.getElementById('v-str').textContent = s.strength + ' 档';
  document.getElementById('v-time').textContent = fmt(s.remainingSeconds);
  document.getElementById('v-b').textContent = s.bChannel ? '已开启' : '关闭';
  document.getElementById('v-fire').textContent = s.fireRemainingSeconds > 0 ? ('🔥 ' + s.fireRemainingSeconds + 's') : '待机';
  if (s.qrDataUrl && document.getElementById('qr-img').src !== s.qrDataUrl) document.getElementById('qr-img').src = s.qrDataUrl;
  const pill = document.getElementById('conn-pill');
  const devInfo = document.getElementById('dev-info');
  if (s.deviceConnected) {
    pill.textContent = '✅ 已连接：' + s.deviceName;
    pill.className = 'pill ok';
    devInfo.textContent = 'A通道输出: ' + s.appliedA + ' | B通道输出: ' + s.appliedB;
  } else if (s.clientId) {
    pill.textContent = '⚠️ APP已连，等待蓝牙主机';
    pill.className = 'pill wait';
    devInfo.textContent = '请在 DG-LAB 4.0 App 内连接主机并开启 Socket 暴露';
  } else {
    pill.textContent = s.targetId ? '📱 等待 DG-LAB 4.0 扫码' : '正在连接官方 V4 中继…';
    pill.className = 'pill wait';
  }
  document.getElementById('logs').innerHTML = s.logs.map(l => '<div>['+l.ts+'] '+l.text+'</div>').join('');
}
loadCfg(); refreshState(); setInterval(refreshState, 800);
</script></body></html>`;

const OBS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>OBS DG-Lab 状态挂件</title>
<style>
body{margin:0;background:transparent;font-family:"Resource Han Rounded CN","荆南波波黑","Microsoft YaHei",sans-serif;overflow:hidden}
.hud{display:inline-flex;flex-direction:column;gap:8px;padding:14px 18px;border-radius:16px;background:rgba(255,255,255,0.88);border:2px solid #93c5fd;box-shadow:0 4px 18px rgba(147,197,253,0.35);color:#334155;min-width:260px}
.top{display:flex;gap:16px;align-items:center;justify-content:space-between}
.item{display:flex;flex-direction:column}.lbl{font-size:12px;color:#64748b}.val{font-size:26px;font-weight:800;color:#2563eb}
.val.pink{color:#ec4899}.badge{font-size:12px;padding:3px 8px;border-radius:999px;background:#e0f2fe;color:#0284c7;font-weight:700}
.badge.on{background:#fce7f3;color:#db2777}.toast{font-size:13px;color:#475569;border-top:1px dashed #cbd5e1;padding-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px}
</style></head><body>
<div class="hud">
  <div class="top">
    <div class="item"><span class="lbl">⚡ 当前档位</span><span class="val" id="s">0</span></div>
    <div class="item"><span class="lbl">⏱ 剩余时间</span><span class="val pink" id="t">00:00</span></div>
    <div class="item" style="align-items:flex-end;gap:4px">
      <span class="badge" id="b">B通道: 关</span>
      <span class="badge" id="f" style="display:none;background:#fee2e2;color:#dc2626">🔥 火力全开</span>
    </div>
  </div>
  <div class="toast" id="msg">等待礼物触发…</div>
</div>
<script>
function fmt(s){return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');}
async function tick(){
  try{
    const d = await (await fetch('/api/state')).json();
    document.getElementById('s').textContent = d.strength + '档';
    document.getElementById('t').textContent = fmt(d.remainingSeconds);
    const b = document.getElementById('b'); b.textContent = d.bChannel ? 'B通道: 开' : 'B通道: 关'; b.className = 'badge' + (d.bChannel ? ' on' : '');
    const f = document.getElementById('f');
    if (d.fireRemainingSeconds > 0){ f.style.display='inline-block'; f.textContent='🔥 火力全开 '+d.fireRemainingSeconds+'s'; }
    else { f.style.display='none'; }
    document.getElementById('msg').textContent = d.lastEventText;
  }catch{}
}
tick(); setInterval(tick, 500);
</script></body></html>`;

const GIFT_ICON_DIRS = [
  path.join(__dirname, 'gift-icons'),
  ...(process.env.GIFT_ICON_DIRS ? process.env.GIFT_ICON_DIRS.split(path.delimiter).filter(Boolean) : []),
];

const MENU_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>超清动态礼物菜单</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:transparent;overflow:hidden;font-family:"Resource Han Rounded CN","Microsoft YaHei","PingFang SC",sans-serif;-webkit-font-smoothing:antialiased}
.menu-wrap{
  display:inline-flex;flex-direction:column;gap:8px;
  min-width:340px;max-width:440px;padding:14px 16px 16px;
  border-radius:18px;
  background:linear-gradient(155deg,rgba(14,28,54,.82),rgba(20,38,70,.76));
  border:1.5px solid rgba(154,220,255,.55);
  box-shadow:0 10px 28px rgba(8,18,38,.45),inset 0 1px 0 rgba(255,255,255,.28);
  backdrop-filter:blur(10px);
}
.menu-wrap.cols-2{min-width:640px;max-width:820px}
.menu-head{
  display:flex;align-items:center;justify-content:space-between;
  padding-bottom:8px;margin-bottom:2px;
  border-bottom:1px solid rgba(154,220,255,.28);
}
.menu-title{
  display:flex;align-items:center;gap:8px;
  font-size:21px;font-weight:800;letter-spacing:.5px;color:#ffffff;
  text-shadow:0 2px 8px rgba(56,189,248,.55);
}
.title-dot{
  width:10px;height:10px;border-radius:50%;
  background:linear-gradient(135deg,#7dd3fc,#f9a8d4);
  box-shadow:0 0 10px #f9a8d4;
}
.menu-sub{
  font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px;
  color:#ffe4f1;background:rgba(244,114,182,.24);border:1px solid rgba(249,168,212,.5);
}
.menu-grid{display:grid;grid-template-columns:1fr;gap:8px}
.menu-wrap.cols-2 .menu-grid{grid-template-columns:1fr 1fr;gap:10px}
.item{
  display:flex;align-items:center;gap:11px;
  padding:8px 12px;border-radius:13px;
  background:rgba(255,255,255,.07);
  border:1px solid rgba(186,230,253,.22);
  transition:transform .2s ease,border-color .2s ease,background .2s ease;
}
.item.hit{
  animation:hitFlash 1.2s ease-out;
}
@keyframes hitFlash{
  0%{transform:scale(1.04);background:rgba(249,168,212,.36);border-color:#f9a8d4;box-shadow:0 0 18px rgba(249,168,212,.65)}
  100%{transform:scale(1);background:rgba(255,255,255,.07);border-color:rgba(186,230,253,.22);box-shadow:none}
}
.icon-box{
  width:46px;height:46px;flex:0 0 46px;border-radius:11px;
  background:rgba(255,255,255,.10);border:1px solid rgba(255,255,255,.18);
  display:flex;align-items:center;justify-content:center;overflow:hidden;
}
.icon-box img{width:42px;height:42px;object-fit:contain;filter:drop-shadow(0 2px 4px rgba(0,0,0,.35))}
.icon-fallback{font-size:22px}
.info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.gname{
  font-size:19px;font-weight:800;color:#ffffff;line-height:1.2;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  text-shadow:0 1px 4px rgba(0,0,0,.55);
}
.geffect{
  font-size:14px;font-weight:700;line-height:1.2;color:#bae6fd;
}
.badge{
  flex:0 0 auto;padding:4px 10px;border-radius:999px;
  font-size:14px;font-weight:800;white-space:nowrap;letter-spacing:.3px;
}
.b-up{color:#e0f2fe;background:rgba(56,189,248,.28);border:1px solid rgba(125,211,252,.55)}
.b-down{color:#d1fae5;background:rgba(16,185,129,.25);border:1px solid rgba(110,231,183,.5)}
.b-box{color:#fce7f3;background:rgba(244,114,182,.28);border:1px solid rgba(249,168,212,.6)}
.b-clear{color:#fef3c7;background:rgba(245,158,11,.25);border:1px solid rgba(252,211,77,.55)}
.b-fire{color:#fff1f2;background:linear-gradient(135deg,rgba(244,63,94,.72),rgba(249,115,22,.65));border:1px solid rgba(253,164,175,.8);box-shadow:0 0 10px rgba(244,63,94,.38)}
.cnt{
  margin-left:5px;font-size:13px;font-weight:800;color:#f9a8d4;
  font-variant-numeric:tabular-nums;
}
</style></head><body>
<div class="menu-wrap" id="wrap">
  <div class="menu-head" id="head">
    <div class="menu-title"><span class="title-dot"></span><span>⚡ 礼物互动菜单</span></div>
    <div class="menu-sub" id="sub-tag">DG-LAB 4.0</div>
  </div>
  <div class="menu-grid" id="grid"></div>
</div>
<script>
const qs = new URLSearchParams(location.search);
const showCount = qs.get('count') !== '0';
if (qs.get('cols') === '2') document.getElementById('wrap').classList.add('cols-2');
if (qs.get('title') === '0') document.getElementById('head').style.display = 'none';
const sc = Number(qs.get('scale') || 1);
if (sc > 0 && sc !== 1) {
  document.getElementById('wrap').style.transform = 'scale(' + sc + ')';
  document.getElementById('wrap').style.transformOrigin = 'top left';
}
const lastSeenHit = {};
function fmtEffect(r) {
  switch (r.action) {
    case 'add_strength': return { label: '增加档位', tag: '+' + (r.value || 10) + ' 档', cls: 'b-up' };
    case 'sub_strength': return { label: '减少档位', tag: '-' + (r.value || 10) + ' 档', cls: 'b-down' };
    case 'add_time': return { label: '增加时间', tag: '+' + (r.value || 60) + ' 秒', cls: 'b-up' };
    case 'sub_time': return { label: '减少时间', tag: '-' + (r.value || 60) + ' 秒', cls: 'b-down' };
    case 'blindbox_time': return { label: '盲盒随机加时', tag: (r.minSeconds ?? 0) + '~' + (r.maxSeconds ?? 5) + ' 秒', cls: 'b-box' };
    case 'clear_strength': return { label: '清空档位与时间', tag: '归零', cls: 'b-clear' };
    case 'enable_b': return { label: '双通道同步', tag: '开B通道', cls: 'b-clear' };
    case 'full_fire': return { label: '火力全开', tag: '🔥 ' + (r.seconds || 30) + ' 秒', cls: 'b-fire' };
    default: return { label: r.name || '', tag: '触发', cls: 'b-up' };
  }
}
function esc(s){return String(s||'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
let lastSignature = '';
async function refresh() {
  try {
    const [cfg, st] = await Promise.all([
      fetch('/api/config').then(r => r.json()),
      fetch('/api/state').then(r => r.json()),
    ]);
    const rules = (cfg.rules || []).filter(r => r.enabled && (r.gifts || []).length > 0);
    const stats = st.giftStats || {};
    const sig = JSON.stringify(rules.map(r => [r.id, r.action, r.gifts, r.value, r.minSeconds, r.maxSeconds, r.seconds, r.strength]))
      + '|' + JSON.stringify(stats);
    if (sig === lastSignature) return;
    lastSignature = sig;

    const grid = document.getElementById('grid');
    grid.innerHTML = rules.map(r => {
      const g = String((r.gifts || [])[0] || '').trim();
      const ef = fmtEffect(r);
      const stat = stats[r.id] || { count: 0, lastHitAt: 0 };
      const isNewHit = stat.lastHitAt && stat.lastHitAt !== lastSeenHit[r.id];
      if (stat.lastHitAt) lastSeenHit[r.id] = stat.lastHitAt;
      const cntHtml = (showCount && stat.count > 0) ? '<span class="cnt">×' + stat.count + '</span>' : '';
      return '<div class="item' + (isNewHit ? ' hit' : '') + '">'
        + '<div class="icon-box"><img src="/api/gift-icon?name=' + encodeURIComponent(g) + '" onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'block\\'"><span class="icon-fallback" style="display:none">🎁</span></div>'
        + '<div class="info"><div class="gname">' + esc(g) + cntHtml + '</div><div class="geffect">' + esc(ef.label) + '</div></div>'
        + '<div class="badge ' + ef.cls + '">' + esc(ef.tag) + '</div>'
        + '</div>';
    }).join('');
  } catch {}
}
refresh();
setInterval(refresh, 700);
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CONSOLE_HTML);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/obs') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(OBS_HTML);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/menu') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(MENU_HTML);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/gift-icon') {
    const rawName = String(url.searchParams.get('name') || '').trim().replace(/[\\/:*?"<>|]/g, '');
    if (rawName) {
      for (const dir of GIFT_ICON_DIRS) {
        const p = path.join(dir, `${rawName}.png`);
        if (fs.existsSync(p)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
          res.end(fs.readFileSync(p));
          return;
        }
      }
    }
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...state, enabled: !!config.enabled }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(config));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/config') {
    const body = await readBody(req);
    config = { ...config, ...body };
    saveConfig(config);
    addLog('⚙️ 联动规则与波形已保存');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/event') {
    const body = await readBody(req);
    const result = await new Promise((resolve) => {
      eventQueue = eventQueue.then(() => handleIncomingEvent(body)).then(resolve).catch(() => resolve({ matched: false }));
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ...result }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/test') {
    const body = await readBody(req);
    await new Promise((resolve) => {
      eventQueue = eventQueue.then(async () => {
        const rule = (config.rules || []).find(r => r.id === body.ruleId);
        if (rule) await executeAction(rule, { user: '手动测试', gift: (rule.gifts && rule.gifts[0]) || rule.name, count: 1 });
      }).then(resolve).catch(resolve);
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    state.strength = 0;
    state.remainingSeconds = 0;
    state.fireRemainingSeconds = 0;
    state.bChannel = false;
    await applyChannelIntensity(V4Channel.A, 0);
    await applyChannelIntensity(V4Channel.B, 0);
    if (socket && state.clientId) {
      try { await socket.clearOperate(state.clientId); } catch {}
    }
    addLog('🛑 已执行一键急停：档位归零、倒计时清零、B通道关闭', 'safe');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/reconnect') {
    initSocket();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/adb-connect') {
    if (!state.qrText) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '中继尚未就绪' }));
      return;
    }
    const adbPath = 'E:\\gemini\\scrcpy\\scrcpy-win64-v5.0.1\\adb.exe';
    const runAdb = (args) => new Promise((resolve) => {
      execFile(adbPath, args, { timeout: 6000 }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err: err?.message || '' });
      });
    });
    const devCheck = await runAdb(['devices']);
    const hasDevice = devCheck.stdout.split(/\r?\n/).some(l => /\tdevice\b/.test(l));
    if (!hasDevice) {
      addLog('❌ 一键直连失败：未检测到通过 USB 数据线连接的手机', 'warn');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未检测到插线手机' }));
      return;
    }
    const deepLink = state.deepLink || state.qrText;
    const escaped = "'" + deepLink.replace(/'/g, "'\\''") + "'";
    const r1 = await runAdb(['shell', `am start -a android.intent.action.VIEW -d ${escaped} com.bjsm.dungeonlabs4`]);
    if (!r1.ok || /Error:/i.test(r1.stdout + r1.stderr)) {
      await runAdb(['shell', `am start -a android.intent.action.VIEW -d ${escaped}`]);
    }
    addLog('📱 已通过数据线向手机 DG-LAB 4.0 推送直连请求，请在手机端确认');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DG-LAB 4.0 Kit App running at http://127.0.0.1:${PORT}`);
  initSocket();
});
