const express = require('express');
const router = express.Router();
const { getPool } = require('../db');
const { requireAuth } = require('../middleware/verifyFirebaseToken');
const { isFirestoreActive } = require('../src/services/dbEngine');
const firestoreService = require('../src/services/firestore/firestoreService');

// GET /api/v1/sources - List all distinct SOURCE entities strictly for the authenticated user
router.get('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    if (isFirestoreActive()) {
      const rows = await firestoreService.listSources(userId);
      return res.json(rows);
    }

    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT s.id, s.name, COUNT(DISTINCT c.id) AS contact_count
       FROM sources s
       LEFT JOIN contact_sources cs ON cs.source_id = s.id
       LEFT JOIN contacts c ON c.id = cs.contact_id AND c.owner_user_id = ?
       WHERE s.owner_user_id = ?
       GROUP BY s.id, s.name
       ORDER BY s.name ASC`,
      [userId, userId]
    );
    return res.json(rows);
  } catch (err) {
    console.error('List sources error:', err);
    return res.status(500).json({ error: 'Failed to fetch sources' });
  }
});

// GET /api/v1/sources/:name - Get user's contacts associated with a specific SOURCE tag
router.get('/:name', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const sourceName = req.params.name.trim();

    if (isFirestoreActive()) {
      const data = await firestoreService.getContactsBySource(userId, sourceName);
      return res.json(data);
    }

    const pool = getPool();
    const [contacts] = await pool.query(
      `SELECT c.*,
        GROUP_CONCAT(DISTINCT s.name ORDER BY s.name SEPARATOR ', ') AS source_names,
        (SELECT MAX(i.occurred_at) FROM interactions i JOIN contacts c_int ON c_int.id = i.contact_id WHERE i.contact_id = c.id AND c_int.owner_user_id = ?) AS last_contact
       FROM contacts c
       JOIN contact_sources cs ON cs.contact_id = c.id
       JOIN sources target_s ON target_s.id = cs.source_id AND target_s.owner_user_id = ?
       LEFT JOIN contact_sources cs_all ON cs_all.contact_id = c.id
       LEFT JOIN sources s ON s.id = cs_all.source_id AND s.owner_user_id = ?
       WHERE target_s.name = ? AND c.owner_user_id = ?
       GROUP BY c.id
       ORDER BY c.last_name, c.first_name`,
      [userId, userId, userId, sourceName, userId]
    );

    return res.json({
      source: sourceName,
      count: contacts.length,
      contacts
    });
  } catch (err) {
    console.error('Get source contacts error:', err);
    return res.status(500).json({ error: 'Failed to fetch contacts for source' });
  }
});

// POST /api/v1/sources - Create a new SOURCE tag
router.post('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { name } = req.body;
    const trimmedName = (name || '').trim();

    if (!trimmedName) {
      return res.status(400).json({ error: 'Source tag name is required' });
    }

    if (isFirestoreActive()) {
      const created = await firestoreService.createSource(userId, trimmedName);
      return res.status(201).json(created);
    }

    const pool = getPool();
    const [existing] = await pool.query(
      'SELECT id, name FROM sources WHERE owner_user_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
      [userId, trimmedName]
    );

    if (existing && existing.length > 0) {
      return res.status(400).json({ error: `Source tag "${existing[0].name}" already exists` });
    }

    const [result] = await pool.query(
      'INSERT INTO sources (name, owner_user_id, created_by) VALUES (?, ?, ?)',
      [trimmedName, userId, userId]
    );

    return res.status(201).json({
      id: result.insertId,
      name: trimmedName,
      contact_count: 0
    });
  } catch (err) {
    console.error('Create source error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create source tag' });
  }
});

// PUT /api/v1/sources/:id - Rename an existing SOURCE tag
router.put('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { name } = req.body;
    const trimmedName = (name || '').trim();

    if (!trimmedName) {
      return res.status(400).json({ error: 'Source tag name is required' });
    }

    if (isFirestoreActive()) {
      const updated = await firestoreService.renameSource(userId, req.params.id, trimmedName);
      return res.json({
        id: updated.id,
        name: updated.name,
        message: 'Source tag updated successfully'
      });
    }

    const sourceId = Number(req.params.id);
    if (!sourceId || isNaN(sourceId)) {
      return res.status(400).json({ error: 'Invalid source ID' });
    }

    const pool = getPool();
    const [sourceRows] = await pool.query(
      'SELECT id, name FROM sources WHERE id = ? AND owner_user_id = ? LIMIT 1',
      [sourceId, userId]
    );

    if (!sourceRows || sourceRows.length === 0) {
      return res.status(404).json({ error: 'Source tag not found' });
    }

    const [duplicate] = await pool.query(
      'SELECT id FROM sources WHERE owner_user_id = ? AND LOWER(name) = LOWER(?) AND id != ? LIMIT 1',
      [userId, trimmedName, sourceId]
    );

    if (duplicate && duplicate.length > 0) {
      return res.status(400).json({ error: `Another source tag named "${trimmedName}" already exists` });
    }

    await pool.query(
      'UPDATE sources SET name = ?, owner_user_id = ? WHERE id = ? AND owner_user_id = ?',
      [trimmedName, userId, sourceId, userId]
    );

    return res.json({
      id: sourceId,
      name: trimmedName,
      message: 'Source tag updated successfully'
    });
  } catch (err) {
    console.error('Update source error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update source tag' });
  }
});

// DELETE /api/v1/sources/:id - Delete a SOURCE tag
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    if (isFirestoreActive()) {
      await firestoreService.deleteSource(userId, req.params.id);
      return res.json({ message: 'Source tag deleted successfully' });
    }

    const sourceId = Number(req.params.id);
    if (!sourceId || isNaN(sourceId)) {
      return res.status(400).json({ error: 'Invalid source ID' });
    }

    const pool = getPool();
    const [result] = await pool.query('DELETE FROM sources WHERE id = ? AND owner_user_id = ?', [sourceId, userId]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Source tag not found' });
    }

    return res.json({ message: 'Source tag deleted successfully' });
  } catch (err) {
    console.error('Delete source error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to delete source tag' });
  }
});

module.exports = router;
