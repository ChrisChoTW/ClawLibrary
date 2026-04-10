/**
 * HermesAdapter — maps Hermes Agent's directory structure to ClawLibrary's
 * resource partitions, providing the same snapshot interface as OpenClaw.
 *
 * Directory mapping:
 *   ~/.hermes/memories/         → memory
 *   ~/.hermes/skills/           → skills
 *   ~/.hermes/sessions/         → agent + chat
 *   ~/.hermes/cron/             → schedule
 *   ~/.hermes/logs/             → log + alarm
 *   ~/.hermes/config.yaml       → gateway
 *   ~/.hermes/pairing/          → gateway (devices)
 *   ~/.hermes/SOUL.md           → document
 *   ~/.hermes/state.db          → task_queues (SQLite — read via JSON export if available)
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const CHAT_MAX_MESSAGES = 30;

const RESOURCE_META = {
  document:    { label: 'Documents Archive', source: 'hermes memories + SOUL.md' },
  images:      { label: 'Images', source: 'hermes image_cache + audio_cache' },
  memory:      { label: 'Memory', source: '~/.hermes/memories/' },
  skills:      { label: 'Skills', source: '~/.hermes/skills/' },
  gateway:     { label: 'Interface Gateway', source: '~/.hermes/config.yaml + pairing' },
  log:         { label: 'Log', source: '~/.hermes/logs/' },
  mcp:         { label: 'Code Lab', source: '~/.hermes/hermes-agent/' },
  schedule:    { label: 'Scheduler Deck', source: '~/.hermes/cron/' },
  alarm:       { label: 'Errors', source: '~/.hermes/logs/errors.log' },
  agent:       { label: 'Run Dock', source: '~/.hermes/sessions/' },
  task_queues: { label: 'Task Queues', source: '~/.hermes/state.db' },
  break_room:  { label: 'Break Room', source: 'hermes idle state' }
};

const RESOURCE_IDS = Object.keys(RESOURCE_META);

async function safeStat(targetPath) {
  try { return await fs.stat(targetPath); } catch { return null; }
}

async function safeReadDir(targetPath) {
  try { return await fs.readdir(targetPath, { withFileTypes: true }); } catch { return []; }
}

async function safeJsonRead(targetPath, fallback) {
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    return JSON.parse(raw);
  } catch { return fallback; }
}

async function safeTextRead(targetPath, limit = 4000) {
  try {
    const handle = await fs.open(targetPath, 'r');
    try {
      const stat = await handle.stat();
      const bytesToRead = Math.min(limit, stat.size);
      const buffer = Buffer.alloc(bytesToRead);
      await handle.read(buffer, 0, bytesToRead, 0);
      return buffer.toString('utf8');
    } finally { await handle.close(); }
  } catch { return ''; }
}

function item(id, title, pathValue, updatedAt, meta = '', openPath = pathValue, sizeBytes = 0) {
  return { id, title, path: pathValue, openPath, updatedAt, meta, sizeBytes };
}

async function collectFileItems(dirPath, prefix, extensions = null, limit = 40) {
  const items = [];
  const entries = await safeReadDir(dirPath);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (extensions) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!extensions.has(ext)) continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    const stat = await safeStat(fullPath);
    if (!stat) continue;
    items.push(item(
      `${prefix}/${entry.name}`,
      entry.name,
      `${prefix}/${entry.name}`,
      stat.mtime.toISOString(),
      '',
      `${prefix}/${entry.name}`,
      stat.size
    ));
    if (items.length >= limit) break;
  }
  items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return items;
}

async function collectSkillItems(skillsDir, limit = 60) {
  const items = [];
  const categories = await safeReadDir(skillsDir);
  for (const cat of categories) {
    if (!cat.isDirectory()) continue;
    const catPath = path.join(skillsDir, cat.name);
    const skills = await safeReadDir(catPath);
    for (const skill of skills) {
      if (!skill.isDirectory()) continue;
      const skillPath = path.join(catPath, skill.name);
      const skillMd = path.join(skillPath, 'SKILL.md');
      const stat = await safeStat(skillMd).then((s) => s || safeStat(skillPath));
      items.push(item(
        `skills/${cat.name}/${skill.name}`,
        skill.name,
        `skills/${cat.name}/${skill.name}`,
        stat?.mtime?.toISOString() || '',
        cat.name
      ));
      if (items.length >= limit) break;
    }
    if (items.length >= limit) break;
  }
  return items;
}

/**
 * @param {object} config — clawlibraryConfig
 * @returns {import('./backend-adapter.mjs').BackendAdapter}
 */
