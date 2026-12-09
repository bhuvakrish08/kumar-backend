# Dossier V2 Backend (`backend/`)

Node.js + Express.js REST API for **Dossier V2**, with natively integrated **Firebase Admin SDK** (`config/firebase.js`), **Cloud Firestore** data services (`src/services/firestore/`), **Firebase Storage** (`src/services/storageService.js`), Firestore schema initialization utilities (`schemas/`, `scripts/`), and **MySQL** rollback compatibility (`db.js`, `migrations/`).

---

## 1. Folder Structure

```text
backend/
├── config/
│   ├── firebase.js              # Unified Firebase Admin SDK singleton (ADC, SA JSON, Emulator)
│   └── identityRules.json       # DRIE v0.2.1 identity matching rules
├── eval/                        # Firebase readiness checks & regression evaluators
├── lib/                         # AI adapters, phone normalization, ask/tell logic, Brevo email
├── middleware/                  # JWT authMiddleware.js & correlationMiddleware.js
├── migrations/                  # Incremental MySQL DDL scripts (001-007)
├── routes/                      # Express /api/v1/* route modules
├── schemas/                     # Firestore _schema sample templates (8 collections + 3 subcollections)
├── scripts/
│   ├── initializeDatabase.js    # Create _schema sample docs (`npm run firebase:init`)
│   ├── checkDatabase.js         # Verify _schema sample docs (`npm run firebase:check`)
│   ├── resetDatabase.js         # Safely delete only _schema sample docs (`npm run firebase:reset`)
│   ├── migrate_mysql_to_firestore.js
│   ├── migrate_uploads_to_firebase_storage.js
│   ├── demo_reset.js
│   ├── setup_demo_account.js
│   └── verify_migrations.js
├── src/
│   └── services/
│       ├── dbEngine.js          # Runtime MySQL vs Firestore selector
│       ├── storageService.js    # Firebase Storage upload/stream/signed URLs/delete
│       └── firestore/           # firestoreService.js, firestoreTellService.js, firestoreAskService.js
├── .env                         # Local runtime environment variables (never commit)
├── .env.example                 # Safe environment template
├── db.js                        # MySQL connection pool (mysql2/promise)
├── migrate_db.js                # Programmatic MySQL schema migrator
├── server.js                    # Express app entry point (PORT / 0.0.0.0, Cloud Run ready)
├── test_suite.js                # Full MySQL regression test suite
└── package.json
```

---

## 2. Firebase Initialization (`config/firebase.js`)

A single modular `firebase-admin` v14 (`firebase-admin/app`, `firebase-admin/firestore`, `firebase-admin/storage`) singleton initializes both **Cloud Firestore** and **Firebase Storage**:
1. **Cloud Run / GCP (Production):** Uses Application Default Credentials (ADC) automatically via the attached service account—no private key JSON file is needed or deployed.
2. **Local Development:** Uses `GOOGLE_APPLICATION_CREDENTIALS` (if set in `backend/.env`), `gcloud auth application-default login`, or `FIREBASE_SERVICE_ACCOUNT_JSON`.
3. **Firebase Emulator Suite:** Automatically switches into emulator mode when `FIRESTORE_EMULATOR_HOST` or `FIREBASE_STORAGE_EMULATOR_HOST` is set.

---

## 3. Database & Storage Configuration

- **Dual-Engine Selector (`src/services/dbEngine.js`):**
  - Controlled via `DB_ENGINE=mysql` or `DB_ENGINE=firestore` in `backend/.env`.
  - If `DB_ENGINE` is omitted, defaults to `firestore` when Firebase credentials/emulator are configured, otherwise `mysql`.
- **Storage Backend (`routes/uploadRoutes.js` & `src/services/storageService.js`):**
  - Controlled via `STORAGE_BACKEND=local` or `STORAGE_BACKEND=firebase`.
  - Validates MIME/extensions (`.jpg`, `.jpeg`, `.png`, `.gif`, `.webp`, and `.pdf` when enabled) up to `MAX_UPLOAD_BYTES` (`10 MB` default).
  - Stores private files under `users/{userId}/{category}/{entityId}/...` with `ownerUserId` metadata and serves them only through authenticated Express routes (`/api/v1/upload/files/:encodedPath`).

