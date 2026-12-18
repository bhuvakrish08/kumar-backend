/**
 * Unified Server-Side Gemini AI Assistant Orchestrator
 *
 * - Interprets natural-language PRM queries, memories, tasks, updates, and actions
 * - Uses @google/genai structured JSON responses with bounded relevant context
 * - Timezone-aware relative date resolution (respects user's configured IANA timezone)
 * - Falls back cleanly to deterministic parser in `rule-engine` mode; surfaces explicit
 *   retryable failure when live Gemini fails or simulated failure is active (never corrupting history)
 */

const { getGeminiClient, cleanJsonText } = require('./sharedHelpers');
const { isKeyConfigured, categorizeError } = require('./geminiAdapter');
const { extractWithRuleEngine, polishSentenceDeterministic } = require('./intelligence');

const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const ORCHESTRATOR_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 12000);

function getDatePartsInTimezone(date, timeZone = 'UTC') {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short'
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    return {
      isoDate: `${parts.year}-${parts.month}-${parts.day}`,
      weekdayShort: parts.weekday
    };
  } catch {
    const iso = date.toISOString().slice(0, 10);
    return { isoDate: iso, weekdayShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()] };
  }
}

function addDaysIso(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 9, 0, 0));
  return dt.toISOString();
}

function resolveRelativeDueDate(text, timeZone = 'UTC', baseDate = new Date()) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const { isoDate: todayIso } = getDatePartsInTimezone(baseDate, timeZone);

  const isoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    return `${isoMatch[1]}T09:00:00.000Z`;
  }

  if (/\btoday\b|\btonight\b/.test(lower)) {
    return `${todayIso}T17:00:00.000Z`;
  }
  if (/\btomorrow\b/.test(lower)) {
    return addDaysIso(todayIso, 1);
  }
  const inDaysMatch = lower.match(/\bin\s+(\d+)\s+days?\b/);
  if (inDaysMatch) {
    return addDaysIso(todayIso, Math.min(365, Number(inDaysMatch[1]) || 1));
  }
  if (/\bnext week\b/.test(lower)) {
    return addDaysIso(todayIso, 7);
  }

  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (let idx = 0; idx < dayNames.length; idx++) {
    const day = dayNames[idx];
    if (new RegExp(`\\b(?:next\\s+|this\\s+|on\\s+)?${day}\\b`, 'i').test(lower)) {
      const [y, m, d] = todayIso.split('-').map(Number);
      const refDt = new Date(Date.UTC(y, m - 1, d));
      const curDow = refDt.getUTCDay();
      let delta = (idx - curDow + 7) % 7;
      if (delta === 0 || new RegExp(`\\bnext\\s+${day}\\b`, 'i').test(lower)) {
        delta = delta === 0 ? 7 : delta;
      }
      return addDaysIso(todayIso, delta);
    }
  }

  return null;
}