export function createHermesAdapter(config) {
  const home = config.openclaw?.home || path.join(process.env.HOME || '', '.hermes');
  const workspace = config.openclaw?.workspace || home;
  const cacheRoot = path.join(home, 'cache');

  return {
    id: 'hermes',
    label: 'Hermes Agent',
    home,
    workspace,
    cacheRoot,

    resolvePath(pathValue) {
      const raw = String(pathValue || '').trim();
      if (!raw) return null;

      // Support both .openclaw/ (legacy) and .hermes/ prefixes
      if (raw.startsWith('.openclaw/') || raw.startsWith('.hermes/')) {
        const suffix = raw.includes('.openclaw/') ? raw.slice('.openclaw/'.length) : raw.slice('.hermes/'.length);
        return path.join(home, suffix);
      }
      if (raw.startsWith('memories/')) return path.join(home, raw);
      if (raw.startsWith('skills/')) return path.join(home, raw);
      if (raw.startsWith('sessions/')) return path.join(home, raw);
      if (raw.startsWith('logs/')) return path.join(home, raw);
      if (raw.startsWith('cron/')) return path.join(home, raw);
      if (raw.startsWith('workspace/')) return path.join(workspace, raw.slice('workspace/'.length));

      return path.join(home, raw);
    },

    async createSnapshot(opts = {}) {
      const { mock = false, includeItems = true, itemResourceIds = null, includeExcerpt = true } = opts;

      if (mock) {
        return buildMockSnapshot();
      }

      const now = Date.now();
      const generatedAt = new Date().toISOString();
      const shouldIncludeItemsFor = (id) => includeItems && (itemResourceIds === null || itemResourceIds.includes(id) || (new Set(itemResourceIds)).has(id));

      const resources = [];

      // ── Memory ──
      const memoriesDir = path.join(home, 'memories');
      const memoryEntries = await safeReadDir(memoriesDir);
      const memoryFiles = memoryEntries.filter((e) => e.isFile());
      const memoryStat = await latestMtime([memoriesDir]);
      resources.push({
        id: 'memory',
        ...RESOURCE_META.memory,
        status: isRecent(memoryStat, now) ? 'active' : 'idle',
        itemCount: memoryFiles.length,
        lastAccessAt: memoryStat,
        ...(shouldIncludeItemsFor('memory') ? { items: await collectFileItems(memoriesDir, 'memories') } : {})
      });

      // ── Documents (SOUL.md + migration files) ──
      const soulPath = path.join(home, 'SOUL.md');
      const soulStat = await safeStat(soulPath);
      const docItems = [];
      if (soulStat) {
        docItems.push(item('soul', 'SOUL.md', 'SOUL.md', soulStat.mtime.toISOString(), 'persona', 'SOUL.md', soulStat.size));
      }
      resources.push({
        id: 'document',
        ...RESOURCE_META.document,
        status: 'idle',
        itemCount: docItems.length,
        lastAccessAt: soulStat?.mtime?.toISOString() || null,
        ...(shouldIncludeItemsFor('document') ? { items: docItems } : {})
      });

      // ── Images (cache dirs) ──
      const imageCacheDir = path.join(home, 'image_cache');
      const imageEntries = await safeReadDir(imageCacheDir);
      const imageFiles = imageEntries.filter((e) => e.isFile());
      resources.push({
        id: 'images',
        ...RESOURCE_META.images,
        status: 'idle',
        itemCount: imageFiles.length,
        lastAccessAt: await latestMtime([imageCacheDir])
      });

      // ── Skills ──
      const skillsDir = path.join(home, 'skills');
      const skillCategories = await safeReadDir(skillsDir);
      let skillCount = 0;
      for (const cat of skillCategories) {
        if (cat.isDirectory()) {
          const skills = await safeReadDir(path.join(skillsDir, cat.name));
          skillCount += skills.filter((s) => s.isDirectory()).length;
        }
      }
      resources.push({
        id: 'skills',
        ...RESOURCE_META.skills,
        status: 'idle',
        itemCount: skillCount,
        lastAccessAt: await latestMtime([skillsDir]),
        ...(shouldIncludeItemsFor('skills') ? { items: await collectSkillItems(skillsDir) } : {})
      });

      // ── Gateway (config + pairing) ──
      const configPath = path.join(home, 'config.yaml');
      const configStat = await safeStat(configPath);
      const pairingDir = path.join(home, 'pairing');
      const pairingEntries = await safeReadDir(pairingDir);
      const gatewayItems = [];
      if (configStat) gatewayItems.push(item('config', 'config.yaml', 'config.yaml', configStat.mtime.toISOString(), 'main config'));
      const envPath = path.join(home, '.env');
      const envStat = await safeStat(envPath);
      if (envStat) gatewayItems.push(item('env', '.env', '.env', envStat.mtime.toISOString(), 'secrets'));
      const channelPath = path.join(home, 'channel_directory.json');
      const channelStat = await safeStat(channelPath);
      if (channelStat) gatewayItems.push(item('channels', 'channel_directory.json', 'channel_directory.json', channelStat.mtime.toISOString(), 'platforms'));
      resources.push({
        id: 'gateway',
        ...RESOURCE_META.gateway,
        status: isRecent(configStat?.mtime?.toISOString(), now) ? 'active' : 'idle',
        itemCount: gatewayItems.length + pairingEntries.length,
        lastAccessAt: configStat?.mtime?.toISOString() || null,
        ...(shouldIncludeItemsFor('gateway') ? { items: gatewayItems } : {})
      });

      // ── Logs ──
      const logsDir = path.join(home, 'logs');
      const logEntries = await safeReadDir(logsDir);
      const logFiles = logEntries.filter((e) => e.isFile());
      const logStat = await latestMtime([logsDir]);
      resources.push({
        id: 'log',
        ...RESOURCE_META.log,
        status: isRecent(logStat, now) ? 'active' : 'idle',
        itemCount: logFiles.length,
        lastAccessAt: logStat,
        ...(shouldIncludeItemsFor('log') ? { items: await collectFileItems(logsDir, 'logs') } : {})
      });

      // ── Schedule (cron) ──
      const cronDir = path.join(home, 'cron');
      const cronJobsPath = path.join(cronDir, 'jobs.json');
      const cronJobs = await safeJsonRead(cronJobsPath, { jobs: [] });
      const enabledJobs = Array.isArray(cronJobs.jobs) ? cronJobs.jobs.filter((j) => j && j.enabled) : [];
      const cronStat = await latestMtime([cronDir]);
      resources.push({
        id: 'schedule',
        ...RESOURCE_META.schedule,
        status: enabledJobs.length > 0 ? 'active' : 'idle',
        itemCount: enabledJobs.length,
        lastAccessAt: cronStat,
        ...(shouldIncludeItemsFor('schedule') ? {
          items: enabledJobs.map((j, i) => item(`cron-${i}`, j.name || j.prompt?.slice(0, 40) || `Job ${i}`, 'cron/jobs.json', j.updated_at || '', j.schedule || ''))
        } : {})
      });

      // ── Alarm (errors) ──
      const errLogPath = path.join(home, 'logs', 'errors.log');
      const errStat = await safeStat(errLogPath);
      const hasRecentErrors = errStat && (now - errStat.mtimeMs) < ACTIVE_WINDOW_MS;
      resources.push({
        id: 'alarm',
        ...RESOURCE_META.alarm,
        status: hasRecentErrors ? 'alert' : 'idle',
        itemCount: errStat ? 1 : 0,
        lastAccessAt: errStat?.mtime?.toISOString() || null
      });

      // ── Agent (sessions) ──
      const sessionsDir = path.join(home, 'sessions');
      const sessionsIndex = await safeJsonRead(path.join(sessionsDir, 'sessions.json'), {});
      const sessionCount = Object.keys(sessionsIndex).length;
      const sessionStat = await latestMtime([sessionsDir]);
      resources.push({
        id: 'agent',
        ...RESOURCE_META.agent,
        status: isRecent(sessionStat, now) ? 'active' : 'idle',
        itemCount: sessionCount,
        lastAccessAt: sessionStat,
        ...(shouldIncludeItemsFor('agent') ? {
          items: Object.entries(sessionsIndex).slice(0, 10).map(([key, sess]) =>
            item(key, sess.display_name || key, `sessions/${sess.session_id}`, sess.updated_at || '', sess.platform || ''))
        } : {})
      });

      // ── Task Queues ──
      const stateDbPath = path.join(home, 'state.db');
      const stateDbStat = await safeStat(stateDbPath);
      resources.push({
        id: 'task_queues',
        ...RESOURCE_META.task_queues,
        status: stateDbStat && (now - stateDbStat.mtimeMs) < ACTIVE_WINDOW_MS ? 'active' : 'idle',
        itemCount: 0,
        lastAccessAt: stateDbStat?.mtime?.toISOString() || null
      });

      // ── Code Lab (hermes-agent source) ──
      const hermesAgentDir = path.join(home, 'hermes-agent');
      const hermesAgentStat = await safeStat(hermesAgentDir);
      resources.push({
        id: 'mcp',
        ...RESOURCE_META.mcp,
        status: 'idle',
        itemCount: 0,
        lastAccessAt: hermesAgentStat?.mtime?.toISOString() || null
      });

      // ── Break Room ──
      resources.push({
        id: 'break_room',
        ...RESOURCE_META.break_room,
        status: 'idle',
        itemCount: 0,
        lastAccessAt: null
      });

      // ── Focus (determine which room the actor is in) ──
      const focus = determineFocus(resources, now);

      // ── Active agents from sessions ──
      const activeAgents = Object.entries(sessionsIndex)
        .filter(([, sess]) => sess.updated_at && (now - new Date(sess.updated_at).getTime()) < ACTIVE_WINDOW_MS)
        .slice(0, 6)
        .map(([id, sess]) => ({ id, label: sess.display_name || id, status: 'running' }));

      return {
        mode: 'live',
        generatedAt,
        resources,
        recentEvents: [],
        focus,
        activeAgents
      };
    },

    findResource(snapshot, resourceId) {
      return snapshot.resources.find((r) => r.id === resourceId) ?? null;
    },

    async getAgentFocuses() {
      // Hermes doesn't have subagent focus files; derive from active sessions
      const sessionsIndex = await safeJsonRead(path.join(home, 'sessions', 'sessions.json'), {});
      const now = Date.now();
      return Object.entries(sessionsIndex)
        .filter(([, sess]) => sess.updated_at && (now - new Date(sess.updated_at).getTime()) < ACTIVE_WINDOW_MS)
        .map(([id, sess]) => ({
          runId: id,
          resourceId: 'agent',
          detail: `${sess.display_name || 'Session'} (${sess.platform || 'unknown'})`
        }));
    },

    async getProcesses() {
      // Hermes tracks via gateway.pid + systemd, not a process registry file
      const pidPath = path.join(home, 'gateway.pid');
      const pidStat = await safeStat(pidPath);
      if (pidStat) {
        const pid = (await safeTextRead(pidPath, 100)).trim();
        return [{ id: 'gateway', label: 'Hermes Gateway', command: `PID ${pid}`, status: 'running', startedAt: pidStat.mtime.toISOString() }];
      }
      return [];
    },

    async getChatMessages() {
      return readHermesChat(path.join(home, 'sessions'));
    }
  };
}

