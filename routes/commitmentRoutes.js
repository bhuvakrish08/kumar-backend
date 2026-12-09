const express = require('express');
const router = express.Router();
const { getPool } = require('../db');
const { requireAuth } = require('../middleware/authMiddleware');
const { isFirestoreActive } = require('../src/services/dbEngine');
const firestoreService = require('../src/services/firestore/firestoreService');

// GET /api/v1/commitments
router.get('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { contact_id, status } = req.query;

    if (isFirestoreActive()) {
      const rows = await firestoreService.listCommitments(userId, { contact_id, status });
      return res.json(rows);
    }

    const pool = getPool();
    let sql = `
      SELECT cm.*,
             c.first_name, c.last_name, c.company_name
      FROM commitments cm
      LEFT JOIN contacts c ON c.id = cm.contact_id AND c.owner_user_id = ?
      WHERE cm.owner_user_id = ?
    `;
    const params = [userId, userId];

    if (contact_id) {
      sql += ` AND cm.contact_id = ?`;
      params.push(contact_id);
    }

    if (status) {
      sql += ` AND cm.status = ?`;
      params.push(status);
    }

    sql += ` ORDER BY cm.due_time ASC, cm.created_at DESC`;

    const [rows] = await pool.query(sql, params);
    return res.json(rows);
  } catch (err) {
    console.error('Error fetching commitments:', err);
    return res.status(500).json({ error: 'Failed to fetch commitments' });
  }
});

// POST /api/v1/commitments
router.post('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { contact_id, type, title, details, due_time } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'title is required' });
    }

    if (isFirestoreActive()) {
      const created = await firestoreService.createCommitment(userId, { contact_id, type, title, details, due_time });
      return res.status(201).json(created);
    }

    const pool = getPool();

    if (contact_id) {
      const [cRows] = await pool.query('SELECT id FROM contacts WHERE id = ? AND owner_user_id = ?', [contact_id, userId]);
      if (cRows.length === 0) {
        return res.status(404).json({ error: 'Contact not found or unauthorized' });
      }
    }

    const [result] = await pool.query(
      `INSERT INTO commitments (owner_user_id, contact_id, type, title, details, due_time, status)
       VALUES (?, ?, ?, ?, ?, ?, 'OPEN')`,
      [userId, contact_id || null, type || 'follow_up', title.trim(), details || null, due_time || null]
    );

    const [newRows] = await pool.query('SELECT * FROM commitments WHERE id = ? AND owner_user_id = ?', [result.insertId, userId]);
    return res.status(201).json(newRows[0]);
  } catch (err) {
    console.error('Error creating commitment:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create commitment' });
  }
});

// PATCH /api/v1/commitments/:id
router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { status, title, details, due_time, contact_id } = req.body;

    if (isFirestoreActive()) {
      const updated = await firestoreService.updateCommitment(userId, req.params.id, { status, title, details, due_time, contact_id });
      return res.json(updated);
    }

    const commitmentId = Number(req.params.id);
    if (!commitmentId || isNaN(commitmentId)) {
      return res.status(400).json({ error: 'Invalid commitment ID' });
    }

    const pool = getPool();
    const [rows] = await pool.query('SELECT * FROM commitments WHERE id = ? AND owner_user_id = ?', [commitmentId, userId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Commitment not found' });
    }

    const updateFields = {};

    if (status !== undefined) {
      const normalizedStatus = String(status).toUpperCase();
      if (!['OPEN', 'COMPLETED', 'CANCELLED'].includes(normalizedStatus)) {
        return res.status(400).json({ error: 'Invalid status. Must be OPEN, COMPLETED, or CANCELLED' });
      }
      updateFields.status = normalizedStatus;
      updateFields.completion_time = normalizedStatus === 'COMPLETED' ? new Date() : null;
    }

    if (title !== undefined && title !== null) {
      if (!String(title).trim()) {
        return res.status(400).json({ error: 'title cannot be empty' });
      }
      updateFields.title = String(title).trim();
    }

    if (details !== undefined) {
      updateFields.details = details ? String(details).trim() : null;
    }

    if (due_time !== undefined) {
      if (due_time) {
        const d = new Date(due_time);
        updateFields.due_time = !isNaN(d.getTime()) ? d : null;
      } else {
        updateFields.due_time = null;
      }
    }

    if (contact_id !== undefined) {
      if (contact_id) {
        const [cRows] = await pool.query('SELECT id FROM contacts WHERE id = ? AND owner_user_id = ?', [contact_id, userId]);
        if (cRows.length === 0) {
          return res.status(404).json({ error: 'Contact not found or unauthorized' });
        }
        updateFields.contact_id = contact_id;
      } else {
        updateFields.contact_id = null;
      }
    }

    if (Object.keys(updateFields).length > 0) {
      await pool.query('UPDATE commitments SET ? WHERE id = ? AND owner_user_id = ?', [updateFields, commitmentId, userId]);
    }

    const [updatedRows] = await pool.query(`
      SELECT cm.*, c.first_name, c.last_name, c.company_name
      FROM commitments cm
      LEFT JOIN contacts c ON c.id = cm.contact_id AND c.owner_user_id = ?
      WHERE cm.id = ? AND cm.owner_user_id = ?
    `, [userId, commitmentId, userId]);

    return res.json(updatedRows[0]);
  } catch (err) {
    console.error('Error updating commitment:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update commitment' });
  }
});

// PATCH /api/v1/commitments/:id/complete
router.patch('/:id/complete', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const commitmentId = req.params.id;

    if (isFirestoreActive()) {
      const list = await firestoreService.listCommitments(userId);
      const current = list.find((c) => String(c.id) === String(commitmentId));
      if (!current) return res.status(404).json({ error: 'Commitment not found' });
      const newStatus = current.status === 'COMPLETED' ? 'OPEN' : 'COMPLETED';
      const updated = await firestoreService.updateCommitment(userId, commitmentId, { status: newStatus });
      return res.json(updated);
    }

    const pool = getPool();
    const [rows] = await pool.query('SELECT * FROM commitments WHERE id = ? AND owner_user_id = ?', [commitmentId, userId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Commitment not found' });
    }

    const currentStatus = rows[0].status;
    const newStatus = currentStatus === 'COMPLETED' ? 'OPEN' : 'COMPLETED';
    const completionTime = newStatus === 'COMPLETED' ? new Date() : null;

    await pool.query(
      `UPDATE commitments SET status = ?, completion_time = ? WHERE id = ? AND owner_user_id = ?`,
      [newStatus, completionTime, commitmentId, userId]
    );

    const [updatedRows] = await pool.query('SELECT * FROM commitments WHERE id = ? AND owner_user_id = ?', [commitmentId, userId]);
    return res.json(updatedRows[0]);
  } catch (err) {
    console.error('Error completing commitment:', err);
    return res.status(500).json({ error: 'Failed to update commitment' });
  }
});

// DELETE /api/v1/commitments/:id
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const commitmentId = req.params.id;

    if (isFirestoreActive()) {
      await firestoreService.deleteCommitment(userId, commitmentId);
      return res.json({ success: true, message: 'Commitment deleted' });
    }

    const pool = getPool();
    const [rows] = await pool.query('SELECT id FROM commitments WHERE id = ? AND owner_user_id = ?', [commitmentId, userId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Commitment not found' });
    }

    await pool.query('DELETE FROM commitments WHERE id = ? AND owner_user_id = ?', [commitmentId, userId]);
    return res.json({ success: true, message: 'Commitment deleted' });
  } catch (err) {
    console.error('Error deleting commitment:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to delete commitment' });
  }
});

module.exports = router;