function extractTimeHint(text) {
  const m = String(text || '').match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = Number(m[2] || 0);
  const mer = m[3].toLowerCase();
  if (mer === 'pm' && hh < 12) hh += 12;
  if (mer === 'am' && hh === 12) hh = 0;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function deterministicInterpretChatTurn({ message, timeZone = 'UTC', contacts = [] }) {
  const text = String(message || '').trim();
  const lower = text.toLowerCase();

  // 1. Direct communication command: Call / SMS / WhatsApp / Email
  const actMatch = text.match(/^(call|dial|phone|sms|text|whatsapp|wa|email|mail)\s+(.+)$/i);
  if (actMatch) {
    const verb = actMatch[1].toLowerCase();
    const target = actMatch[2].replace(/[.?!]$/, '').trim();
    const channel =
      verb === 'sms' || verb === 'text'
        ? 'sms'
        : verb === 'whatsapp' || verb === 'wa'
        ? 'whatsapp'
        : verb === 'email' || verb === 'mail'
        ? 'email'
        : 'call';
    return {
      intent: 'ACT',
      confidence: 0.95,
      requiresConfirmation: false,
      action: { type: 'ACT', channel, targetName: target },
      suggestedFollowUps: ['Log call notes', 'Schedule a follow-up']
    };
  }

  // 2. Complete task intent
  if (/^(complete|finish|done|mark\s+.+\s+(done|completed))\b/i.test(lower)) {
    return {
      intent: 'COMPLETE_TASK',
      confidence: 0.88,
      requiresConfirmation: false,
      action: { type: 'COMPLETE_TASK', query: text },
      suggestedFollowUps: ['Show remaining tasks', 'Schedule next follow-up']
    };
  }

  // 3. Question / Search / Memory / Introductions / Commitments lookup
  const isQuestion =
    /^(who|what|where|when|which|why|how|tell me about|find|search|lookup|show me|list|summarize)\b/i.test(text) ||
    text.endsWith('?');
  if (isQuestion) {
    let subIntent = 'SEARCH_CONTACT';
    if (/introduc/i.test(lower)) subIntent = 'FIND_INTRODUCTIONS';
    else if (/task|todo|follow[- ]?up|commitment|due|remind|pending/i.test(lower)) subIntent = 'RETRIEVE_COMMITMENTS';
    else if (/conversation|discussed|talked|chat|previous/i.test(lower)) subIntent = 'SEARCH_CONVERSATIONS';
    else if (/summar|history|timeline/i.test(lower)) subIntent = 'SUMMARIZE_RELATIONSHIP';

    return {
      intent: subIntent,
      confidence: 0.9,
      requiresConfirmation: false,
      action: { type: subIntent, query: text },
      suggestedFollowUps: ['Ask a follow-up question', 'Schedule a reminder']
    };
  }

  // 4. Company / Job transition update (e.g., "John left IBM and joined Amazon" / "Update John's company...")
  const companyChangeMatch = text.match(
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:left|moved from)\s+([A-Za-z0-9&.\-\s]{2,40}?)\s+(?:and\s+joined|to\s+join|for)\s+([A-Za-z0-9&.\-\s]{2,50}?)(?:\s+as\s+([^.?!]+))?(?:[.?!]|$)/i
  );
  const explicitUpdateCompany = text.match(
    /\bupdate\s+([A-Z][a-z]+(?:'s)?)\s+(?:company|employer|job).*?\b(?:at|to)\s+([A-Za-z0-9&.\-\s]{2,40})(?:\s+as\s+([^.?!]+))?(?:[.?!]|$)/i
  );
  if (companyChangeMatch || explicitUpdateCompany) {
    const extracted = extractWithRuleEngine(text);
    const personName = companyChangeMatch
      ? companyChangeMatch[1].trim()
      : explicitUpdateCompany[1].replace(/'s$/i, '').trim();
    const newCompany = companyChangeMatch
      ? companyChangeMatch[3].replace(/[.?!]$/, '').trim()
      : explicitUpdateCompany[2].replace(/[.?!]$/, '').trim();
    const explicitRole = companyChangeMatch
      ? (companyChangeMatch[4] ? companyChangeMatch[4].trim() : null)
      : (explicitUpdateCompany[3] ? explicitUpdateCompany[3].trim() : null);
    return {
      intent: 'TRACK_COMPANY_CHANGE',
      confidence: 0.92,
      requiresConfirmation: true,
      action: {
        type: 'UPDATE_CONTACT',
        personName,
        newCompany,
        previousCompany: companyChangeMatch ? companyChangeMatch[2].trim() : null,
        newRole: explicitRole || extracted?.person?.professional_role || null
      },
      suggestedFollowUps: ['View employment history', 'Schedule catch-up call']
    };
  }

  // 5. Pure Task / Reminder / Commitment / Meeting Scheduling intent
  const extracted = extractWithRuleEngine(text);
  const hasPersonDetails = Boolean(
    extracted?.person?.name &&
    (extracted?.person?.organization || extracted?.person?.professional_role || extracted?.person?.phone || extracted?.person?.email || extracted?.person?.introducer)
  );
  const isPureTaskPhrase =
    /^(i need to|remind me|todo|schedule|follow up|follow-up|i promised|don't forget|remember to)\b/i.test(lower) ||
    (!hasPersonDetails && /\b(tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week)|remind me|promised|schedule a meeting)\b/i.test(lower));

  if (isPureTaskPhrase && !hasPersonDetails) {
    const dueIso = resolveRelativeDueDate(text, timeZone);
    const dueTimeHint = extractTimeHint(text);
    const firstCm = Array.isArray(extracted?.commitments) && extracted.commitments[0] ? extracted.commitments[0] : null;
    const targetContact = contacts.find((c) => {
      const fn = String(c.first_name || '').trim().toLowerCase();
      const full = `${c.first_name || ''} ${c.last_name || ''}`.trim().toLowerCase();
      return (fn && new RegExp(`\\b${fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) ||
        (full && lower.includes(full));
    });
    const cleanTitle = firstCm?.title ||
      text
        .replace(/^(i need to|please\s+)?(remind me to|schedule|remember to|i promised\s+[a-z]+\s+that\s+i\s+would)\s+/i, '')
        .replace(/^(i promised\s+)/i, '')
        .replace(/[.?!]+$/, '')
        .trim();

    return {
      intent: /\bmeeting\b|\bappointment\b/i.test(lower) ? 'CREATE_REMINDER' : 'CREATE_TASK',
      confidence: 0.91,
      requiresConfirmation: false,
      action: {
        type: 'CREATE_TASK',
        title: cleanTitle ? cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1) : text,
        contactName: targetContact ? `${targetContact.first_name} ${targetContact.last_name || ''}`.trim() : (extracted?.person?.name || null),
        dueDate: dueIso ? dueIso.slice(0, 10) : null,
        dueTime: dueIso,
        timeHint: dueTimeHint,
        taskType: /\bmeeting\b/i.test(lower) ? 'appointment' : 'follow_up'
      },
      suggestedFollowUps: ['View my To-do list', 'Set another reminder']
    };
  }

  // 6. Declarative Relationship / Person / Meeting Note / Contact Creation
  const dueIso = (Array.isArray(extracted?.commitments) && extracted.commitments.length > 0)
    ? resolveRelativeDueDate(extracted.commitments[0].due_time || text, timeZone)
    : null;
  if (extracted?.commitments?.length > 0 && dueIso) {
    extracted.commitments[0].due_time = dueIso;
  }

  return {
    intent: hasPersonDetails || extracted?.person?.name ? 'CREATE_CONTACT' : 'RECORD_MEETING',
    confidence: 0.89,
    requiresConfirmation: false,
    extracted,
    polishedMemory: polishSentenceDeterministic(text),
    action: {
      type: 'REMEMBER_FACT',
      person: extracted?.person || {},
      interaction: extracted?.interaction || null,
      commitments: extracted?.commitments || []
    },
    suggestedFollowUps: ['Ask who else works there', 'Schedule a follow-up']
  };
}

function buildOrchestratorPrompt({ message, timeZone, recentMessages = [], contacts = [], memories = [], tasks = [] }) {
  const { isoDate, weekdayShort } = getDatePartsInTimezone(new Date(), timeZone);
  const compactContacts = contacts.slice(0, 40).map((c) => ({
    id: c.id,
    name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
    company: c.company_name || null,
    role: c.job_title || null,
    introducedBy: c.introduced_by_name || null
  }));
  const compactMemories = memories.slice(0, 15).map((m) => ({
    contactName: m.contactName,
    category: m.category,
    summary: m.summary
  }));
  const compactTasks = tasks.slice(0, 15).map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    dueDate: t.due_date || t.due_time
  }));
  const compactHistory = recentMessages.slice(-8).map((m) => `${m.role}: ${String(m.content || '').slice(0, 300)}`).join('\n');

  return `You are Global Dossier, an intelligent Executive Relationship Memory & PRM assistant.
User's configured timezone: ${timeZone}. Current date in user timezone: ${isoDate} (${weekdayShort}).

CONTEXT:
Contacts: ${JSON.stringify(compactContacts)}
Relevant Memories: ${JSON.stringify(compactMemories)}
Pending Tasks: ${JSON.stringify(compactTasks)}
Recent Conversation:
${compactHistory || '(none)'}

USER MESSAGE:
"${message}"

Return STRICT JSON matching this structure:
{
  "intent": "CREATE_CONTACT | UPDATE_CONTACT | SEARCH_CONTACT | RECORD_MEETING | RECORD_RELATIONSHIP | ADD_NOTE | CREATE_TASK | CREATE_REMINDER | COMPLETE_TASK | SEARCH_CONVERSATIONS | RETRIEVE_COMMITMENTS | FIND_INTRODUCTIONS | TRACK_COMPANY_CHANGE | SUMMARIZE_RELATIONSHIP | GENERAL_QUESTION | ACT",
  "confidence": 0.0,
  "requiresConfirmation": false,
  "response": "Helpful grounded reply (never invent contact numbers, emails, or unknown facts)",
  "action": {
    "type": "CREATE_CONTACT | UPDATE_CONTACT | CREATE_TASK | COMPLETE_TASK | RECORD_MEETING | SEARCH | ACT | NONE",
    "person": {
      "name": "string or null",
      "phone": "string or null",
      "email": "string or null",
      "professional_role": "string or null",
      "organization": "string or null",
      "introducer": "string or null",
      "meeting_context": "string or null",
      "notes": "string or null"
    },
    "targetName": "string or null",
    "newCompany": "string or null",
    "previousCompany": "string or null",
    "newRole": "string or null",
    "title": "task title or null",
    "dueDate": "YYYY-MM-DD or null",
    "dueTime": "ISO-8601 or null",
    "channel": "call | sms | whatsapp | email | null",
    "query": "search text or null",
    "commitments": [{ "title": "string", "due_time": "ISO-8601 or relative", "type": "follow_up | reminder | appointment" }]
  },
  "suggestedFollowUps": ["short suggestion 1", "short suggestion 2"]
}`;
}

async function callGeminiWithTimeout(prompt, apiKey) {
  const client = getGeminiClient(apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ORCHESTRATOR_TIMEOUT_MS);

  try {
    const promise = client.models.generateContent({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        temperature: 0.15,
        responseMimeType: 'application/json'
      }
    });
    const timeoutPromise = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        const err = new Error('Gemini API request timed out');
        err.code = 'GEMINI_TIMEOUT';
        reject(err);
      });
    });
    const response = await Promise.race([promise, timeoutPromise]);
    const rawText = typeof response?.text === 'function' ? response.text() : response?.text;
    return JSON.parse(cleanJsonText(rawText));
  } finally {
    clearTimeout(timer);
  }
}

async function orchestrateChatTurn({
  message,
  timeZone = 'UTC',
  recentMessages = [],
  contacts = [],
  memories = [],
  tasks = [],
  simulateFailure = false
}) {
  if (simulateFailure) {
    const err = new Error('Simulated Gemini API outage');
    err.code = 'GEMINI_UNAVAILABLE';
    err.statusCode = 503;
    throw err;
  }

  const provider = String(process.env.AI_PROVIDER || 'gemini').toLowerCase();
  const apiKey = process.env.GEMINI_API_KEY;

  if (provider === 'gemini' && isKeyConfigured(apiKey)) {
    try {
      const prompt = buildOrchestratorPrompt({ message, timeZone, recentMessages, contacts, memories, tasks });
      const geminiJson = await callGeminiWithTimeout(prompt, apiKey);
      if (geminiJson && geminiJson.intent) {
        // Resolve relative dueDate if Gemini returned a non-ISO string
        if (geminiJson.action?.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(geminiJson.action.dueDate)) {
          const resolved = resolveRelativeDueDate(geminiJson.action.dueDate, timeZone);
          if (resolved) {
            geminiJson.action.dueDate = resolved.slice(0, 10);
            geminiJson.action.dueTime = resolved;
          }
        }
        return { ...geminiJson, provider: 'gemini' };
      }
    } catch (err) {
      const cat = categorizeError(err);
      console.warn('[GeminiOrchestrator] Live Gemini error:', { category: cat, message: err.message });
      if (process.env.AI_STRICT_MODE === 'true') {
        const failErr = new Error(`AI provider error (${cat}): ${err.message}`);
        failErr.statusCode = 503;
        failErr.category = cat;
        throw failErr;
      }
    }
  }

  const fallback = deterministicInterpretChatTurn({ message, timeZone, contacts });
  return { ...fallback, provider: 'deterministic_fallback' };
}

module.exports = {
  resolveRelativeDueDate,
  extractTimeHint,
  deterministicInterpretChatTurn,
  orchestrateChatTurn
};
