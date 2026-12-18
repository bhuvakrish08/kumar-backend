const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/verifyFirebaseToken');
const conversationService = require('../src/services/firestore/conversationService');

// GET /api/v1/conversations - List & search user conversations
router.get('/', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { q = '', archived = 'false', limit = '40', cursor = null } = req.query;
    const result = await conversationService.listConversations(uid, {
      search: String(q || ''),
      includeArchived: archived === 'true',
      limit: Number(limit) || 40,
      cursor: cursor || null
    });
    return res.json(result);
  } catch (err) {
    console.error('List conversations error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to fetch conversations' });
  }
});

// POST /api/v1/conversations - Create a new isolated conversation
router.post('/', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { title, contactId } = req.body || {};
    const created = await conversationService.createConversation(uid, {
      title: title || 'New Conversation',
      contactId: contactId || null
    });
    return res.status(201).json(created);
  } catch (err) {
    console.error('Create conversation error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create conversation' });
  }
});

// GET /api/v1/conversations/:id - Get single conversation metadata
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const conv = await conversationService.getConversation(uid, req.params.id);
    if (!conv) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    return res.json(conv);
  } catch (err) {
    console.error('Get conversation error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to fetch conversation' });
  }
});

// GET /api/v1/conversations/:id/messages - Cursor-paginated chronological messages
router.get('/:id/messages', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { limit = '50', cursor = null, direction = 'asc' } = req.query;
    const result = await conversationService.listMessages(uid, req.params.id, {
      limit: Number(limit) || 50,
      cursor: cursor || null,
      direction: String(direction || 'asc')
    });
    return res.json(result);
  } catch (err) {
    console.error('List messages error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to fetch messages' });
  }
});

// PATCH /api/v1/conversations/:id - Rename conversation
router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { title } = req.body || {};
    const updated = await conversationService.renameConversation(uid, req.params.id, title);
    return res.json(updated);
  } catch (err) {
    console.error('Rename conversation error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to rename conversation' });
  }
});

// POST /api/v1/conversations/:id/archive - Archive or unarchive conversation
router.post('/:id/archive', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const archived = req.body?.archived !== undefined ? Boolean(req.body.archived) : true;
    const updated = await conversationService.archiveConversation(uid, req.params.id, archived);
    return res.json(updated);
  } catch (err) {
    console.error('Archive conversation error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to archive conversation' });
  }
});

module.exports = router;