// ── Helper functions ────────────────────────────────────────────────────

async function latestMtime(paths) {
  let latest = null;
  for (const p of paths) {
    const stat = await safeStat(p);
    if (stat) {
      const iso = stat.mtime.toISOString();
      if (!latest || iso > latest) latest = iso;
    }
  }
  return latest;
}

function isRecent(isoStr, now) {
  if (!isoStr) return false;
  const ts = new Date(isoStr).getTime();
  return !isNaN(ts) && (now - ts) < ACTIVE_WINDOW_MS;
}

function determineFocus(resources, now) {
  // Pick the most recently active resource
  let best = { resourceId: 'break_room', detail: 'Hermes is idle', reason: 'no recent activity' };
  let bestTime = 0;

  for (const r of resources) {
    if (r.status === 'alert') {
      return { resourceId: r.id, detail: `Alert in ${r.label}`, reason: 'alert detected' };
    }
    if (r.lastAccessAt) {
      const ts = new Date(r.lastAccessAt).getTime();
      if (ts > bestTime && isRecent(r.lastAccessAt, now)) {
        bestTime = ts;
        best = { resourceId: r.id, detail: `Active in ${r.label}`, reason: 'recent activity' };
      }
    }
  }
  return best;
}

function buildMockSnapshot() {
  const resources = RESOURCE_IDS.map((id) => ({
    id,
    ...RESOURCE_META[id],
    status: ['memory', 'agent', 'schedule'].includes(id) ? 'active' : 'idle',
    itemCount: Math.floor(Math.random() * 10) + 1,
    lastAccessAt: new Date(Date.now() - Math.random() * 3600000).toISOString()
  }));
  return {
    mode: 'mock',
    generatedAt: new Date().toISOString(),
    resources,
    recentEvents: [],
    focus: { resourceId: 'agent', detail: 'Mock: Hermes is thinking', reason: 'mock' },
    activeAgents: [{ id: 'mock-main', label: 'Hermes (mock)', status: 'running' }]
  };
}

