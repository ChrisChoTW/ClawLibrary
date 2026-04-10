/**
 * OpenClawAdapter — wraps the existing openclaw-telemetry.mjs for backward compatibility.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createOpenClawSnapshot, findSnapshotResource, resolveOpenClawPath } from './openclaw-telemetry.mjs';

const CHAT_MAX_MESSAGES = 30;

/**
 * @param {object} config — clawlibraryConfig
 * @returns {import('./backend-adapter.mjs').BackendAdapter}
 */
export function createOpenClawAdapter(config) {
  const home = config.openclaw.home;
  const workspace = config.openclaw.workspace;
  const cacheRoot = path.join(home, 'cache');
  const sessionsDir = path.join(home, 'agents', 'main', 'sessions');

  return {
    id: 'openclaw',
    label: 'OpenClaw',
    home,
    workspace,
    cacheRoot,

    resolvePath(pathValue) {
      return resolveOpenClawPath(pathValue);
    },

    async createSnapshot(opts = {}) {
      return createOpenClawSnapshot(opts);
    },

    findResource(snapshot, resourceId) {
      return findSnapshotResource(snapshot, resourceId);
    },

    async getAgentFocuses() {
      const subagentsDir = path.join(home, 'subagents');
      const focuses = [];
      try {
        const entries = await fs.readdir(subagentsDir);
        const focusFiles = entries.filter((f) => f.startsWith('focus-') && f.endsWith('.json'));
        for (const file of focusFiles) {
          try {
            const raw = await fs.readFile(path.join(subagentsDir, file), 'utf8');
            const data = JSON.parse(raw);
            if (data.resourceId) {
              const runId = file.replace(/^focus-/, '').replace(/\.json$/, '');
              focuses.push({ runId, resourceId: data.resourceId, detail: data.detail });
              if (data.label) {
                focuses.push({ runId: data.label, resourceId: data.resourceId, detail: data.detail });
              }
            }
          } catch { /* skip malformed */ }
        }
      } catch { /* dir doesn't exist */ }
      return focuses;
    },

    async getProcesses() {
      const registryPath = path.join(home, 'exec-processes.json');
      try {
        const raw = await fs.readFile(registryPath, 'utf8');
        const all = JSON.parse(raw);
        return all.filter((p) => p.status === 'running');
      } catch {
        return [];
      }
    },

    async getChatMessages() {
      return readOpenClawChat(sessionsDir);
    }
  };
}

// ── Chat message parsing (moved from vite.config.ts) ────────────────────

function extractSenderName(rawText) {
  const match = rawText.match(/Sender \(untrusted metadata\)[^`]*```json\s*(\{[^`]+\})/);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      const full = parsed.name || parsed.label || '';
      const firstName = full.split(' ')[0];
      if (firstName) return firstName;
    } catch { /* ignore */ }
  }
  return 'User';
}

function cleanUserText(rawText) {
  let text = rawText.replace(/Conversation info \(untrusted metadata\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
  text = text.replace(/Sender \(untrusted metadata\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
  text = text.replace(/Replied message \(untrusted, for context\)[^\n]*\n```json[\s\S]*?```\n?/g, '');
  text = text.replace(/To send an image back[^\n]*\n?/g, '');
  text = text.replace(/^System:.*$/gm, '');
  text = text.replace(/\[Queued messages while agent was busy\][\s\S]*?---\s*Queued #\d+\s*/g, '');
  text = text.replace(/\[media attached:[^\]]*\]\s*/g, '');
  text = text.replace(/<media:[^>]+>/g, '[audio]');
  if (!text && rawText.includes('media attached')) text = '[audio]';
  return text.trim();
}

function extractSonioxTranscription(toolResultText) {
  let i = 0;
  while (i < toolResultText.length) {
    const start = toolResultText.indexOf('{', i);
    if (start === -1) break;
    let depth = 0;
    let end = -1;
    for (let k = start; k < toolResultText.length; k++) {
      if (toolResultText[k] === '{') depth++;
      else if (toolResultText[k] === '}') {
        depth--;
        if (depth === 0) { end = k; break; }
      }
    }
    if (end === -1) break;
    const jsonStr = toolResultText.slice(start, end + 1);
    try {
      const parsed = JSON.parse(jsonStr);
      if (
        typeof parsed.text === 'string' &&
        parsed.text.trim().length > 5 &&
        (Array.isArray(parsed.tokens) || typeof parsed.id === 'string')
      ) {
        return parsed.text.trim();
      }
    } catch { /* skip */ }
    i = end + 1;
  }
  return null;
}

async function readOpenClawChat(sessionsDir) {
  let files = [];
  try {
    const entries = await fs.readdir(sessionsDir);
    files = entries
      .filter((f) => f.endsWith('.jsonl') && !f.includes('.reset') && !f.includes('.deleted'))
      .map((f) => path.join(sessionsDir, f));
  } catch { return []; }

  if (files.length === 0) return [];

  const stats = await Promise.all(files.map(async (f) => ({ f, mtime: (await fs.stat(f)).mtimeMs })));
  stats.sort((a, b) => b.mtime - a.mtime);
  const activeFile = stats[0].f;

  const raw = await fs.readFile(activeFile, 'utf8');
  const lines = raw.split('\n').filter(Boolean);

  const entries = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line)); } catch { /* skip */ }
  }

  const messages = [];
  for (let i = 0; i < entries.length; i++) {
    const obj = entries[i];
    const msg = obj.message;
    if (!msg) continue;
    const role = msg.role;
    if (role !== 'user' && role !== 'assistant') continue;

    let rawText = '';
    const content = msg.content;
    if (typeof content === 'string') {
      rawText = content;
    } else if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'text' && c.text) { rawText = c.text; break; }
      }
    }
    if (!rawText.trim()) continue;

    if (role === 'user') {
      const senderName = extractSenderName(rawText);
      let text = cleanUserText(rawText);
      if (!text) continue;

      if (text.includes('[audio]')) {
        for (let j = i + 1; j < Math.min(i + 25, entries.length); j++) {
          const nextMsg = entries[j].message;
          if (!nextMsg) continue;
          if (nextMsg.role === 'user') break;
          if (nextMsg.role === 'toolResult') {
            const nc = nextMsg.content;
            const toolTexts = [];
            if (Array.isArray(nc)) {
              for (const c of nc) { if (c.type === 'text' && c.text) toolTexts.push(c.text); }
            } else if (typeof nc === 'string') {
              toolTexts.push(nc);
            }
            for (const t of toolTexts) {
              const structured = extractSonioxTranscription(t);
              if (structured) { text = text.replace('[audio]', `🎙 "${structured}"`); break; }
              const trimmed = t.trim();
              if (trimmed.length > 10 && trimmed.length < 1000 && !trimmed.startsWith('{') && !trimmed.startsWith('/') && !trimmed.includes('FILE_ID') && !trimmed.includes('TX_ID') && !trimmed.includes('Successfully') && !trimmed.includes('\n')) {
                text = text.replace('[audio]', `🎙 "${trimmed}"`);
                break;
              }
            }
            if (!text.includes('[audio]')) break;
          }
        }
      }
      messages.push({ role: 'user', text, senderName, timestamp: obj.timestamp ?? '' });
    } else {
      const text = rawText.trim();
      if (!text) continue;
      messages.push({ role: 'assistant', text, senderName: 'ClawBot', timestamp: obj.timestamp ?? '' });
    }
  }
  return messages.slice(-CHAT_MAX_MESSAGES);
}
