const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/verifyFirebaseToken');
const { getDb } = require('../config/firebase');
const { isFirestoreActive } = require('../src/services/dbEngine');
const firestoreService = require('../src/services/firestore/firestoreService');

// GET /api/v1/tasks
router.get('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { contact_id, status } = req.query;
    if (!isFirestoreActive()) return res.json([]);
    const rows = await firestoreService.listCommitments(userId, { contact_id, status });
    return res.json(rows);
  } catch (err) {
    console.error('Error fetching tasks:', err);
    return res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

// POST /api/v1/tasks
router.post('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      contact_id,
      type,
      title,
      details,
      description,
      priority,
      due_date,
      due_time,
      status,
      source_conversation_id,
      source_message_id,
      idempotency_key
    } = req.body || {};

    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'title is required' });
    }
    const created = await firestoreService.createCommitment(userId, {
      contact_id,
      type: type || 'follow_up',
      title: String(title).trim(),
      details: details || description || null,
      description: description || details || null,
      priority: priority || 'MEDIUM',
      due_date: due_date || null,
      due_time: due_time || null,
      status: status || 'OPEN',
      source_conversation_id: source_conversation_id || null,
      source_message_id: source_message_id || null,
      idempotency_key: idempotency_key || null
    });
    return res.status(201).json(created);
  } catch (err) {
    console.error('Error creating task:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create task' });
  }
});

// GET /api/v1/tasks/:id
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const uid = firestoreService.normalizeOwnerId(userId);
    const snap = await getDb().collection('commitments').doc(String(req.params.id)).get();
    if (!snap.exists || String(snap.data().owner_user_id) !== uid) {
      return res.status(404).json({ error: 'Task not found' });
    }
    return res.json(firestoreService.serializeDoc(snap));
  } catch (err) {
    console.error('Error reading task:', err);
    return res.status(500).json({ error: 'Failed to load task' });
  }
});

// PATCH /api/v1/tasks/:id
router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const updated = await firestoreService.updateCommitment(userId, req.params.id, req.body || {});
    return res.json(updated);
  } catch (err) {
    console.error('Error updating task:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update task' });
  }
});

// PATCH /api/v1/tasks/:id/complete
router.patch('/:id/complete', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const updated = await firestoreService.toggleCommitmentComplete(userId, req.params.id);
    return res.json(updated);
  } catch (err) {
    console.error('Error completing task:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to toggle task completion' });
  }
});

// DELETE /api/v1/tasks/:id
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    await firestoreService.deleteCommitment(userId, req.params.id);
    return res.json({ message: 'Task deleted successfully' });
  } catch (err) {
    console.error('Error deleting task:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to delete task' });
  }
});

module.exports = router;
