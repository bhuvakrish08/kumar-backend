/**
 * Central Registry of Dossier Firestore Collections & Subcollection Schemas
 *
 * Add new schema modules here so initializeDatabase.js, checkDatabase.js,
 * and resetDatabase.js pick them up automatically.
 */

const users = require('./users');
const sources = require('./sources');
const contacts = require('./contacts');
const commitments = require('./commitments');
const inputEvents = require('./inputEvents');
const candidateFacts = require('./candidateFacts');
const factProvenance = require('./factProvenance');
const passwordResets = require('./passwordResets');

const SCHEMAS = [
  users,
  sources,
  contacts,
  commitments,
  inputEvents,
  candidateFacts,
  factProvenance,
  passwordResets
];

function listExpectedDocumentTargets(db) {
  const targets = [];
  for (const schema of SCHEMAS) {
    const rootRef = db.collection(schema.collection).doc(schema.docId);
    targets.push({
      path: `${schema.collection}/${schema.docId}`,
      collection: schema.collection,
      docId: schema.docId,
      ref: rootRef,
      schema
    });

    if (Array.isArray(schema.subcollections)) {
      for (const sub of schema.subcollections) {
        const subRef = rootRef.collection(sub.name).doc(sub.docId);
        targets.push({
          path: `${schema.collection}/${schema.docId}/${sub.name}/${sub.docId}`,
          collection: `${schema.collection}/${schema.docId}/${sub.name}`,
          docId: sub.docId,
          ref: subRef,
          schema: sub
        });
      }
    }
  }
  return targets;
}

module.exports = {
  SCHEMAS,
  listExpectedDocumentTargets
};
