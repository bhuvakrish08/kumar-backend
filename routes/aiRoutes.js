/**
 * Unified AI Assistant Orchestration Routes (/api/v1/ai)
 *
 * - POST /api/v1/ai/chat
 *     1. Authenticates user via Firebase Auth token (`requireAuth`)
 *     2. Persists user message BEFORE invoking Gemini (`idempotencyKey` prevents duplicates)
 *     3. Loads bounded conversation context, relevant contacts, memories & tasks
 *     4. Invokes server-side Gemini orchestrator
 *     5. Validates proposed actions strictly against user's Firestore data
 *     6. Persists assistant message cleanly (or failed retryable state if Gemini errors)
 * - POST /api/v1/ai/action
 *     Executes confirmed proposed actions idempotently via `ai_action_logs`
 * - GET /api/v1/ai/suggestions
 *     Returns starter prompts + contextual follow-up chips
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const { requireAuth } = require('../middleware/verifyFirebaseToken');
const { orchestrateChatTurn, resolveRelativeDueDate } = require('../lib/geminiOrchestrator');
const { resolveIdentity } = require('../lib/identityResolution');
const { splitFullName } = require('../lib/sharedHelpers');
const { interpretAskQuery } = require('../lib/askInterpreter');
const { dispatchAskRetrievalFirestore } = require('../src/services/firestore/firestoreAskService');
const firestoreService = require('../src/services/firestore/firestoreService');
const conversationService = require('../src/services/firestore/conversationService');
const memoryService = require('../src/services/firestore/memoryService');

const STARTER_PROMPTS = [
  {
    id: 'susan_chen',
    label: 'Susan Chen (New Person)',
    text: 'Met Susan Chen at dinner yesterday. She is the VP International at XYZ Beauty. Michael introduced us. Her mobile is +1 201-555-1212.'
  },
  {
    id: 'bob_smith',
    label: 'Bob Smith (Duplicate Guard)',
    text: 'Met Bob Smith today at TechVentures. His mobile is +1 415-555-8899. Email is bob@techventures.com.'
  },
  {
    id: 'ambiguous_michael',
    label: 'Ambiguous Michael',
    text: 'Had coffee with Michael to discuss partnership opportunities.'
  },
  {
    id: 'john_doe',
    label: 'John Doe: IBM → Amazon',
    text: 'John left IBM and joined Amazon.'
  },
  {
    id: 'find_investor',
    label: 'Find Investor',
    text: 'Who was the technology investor I met coming back from California?'
  },
  {
    id: 'call_marcus',
    label: 'Call Action',
    text: 'Call Marcus.'
  }
];

function findMatchingContacts(contacts, queryName) {
  const q = String(queryName || '').trim().toLowerCase();
  if (!q) return [];
  const exact = contacts.filter((c) => {
    const full = `${c.first_name || ''} ${c.last_name || ''}`.trim().toLowerCase();
    const fn = String(c.first_name || '').trim().toLowerCase();
    return full === q || fn === q;
  });
  if (exact.length > 0) return exact;
  return contacts.filter((c) => {
    const full = `${c.first_name || ''} ${c.last_name || ''}`.trim().toLowerCase();
    const nick = String(c.nickname || '').trim().toLowerCase();
    return full.includes(q) || nick.includes(q);
  });
}

// GET /api/v1/ai/suggestions
router.get('/suggestions', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const tasks = await firestoreService.listCommitments(userId, { status: 'OPEN', limit: 20 });
    const pendingTasks = tasks.slice(0, 3);
    const dynamicFollowUps = pendingTasks.map((t) => `Remind status of "${t.title}"`);
    return res.json({
      starterPrompts: STARTER_PROMPTS,
      contextualSuggestions: dynamicFollowUps
    });
  } catch (err) {
    console.error('AI suggestions error:', err);
    return res.status(500).json({ error: 'Failed to load suggestions' });
  }
});

// POST /api/v1/ai/chat
router.post('/chat', requireAuth, async (req, res) => {
  const uid = req.user.uid;
  const userId = req.user.id;
  const userTimezone = req.user.timezone || 'UTC';
  const {
    conversationId = null,
    message,
    idempotencyKey = null,
    contactId = null,
    simulateFailure = false
  } = req.body || {};

  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  const cleanMessage = message.trim();
  const effectiveKey = String(idempotencyKey || `key_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim();

  // 1. Persist user message atomically BEFORE invoking Gemini (never lost if Gemini fails)
  let persistRes;
  try {
    persistRes = await conversationService.persistUserMessageIdempotent(uid, conversationId, {
      content: cleanMessage,
      idempotencyKey: effectiveKey,
      contactId: contactId || null
    });
  } catch (err) {
    console.error('Failed to persist user message:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to save message' });
  }

  const activeConv = persistRes.conversation;
  const userMsg = persistRes.userMessage;

  // Return cached idempotent response cleanly if this exact submission already succeeded
  if (persistRes.isDuplicate && persistRes.existingAssistantMessage) {
    return res.status(200).json({
      conversation: activeConv,
      userMessage: userMsg,
      assistantMessage: persistRes.existingAssistantMessage,
      idempotentReplay: true
    });
  }

  try {
    // 2. Load bounded context + idempotent action state concurrently
    const [msgHistoryRes, contacts, tasks, memories, priorAction] = await Promise.all([
      conversationService.listMessages(uid, activeConv.id, { limit: 12, direction: 'desc' }),
      firestoreService.listAllContacts(userId),
      firestoreService.listCommitments(userId, { limit: 100 }),
      memoryService.searchRelevantMemories(uid, { queryText: cleanMessage, contactIds: contactId ? [contactId] : [], limit: 15 }),
      memoryService.getActionLogByIdempotencyKey(uid, effectiveKey)
    ]);

    const recentMessages = [...(msgHistoryRes.messages || [])].reverse();
    const shouldSimulateFailure =
      Boolean(simulateFailure) ||
      (process.env.ALLOW_AI_FAILURE_SIMULATION === 'true' && req.headers['x-simulate-gemini-failure'] === 'true');

    // 3. Call Gemini orchestrator
    const aiPlan = await orchestrateChatTurn({
      message: cleanMessage,
      timeZone: userTimezone,
      recentMessages,
      contacts,
      memories,
      tasks: tasks.filter((t) => t.status !== 'COMPLETED' && t.status !== 'CANCELLED').slice(0, 15),
      simulateFailure: shouldSimulateFailure
    });

    let assistantText = aiPlan.response || '';
    const actionMetadata = {
      intent: aiPlan.intent,
      provider: aiPlan.provider,
      suggestedFollowUps: aiPlan.suggestedFollowUps || [],
      createdContact: null,
      updatedContact: null,
      createdTask: null,
      completedTask: null,
      savedMemories: [],
      answerData: null,
      confirmationRequired: null,
      communicationAction: null
    };

    if (priorAction && priorAction.status === 'executed') {
      actionMetadata.idempotentActionReused = true;
      if (priorAction.resultRef) {
        Object.assign(actionMetadata, priorAction.resultRef);
      }
      assistantText = assistantText || 'Your previous action was already applied cleanly.';
    } else {
      const intent = aiPlan.intent;
      const act = aiPlan.action || {};

      // A. ACT (Call / SMS / WhatsApp / Email)
      if (intent === 'ACT') {
        const target = act.targetName || cleanMessage.replace(/^(call|dial|phone|sms|text|whatsapp|wa|email|mail)\s+/i, '').trim();
        const matches = findMatchingContacts(contacts, target);
        if (matches.length === 1) {
          const c = matches[0];
          const ch = act.channel || 'call';
          actionMetadata.communicationAction = { channel: ch, contact: c };
          assistantText = `Ready to ${ch} ${c.first_name} ${c.last_name || ''}`.trim() + '.';
        } else if (matches.length > 1) {
          actionMetadata.confirmationRequired = {
            type: 'DISAMBIGUATE_ACT',
            channel: act.channel || 'call',
            targetName: target,
            candidates: matches.slice(0, 5)
          };
          assistantText = `I found multiple contacts matching "${target}". Which one would you like to ${act.channel || 'contact'}?`;
        } else {
          assistantText = `I couldn't find "${target}" in your People directory yet.`;
        }
      }

      // B. CREATE_TASK / CREATE_REMINDER
      else if (intent === 'CREATE_TASK' || intent === 'CREATE_REMINDER') {
        const targetName = act.contactName || act.person?.name || null;
        let linkedContact = contactId ? contacts.find((c) => String(c.id) === String(contactId)) : null;
        let ambiguousCandidates = [];
        if (!linkedContact && targetName) {
          const found = findMatchingContacts(contacts, targetName);
          if (found.length === 1) linkedContact = found[0];
          else if (found.length > 1) ambiguousCandidates = found;
        }

        if (ambiguousCandidates.length > 1) {
          const proposed = {
            actionType: 'CREATE_TASK',
            title: act.title || cleanMessage,
            dueDate: act.dueDate || null,
            dueTime: act.dueTime || resolveRelativeDueDate(cleanMessage, userTimezone),
            taskType: act.taskType || 'follow_up'
          };
          const logEntry = await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'PROPOSE_TASK_DISAMBIGUATION',
            status: 'proposed',
            proposedPayload: proposed
          });
          actionMetadata.confirmationRequired = {
            type: 'DISAMBIGUATE_TASK_CONTACT',
            actionLogId: logEntry.id,
            candidates: ambiguousCandidates.slice(0, 5),
            proposed
          };
          assistantText = `Multiple contacts match "${targetName}". Select which contact to link this task to.`;
        } else {
          const dueIso = act.dueTime || resolveRelativeDueDate(cleanMessage, userTimezone);
          const taskTitle = act.title || cleanMessage;
          const createdTask = await firestoreService.createCommitment(userId, {
            contact_id: linkedContact ? linkedContact.id : null,
            type: act.taskType || (intent === 'CREATE_REMINDER' ? 'appointment' : 'follow_up'),
            title: taskTitle,
            details: cleanMessage,
            description: cleanMessage,
            due_date: act.dueDate || (dueIso ? dueIso.slice(0, 10) : null),
            due_time: dueIso,
            status: 'OPEN',
            source_conversation_id: activeConv.id,
            source_message_id: userMsg.id,
            idempotency_key: `task_${effectiveKey}`
          });

          actionMetadata.createdTask = createdTask;
          const postTaskWrites = [
            memoryService.recordActionLog(uid, {
              idempotencyKey: effectiveKey,
              conversationId: activeConv.id,
              messageId: userMsg.id,
              intent,
              actionType: 'CREATE_TASK',
              status: 'executed',
              resultRef: { createdTask }
            })
          ];
          if (linkedContact) {
            postTaskWrites.push(
              memoryService.saveMemory(uid, {
                contactId: linkedContact.id,
                contactName: `${linkedContact.first_name} ${linkedContact.last_name || ''}`.trim(),
                category: 'commitment',
                summary: taskTitle,
                sourceConversationId: activeConv.id,
                sourceMessageId: userMsg.id,
                idempotencyKey: `mem_task_${effectiveKey}`
              })
            );
          }
          await Promise.all(postTaskWrites);

          assistantText = linkedContact
            ? `Task created successfully: "${createdTask.title}" linked to ${linkedContact.first_name} ${linkedContact.last_name || ''}`.trim() +
              (createdTask.due_date ? ` (Due: ${createdTask.due_date}).` : '.')
            : `Task created successfully: "${createdTask.title}"` +
              (createdTask.due_date ? ` (Due: ${createdTask.due_date}).` : '.');
        }
      }

      // C. COMPLETE_TASK
      else if (intent === 'COMPLETE_TASK') {
        const pending = tasks.filter((t) => t.status !== 'COMPLETED' && t.status !== 'CANCELLED');
        const qLower = cleanMessage.toLowerCase();
        const match = pending.find((t) => {
          const titleLower = String(t.title || '').toLowerCase();
          const cName = `${t.first_name || ''} ${t.last_name || ''}`.trim().toLowerCase();
          return (cName && qLower.includes(cName)) || titleLower.split(/\s+/).some((w) => w.length > 3 && qLower.includes(w));
        });
        if (match) {
          const updated = await firestoreService.updateCommitment(userId, match.id, { status: 'COMPLETED' });
          actionMetadata.completedTask = updated;
          await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'COMPLETE_TASK',
            status: 'executed',
            resultRef: { completedTask: updated }
          });
          assistantText = `Marked task "${updated.title}" as completed.`;
        } else {
          assistantText = 'Which pending task would you like me to mark as completed?';
        }
      }

      // D. TRACK_COMPANY_CHANGE / UPDATE_CONTACT
      else if (intent === 'TRACK_COMPANY_CHANGE' || intent === 'UPDATE_CONTACT') {
        const pName = act.personName || act.person?.name || '';
        const matches = findMatchingContacts(contacts, pName);
        const proposed = {
          actionType: 'UPDATE_CONTACT_COMPANY',
          personName: pName,
          newCompany: act.newCompany || act.person?.organization || null,
          previousCompany: act.previousCompany || null,
          newRole: act.newRole || act.person?.professional_role || null
        };

        if (matches.length === 1 && !aiPlan.requiresConfirmation) {
          const c = matches[0];
          const updated = await firestoreService.updateContact(
            userId,
            c.id,
            {
              company_name: proposed.newCompany || c.company_name,
              job_title: proposed.newRole || c.job_title
            },
            c.source_names_array || []
          );
          actionMetadata.updatedContact = updated;
          const mem = await memoryService.saveMemory(uid, {
            contactId: updated.id,
            contactName: `${updated.first_name} ${updated.last_name || ''}`.trim(),
            category: 'employment',
            company: proposed.newCompany,
            roleTitle: proposed.newRole,
            summary: cleanMessage,
            sourceConversationId: activeConv.id,
            sourceMessageId: userMsg.id,
            idempotencyKey: `mem_emp_${effectiveKey}`
          });
          if (mem) actionMetadata.savedMemories.push(mem);
          assistantText = `Updated ${updated.first_name} ${updated.last_name || ''}'s company to ${updated.company_name} (previous employment preserved in history).`;
        } else if (matches.length >= 1) {
          const logEntry = await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'PROPOSE_CONTACT_UPDATE',
            status: 'proposed',
            proposedPayload: { ...proposed, targetContactId: matches.length === 1 ? matches[0].id : null }
          });
          actionMetadata.confirmationRequired = {
            type: matches.length > 1 ? 'DISAMBIGUATE_CONTACT_UPDATE' : 'CONFIRM_CONTACT_UPDATE',
            actionLogId: logEntry.id,
            candidates: matches.slice(0, 5),
            proposed
          };
          assistantText = matches.length > 1
            ? `I found ${matches.length} contacts matching "${pName}". Please confirm which person changed companies.`
            : `Confirm updating ${matches[0].first_name} ${matches[0].last_name || ''} to ${proposed.newCompany}${proposed.previousCompany ? ` (preserving ${proposed.previousCompany} in employment history)` : ''}?`;
        } else {
          assistantText = `I couldn't find "${pName}" in your contacts. Would you like to add them first?`;
        }
      }

      // E. SEARCH / MEMORY / QUESTIONS / INTRODUCTIONS / CONVERSATION RETRIEVAL
      else if (
        [
          'SEARCH_CONTACT',
          'FIND_INTRODUCTIONS',
          'RETRIEVE_COMMITMENTS',
          'SEARCH_CONVERSATIONS',
          'SUMMARIZE_RELATIONSHIP',
          'GENERAL_QUESTION'
        ].includes(intent)
      ) {
        const [askResult, convMatches] = await Promise.all([
          dispatchAskRetrievalFirestore(userId, interpretAskQuery(cleanMessage, contacts), cleanMessage, { preloadedContacts: contacts }),
          conversationService.searchConversationsAndMessages(uid, cleanMessage, { limit: 5 })
        ]);

        const memHits = memories.slice(0, 5);
        actionMetadata.answerData = {
          ...askResult,
          memoryMatches: memHits,
          conversationMatches: convMatches.filter((cm) => String(cm.conversationId) !== String(activeConv.id))
        };

        if (askResult?.primary_contact && askResult.answer && !askResult.answer.startsWith('No matching')) {
          assistantText = askResult.answer;
        } else if (memHits.length > 0) {
          assistantText = memHits
            .map((m) => `• ${m.summary}${m.contactName ? ` (${m.contactName})` : ''}`)
            .join('\n');
        } else if (convMatches.length > 0 && convMatches[0].matchedMessages?.length > 0) {
          assistantText = `From previous conversation "${convMatches[0].title}":\n` +
            convMatches[0].matchedMessages.map((mm) => `- ${mm.content}`).join('\n');
        } else {
          assistantText = askResult?.answer || aiPlan.response || 'I could not find a matching record in your Dossier.';
        }
      }

      // F. CREATE_CONTACT / RECORD_MEETING / RECORD_RELATIONSHIP / ADD_NOTE
      else {
        const p = act.person || aiPlan.extracted?.person || {};
        const nameParts = splitFullName(p.name);
        const targetContact = contactId ? contacts.find((c) => String(c.id) === String(contactId)) : null;

        let identityRes = null;
        if (!targetContact && p.name) {
          identityRes = resolveIdentity(p, contacts, {});
        }
        const dupMatches = (!targetContact && p.name)
          ? await firestoreService.checkDuplicateContacts(userId, {
              first_name: nameParts.first_name,
              last_name: nameParts.last_name,
              primary_email: p.email,
              mobile_phone: p.phone,
              company_name: p.organization,
              preloadedContacts: contacts
            })
          : [];

        if (!targetContact && identityRes?.decision === 'AMBIGUOUS' && identityRes.candidate_contacts?.length > 1) {
          const logEntry = await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'DISAMBIGUATE_MEETING_CONTACT',
            status: 'proposed',
            proposedPayload: { rawContent: cleanMessage, person: p }
          });
          actionMetadata.confirmationRequired = {
            type: 'DISAMBIGUATE_CONTACT',
            actionLogId: logEntry.id,
            targetName: p.name,
            candidates: identityRes.candidate_contacts.slice(0, 5),
            proposed: { rawContent: cleanMessage, person: p }
          };
          assistantText = `I found multiple contacts named ${p.name}. Which one were you referring to?`;
        } else if (!targetContact && (dupMatches.length > 0 || identityRes?.decision === 'MATCH')) {
          const matched = dupMatches[0]?.contact || contacts.find((c) => String(c.id) === String(identityRes?.matched_contact?.id));
          const logEntry = await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'CONFIRM_DUPLICATE_OR_UPDATE',
            status: 'proposed',
            proposedPayload: {
              matchedContactId: matched?.id || null,
              rawContent: cleanMessage,
              person: p,
              commitments: act.commitments || aiPlan.extracted?.commitments || []
            }
          });
          actionMetadata.confirmationRequired = {
            type: 'DUPLICATE_GUARD',
            actionLogId: logEntry.id,
            reasons: dupMatches[0]?.reasons || ['existing_match'],
            matchedContact: matched,
            proposed: { person: p, rawContent: cleanMessage }
          };
          assistantText = `Duplicate protection: "${matched?.first_name} ${matched?.last_name || ''}" already exists${matched?.company_name ? ` (${matched.company_name})` : ''}. Confirm to attach this note & update their details, or create a separate person.`;
        } else if (!targetContact && p.name) {
          // Safe clear new person creation
          let introducerId = null;
          if (p.introducer) {
            const introMatches = findMatchingContacts(contacts, p.introducer);
            if (introMatches.length === 1) introducerId = introMatches[0].id;
          }
          const created = await firestoreService.createContact(
            userId,
            {
              first_name: nameParts.first_name,
              last_name: nameParts.last_name,
              company_name: p.organization || null,
              job_title: p.professional_role || null,
              mobile_phone: p.phone || null,
              primary_phone: p.phone || null,
              primary_email: p.email || null,
              introduced_by_name: p.introducer || null,
              introduced_by_contact_id: introducerId,
              met_context: p.meeting_context || null,
              how_we_met_notes: cleanMessage,
              personal_notes: p.notes || cleanMessage
            },
            aiPlan.extracted?.sources || (p.organization ? [p.organization] : [])
          );
          actionMetadata.createdContact = created;

          const pendingCms = act.commitments || aiPlan.extracted?.commitments || [];
          const hasPendingTask = pendingCms.length > 0 && pendingCms[0]?.title;
          const cm = hasPendingTask ? pendingCms[0] : null;
          const cmDue = cm ? (cm.due_time || resolveRelativeDueDate(cleanMessage, userTimezone)) : null;

          const [, mem, createdTask] = await Promise.all([
            firestoreService.addInteraction(userId, created.id, {
              interaction_type: aiPlan.extracted?.interaction?.type || 'Meeting',
              details: p.meeting_context || cleanMessage,
              occurred_at: new Date().toISOString()
            }).catch(() => {}),
            memoryService.saveMemory(uid, {
              contactId: created.id,
              contactName: `${created.first_name} ${created.last_name || ''}`.trim(),
              category: p.introducer ? 'introduction' : 'meeting',
              company: created.company_name,
              roleTitle: created.job_title,
              introducedBy: p.introducer || null,
              summary: `${created.first_name} ${created.last_name || ''}`.trim() +
                (created.job_title ? `, ${created.job_title}` : '') +
                (created.company_name ? ` at ${created.company_name}` : '') +
                (p.introducer ? ` — introduced by ${p.introducer}` : '') +
                (p.meeting_context ? ` (${p.meeting_context})` : ''),
              sourceConversationId: activeConv.id,
              sourceMessageId: userMsg.id,
              idempotencyKey: `mem_new_${effectiveKey}`
            }),
            hasPendingTask
              ? firestoreService.createCommitment(userId, {
                  contact_id: created.id,
                  type: cm.type || 'follow_up',
                  title: cm.title,
                  details: cleanMessage,
                  due_date: cmDue ? cmDue.slice(0, 10) : null,
                  due_time: cmDue,
                  status: 'OPEN',
                  source_conversation_id: activeConv.id,
                  source_message_id: userMsg.id,
                  idempotency_key: `task_${effectiveKey}`
                })
              : Promise.resolve(null)
          ]);
          if (mem) actionMetadata.savedMemories.push(mem);
          if (createdTask) actionMetadata.createdTask = createdTask;

          await memoryService.recordActionLog(uid, {
            idempotencyKey: effectiveKey,
            conversationId: activeConv.id,
            messageId: userMsg.id,
            intent,
            actionType: 'CREATE_CONTACT',
            status: 'executed',
            resultRef: { createdContact: created, createdTask: actionMetadata.createdTask }
          });

          assistantText = `Saved ${created.first_name} ${created.last_name || ''}`.trim() +
            (created.company_name ? ` (${created.company_name})` : '') +
            ' to your People & Memories.' +
            (actionMetadata.createdTask ? ` Also created follow-up task: "${actionMetadata.createdTask.title}".` : '');
        } else if (targetContact) {
          const [, mem] = await Promise.all([
            firestoreService.addInteraction(userId, targetContact.id, {
              interaction_type: 'Note',
              details: cleanMessage,
              occurred_at: new Date().toISOString()
            }),
            memoryService.saveMemory(uid, {
              contactId: targetContact.id,
              contactName: `${targetContact.first_name} ${targetContact.last_name || ''}`.trim(),
              category: 'note',
              summary: cleanMessage,
              sourceConversationId: activeConv.id,
              sourceMessageId: userMsg.id,
              idempotencyKey: `mem_note_${effectiveKey}`
            })
          ]);
          if (mem) actionMetadata.savedMemories.push(mem);
          assistantText = `Recorded memory and interaction for ${targetContact.first_name} ${targetContact.last_name || ''}.`;
        } else {
          const mem = await memoryService.saveMemory(uid, {
            category: 'note',
            summary: cleanMessage,
            sourceConversationId: activeConv.id,
            sourceMessageId: userMsg.id,
            idempotencyKey: `mem_gen_${effectiveKey}`
          });
          if (mem) actionMetadata.savedMemories.push(mem);
          assistantText = aiPlan.response || aiPlan.polishedMemory || 'Saved to your Dossier memory.';
        }
      }
    }

    const assistantMsg = await conversationService.persistAssistantResponse(uid, activeConv.id, {
      replyToMessageId: userMsg.id,
      content: assistantText,
      status: 'completed',
      actionMetadata,
      idempotencyKey: effectiveKey
    });

    return res.status(200).json({
      conversation: { ...activeConv, lastMessage: assistantText.slice(0, 140) },
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      actionMetadata
    });
  } catch (err) {
    console.error('[AI Chat] Orchestration failure (preserving user message):', err.message);
    const failedMsg = await conversationService.persistAssistantResponse(uid, activeConv.id, {
      replyToMessageId: userMsg.id,
      content: 'Unable to complete AI processing right now. Your message was saved — click Retry to try again.',
      status: 'failed',
      errorDetail: err.message,
      actionMetadata: { retryable: true, idempotencyKey: effectiveKey },
      idempotencyKey: effectiveKey
    });
    return res.status(err.statusCode || 503).json({
      error: err.message || 'AI processing failed',
      retryable: true,
      conversation: activeConv,
      userMessage: userMsg,
      assistantMessage: failedMsg
    });
  }
});

// POST /api/v1/ai/action - Execute user-confirmed proposed actions idempotently
router.post('/action', requireAuth, async (req, res) => {
  const uid = req.user.uid;
  const userId = req.user.id;
  const {
    actionType,
    conversationId = null,
    messageId = null,
    targetContactId = null,
    createNew = false,
    proposed = {},
    idempotencyKey = null
  } = req.body || {};

  try {
    const execKey = String(idempotencyKey || `act_confirm_${messageId || Date.now()}`);
    const existingLog = await memoryService.getActionLogByIdempotencyKey(uid, execKey);
    if (existingLog && existingLog.status === 'executed') {
      return res.json({ alreadyExecuted: true, result: existingLog.resultRef });
    }

    let result = {};
    if (actionType === 'UPDATE_CONTACT_COMPANY' || actionType === 'CONFIRM_CONTACT_UPDATE' || actionType === 'DISAMBIGUATE_CONTACT_UPDATE') {
      if (!targetContactId) {
        return res.status(400).json({ error: 'targetContactId is required to update contact' });
      }
      const details = await firestoreService.getContactDetails(userId, targetContactId);
      if (!details) return res.status(404).json({ error: 'Contact not found' });
      const c = details.contact;
      const updated = await firestoreService.updateContact(
        userId,
        c.id,
        {
          company_name: proposed.newCompany || c.company_name,
          job_title: proposed.newRole || c.job_title
        },
        (details.sources || []).map((s) => s.name)
      );
      await memoryService.saveMemory(uid, {
        contactId: updated.id,
        contactName: `${updated.first_name} ${updated.last_name || ''}`.trim(),
        category: 'employment',
        company: updated.company_name,
        roleTitle: updated.job_title,
        summary: `${updated.first_name} moved to ${updated.company_name}${proposed.previousCompany ? ` (previously ${proposed.previousCompany})` : ''}`,
        sourceConversationId: conversationId,
        sourceMessageId: messageId,
        idempotencyKey: `mem_confirm_${execKey}`
      });
      result = { updatedContact: updated };
    } else if (actionType === 'DUPLICATE_GUARD' || actionType === 'DISAMBIGUATE_CONTACT') {
      const p = proposed.person || {};
      if (createNew || !targetContactId) {
        const parts = splitFullName(p.name);
        const created = await firestoreService.createContact(userId, {
          first_name: parts.first_name,
          last_name: parts.last_name,
          company_name: p.organization || null,
          job_title: p.professional_role || null,
          mobile_phone: p.phone || null,
          primary_phone: p.phone || null,
          primary_email: p.email || null,
          how_we_met_notes: proposed.rawContent || null,
          personal_notes: p.notes || proposed.rawContent || null
        }, p.organization ? [p.organization] : []);
        result = { createdContact: created };
      } else {
        const details = await firestoreService.getContactDetails(userId, targetContactId);
        if (!details) return res.status(404).json({ error: 'Target contact not found' });
        const c = details.contact;
        const patch = {};
        if (p.organization) patch.company_name = p.organization;
        if (p.professional_role) patch.job_title = p.professional_role;
        if (p.phone && !c.mobile_phone) patch.mobile_phone = p.phone;
        if (p.email && !c.primary_email) patch.primary_email = p.email;
        const [updated] = await Promise.all([
          Object.keys(patch).length > 0
            ? firestoreService.updateContact(userId, c.id, patch, (details.sources || []).map((s) => s.name))
            : Promise.resolve(c),
          firestoreService.addInteraction(userId, c.id, {
            interaction_type: 'Meeting',
            details: proposed.rawContent || 'Recorded interaction',
            occurred_at: new Date().toISOString()
          }),
          memoryService.saveMemory(uid, {
            contactId: c.id,
            contactName: `${c.first_name} ${c.last_name || ''}`.trim(),
            category: 'meeting',
            summary: proposed.rawContent || 'Confirmed interaction',
            sourceConversationId: conversationId,
            sourceMessageId: messageId,
            idempotencyKey: `mem_confirm_${execKey}`
          })
        ]);
        result = { updatedContact: updated };
      }
    } else if (actionType === 'DISAMBIGUATE_TASK_CONTACT') {
      const createdTask = await firestoreService.createCommitment(userId, {
        contact_id: targetContactId || null,
        type: proposed.taskType || 'follow_up',
        title: proposed.title,
        due_date: proposed.dueDate || null,
        due_time: proposed.dueTime || null,
        status: 'OPEN',
        source_conversation_id: conversationId,
        source_message_id: messageId,
        idempotency_key: `task_${execKey}`
      });
      result = { createdTask };
    } else {
      return res.status(400).json({ error: `Unsupported actionType: ${actionType}` });
    }

    const postActionWrites = [
      memoryService.recordActionLog(uid, {
        idempotencyKey: execKey,
        conversationId,
        messageId,
        intent: actionType,
        actionType,
        status: 'executed',
        resultRef: result
      })
    ];

    if (conversationId && messageId) {
      postActionWrites.push(
        conversationService.updateMessageActionMetadata(uid, conversationId, messageId, {
          confirmed: true,
          confirmationRequired: null,
          ...result
        }).catch(() => {})
      );
    }

    await Promise.all(postActionWrites);

    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[AI Action] Execution error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to execute confirmed action' });
  }
});

module.exports = router;