// ── Hermes chat parser ──────────────────────────────────────────────────

async function readHermesChat(sessionsDir) {
  let files = [];
  try {
    const entries = await fs.readdir(sessionsDir);
    files = entries
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(sessionsDir, f));
  } catch { return []; }

  if (files.length === 0) return [];

  // Find most recently modified session file
  const stats = await Promise.all(files.map(async (f) => ({ f, mtime: (await fs.stat(f)).mtimeMs })));
  stats.sort((a, b) => b.mtime - a.mtime);
  const activeFile = stats[0].f;

  const raw = await fs.readFile(activeFile, 'utf8');
  const lines = raw.split('\n').filter(Boolean);

  const messages = [];
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    // Hermes session format: { role: "user"|"assistant", content: "..." } or tool/session_meta entries
    const role = obj.role || obj.message?.role;
    if (role !== 'user' && role !== 'assistant') continue;

    let rawText = '';
    const content = obj.content || obj.message?.content;
    if (typeof content === 'string') {
      rawText = content;
    } else if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'text' && c.text) { rawText = c.text; break; }
      }
    }
    if (!rawText.trim()) continue;

    // Clean up Telegram metadata if present
    let text = rawText;
    text = text.replace(/Sender \(untrusted metadata\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
    text = text.replace(/Conversation info \(untrusted metadata\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
    text = text.replace(/Replied message \(untrusted, for context\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
    text = text.replace(/^System:.*$/gm, '');
    text = text.trim();
    if (!text) continue;

    // Extract sender name from Telegram metadata
    let senderName = 'User';
    if (role === 'assistant') {
      senderName = 'Hermes';
    } else {
      const nameMatch = rawText.match(/Sender \(untrusted metadata\)[^`]*```json\s*(\{[^`]+\})/);
      if (nameMatch) {
        try {
          const parsed = JSON.parse(nameMatch[1]);
          senderName = (parsed.name || parsed.label || '').split(' ')[0] || 'User';
        } catch { /* ignore */ }
      }
    }

    messages.push({ role, text, senderName, timestamp: obj.timestamp || '' });
  }

  return messages.slice(-CHAT_MAX_MESSAGES);
}
