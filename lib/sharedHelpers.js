/**
 * Shared Pure Backend Helpers
 *
 * Consolidates stateless formatting, ISO date parsing, UID sanitization,
 * Gemini client caching, and markdown JSON cleanup across services and routes.
 */

const { GoogleGenAI } = require('@google/genai');

const geminiClientsByKey = new Map();

function getGeminiClient(apiKey) {
  let client = geminiClientsByKey.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({ apiKey });
    geminiClientsByKey.set(apiKey, client);
  }
  return client;
}

function cleanJsonText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.trim();
  if (cleaned.startsWith('```json')) {
    cleaned = cleaned.substring(7);
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.substring(3);
  }
  if (cleaned.endsWith('```')) {
    cleaned = cleaned.substring(0, cleaned.length - 3);
  }
  return cleaned.trim();
}

function cleanUid(uid, context = 'operations') {
  const s = String(uid || '').trim();
  if (!s) throw new Error(`Authenticated UID is required for ${context}`);
  return s;
}

function formatContactName(c) {
  if (!c) return '';
  return [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
}

function splitFullName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first_name: 'Unknown', last_name: null };
  if (parts.length === 1) return { first_name: parts[0], last_name: null };
  return { first_name: parts[0], last_name: parts.slice(1).join(' ') };
}

function parseIsoSafe(val, fieldName = 'date') {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val.toDate === 'function') {
    return val.toDate().toISOString();
  }
  const d = val instanceof Date ? val : new Date(String(val).trim());
  if (isNaN(d.getTime())) {
    const err = new Error(`Invalid date value for ${fieldName}`);
    err.statusCode = 400;
    throw err;
  }
  return d.toISOString();
}

function parseIsoOrNull(val) {
  if (!val) return null;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  const d = val instanceof Date ? val : new Date(String(val).trim());
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function parseTimeOrMax(val) {
  if (!val) return Number.MAX_SAFE_INTEGER;
  const t = new Date(val).getTime();
  return isNaN(t) ? Number.MAX_SAFE_INTEGER : t;
}

function toIsoIfTimestamp(val) {
  if (!val) return val;
  if (typeof val.toDate === 'function') {
    return val.toDate().toISOString();
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  return val;
}

module.exports = {
  getGeminiClient,
  cleanJsonText,
  cleanUid,
  formatContactName,
  splitFullName,
  parseIsoSafe,
  parseIsoOrNull,
  parseTimeOrMax,
  toIsoIfTimestamp
};