---

## 4. Firebase Authentication Integration Status

- **Current State:** Express issues and verifies `HttpOnly` JWT session cookies (`dossier_session`) backed by `bcryptjs` hashes in `users` (`MySQL` or `Firestore`), preserving `owner` / `demo` roles, 2-minute Brevo OTP password resets, and tenant isolation (`owner_user_id`).
- **Preparation:** `src/services/firestore/firestoreService.js` already provides `getUserByFirebaseUid(uid)` and stores `firebase_uid` on user records; `middleware/authMiddleware.js` retains `requireRole(...)` for role-gated endpoints while keeping existing auth uninterrupted until Firebase Authentication is enabled end-to-end.

---

## 5. Environment Variables (`backend/.env.example`)

Copy `.env.example` to `.env` for fresh setups (never commit `.env` or service account JSON keys):
- **Core:** `PORT`, `NODE_ENV`, `SESSION_SECRET`, `CORS_ORIGIN`, `CLIENT_URL`
- **Database Engine:** `DB_ENGINE` (`mysql` | `firestore`), plus `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`
- **Firebase / Storage:** `FIREBASE_PROJECT_ID=dossier-293fc`, `FIREBASE_STORAGE_BUCKET=dossier-293fc.firebasestorage.app`, `STORAGE_BACKEND` (`local` | `firebase`), `GOOGLE_APPLICATION_CREDENTIALS` (local only; unset on Cloud Run), `FIRESTORE_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST`
- **AI & Email:** `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`

---

## 6. Local Development & Testing Commands

Run from inside `backend/` (or prefix with `npm --prefix backend`):

```bash
npm install
npm run dev                  # Start Express API with nodemon
npm start                    # Production start (node server.js)
npm run test:firebase        # Run Firebase & Cloud Run readiness suite (8 checks)
npm run firebase:dry-run     # Validate all 11 Firestore schema templates without writing
npm run firebase:init        # Initialize _schema sample docs in Firestore
npm run firebase:check       # Verify _schema sample docs exist in Firestore
npm run firebase:reset       # Interactively remove ONLY _schema sample docs
npm run migrate:firestore:dry # Preview MySQL -> Firestore migration counts
npm run migrate:firestore    # Non-destructive copy MySQL -> Firestore
npm run migrate:storage:dry  # Preview upload -> Firebase Storage migration
npm run migrate:storage      # Non-destructive upload migration
npm test                     # Full 25-stage MySQL regression suite
```

---

## 7. Google Cloud Run Deployment (`CRM-Project/backend`)

1. Ensure root Firebase rules/indexes are deployed from the repository root:
   ```bash
   firebase deploy --only firestore,storage
   ```
2. Deploy directly from `backend/` using Cloud Run buildpacks + ADC (no local service-account JSON uploaded):
   ```bash
   gcloud run deploy dossier-backend \
     --source ./backend \
     --region us-central1 \
     --allow-unauthenticated \
     --min-instances 0 \
     --memory 512Mi \
     --set-env-vars "NODE_ENV=production,DB_ENGINE=firestore,STORAGE_BACKEND=firebase,FIREBASE_PROJECT_ID=dossier-293fc,FIREBASE_STORAGE_BUCKET=dossier-293fc.firebasestorage.app,AI_PROVIDER=gemini" \
     --set-secrets "SESSION_SECRET=dossier-session-secret:latest,GEMINI_API_KEY=dossier-gemini-api-key:latest,BREVO_API_KEY=dossier-brevo-api-key:latest"
   ```
3. Grant the Cloud Run runtime service account IAM roles: **Cloud Datastore User**, **Storage Object Admin**, **Secret Manager Secret Accessor**, and **Service Account Token Creator** (if generating v4 signed Storage URLs).
