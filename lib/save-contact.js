const allowedFields = [
  'first_name', 'middle_name', 'last_name', 'nickname', 'company_name', 'job_title',
  'primary_email', 'primary_phone', 'mobile_phone', 'birthday', 'spouse_name',
  'introduced_by_name', 'introduced_by_contact_id', 'met_context', 'met_place', 'met_date',
  'how_we_met_notes', 'work_address1', 'work_address2', 'work_city', 'work_state',
  'work_postal_code', 'work_country', 'interests', 'personal_notes',
  'narrative_override', 'photo_url', 'category', 'location', 'website'
];

function clean(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function cleanTags(val) {
  if (Array.isArray(val)) {
    return Array.from(new Set(val.map((t) => String(t || '').trim()).filter(Boolean))).slice(0, 50);
  }
  if (typeof val === 'string') {
    return Array.from(new Set(val.split(',').map((t) => t.trim()).filter(Boolean))).slice(0, 50);
  }
  return [];
}

function cleanSocialProfiles(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    const cleanKey = String(k || '').trim().toLowerCase().slice(0, 32);
    const cleanVal = clean(v);
    if (cleanKey && cleanVal) out[cleanKey] = cleanVal;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function contactValues(body, { partial = false } = {}) {
  const out = {};
  for (const f of allowedFields) {
    if (partial && !Object.prototype.hasOwnProperty.call(body, f)) {
      continue;
    }
    if (f === 'introduced_by_contact_id') {
      const val = clean(body[f]);
      if (!val || val === 'none' || isNaN(Number(val))) {
        out[f] = null;
      } else {
        out[f] = Number(val);
      }
    } else {
      out[f] = clean(body[f]);
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'tags')) {
    out.tags = cleanTags(body.tags);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'social_profiles')) {
    out.social_profiles = cleanSocialProfiles(body.social_profiles);
  }
  if (!partial && !out.first_name) {
    throw new Error('First name is required');
  }
  if (partial && Object.prototype.hasOwnProperty.call(out, 'first_name') && !out.first_name) {
    throw new Error('First name cannot be empty');
  }
  return out;
}

function sourceNames(body) {
  let list = [];
  if (Array.isArray(body.sources)) {
    list = body.sources;
  } else if (typeof body.sources === 'string') {
    list = body.sources.split(',');
  }

  const seen = new Set();
  const result = [];
  for (const item of list) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(trimmed);
    }
  }
  return result.slice(0, 100);
}

async function replaceSources(conn, contactId, names, userId) {
  if (!userId) {
    throw new Error('User ID is required to associate sources');
  }

  await conn.query('DELETE FROM contact_sources WHERE contact_id = ?', [contactId]);

  for (const name of names) {
    const [existing] = await conn.query(
      'SELECT id FROM sources WHERE owner_user_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
      [userId, name]
    );

    let sourceId;
    if (existing && existing.length > 0) {
      sourceId = existing[0].id;
    } else {
      const [ins] = await conn.query(
        'INSERT INTO sources (name, owner_user_id, created_by) VALUES (?, ?, ?)',
        [name, userId, userId]
      );
      sourceId = ins.insertId;
    }

    if (sourceId) {
      await conn.query(
        'INSERT IGNORE INTO contact_sources (contact_id, source_id) VALUES (?, ?)',
        [contactId, sourceId]
      );
    }
  }
}

module.exports = { contactValues, sourceNames, replaceSources };
