# Firebase Authentication Migration — Backend Documentation

**Repository:** `backend/` (`dossier-backend`, Node.js + Express.js `^4.19.2`, CommonJS)  
**Target Hosting:** Google Cloud Run (`kumar-backend`, region `europe-west1`)  
**URL:** `https://kumar-backend-820425633351.europe-west1.run.app`

---

## 1. New & Changed Files

### New Files
| File | Purpose |
|---|---|
| `backend/middleware/verifyFirebaseToken.js` | Primary Firebase ID Token verification & RBAC middleware (`verifyFirebaseToken`, `verifyFirebaseTokenOnly`, `optionalFirebaseAuth`, `requireRole`, `createFirebaseAuthMiddleware`, auth cache helpers). |
| `backend/scripts/migrate_users_to_firebase_auth.js` | Safe idempotent migration script (`--dry-run` default / `--execute`) to import Firestore users with Bcrypt hashes into Firebase Auth and link `firebase_uid`. |
| `backend/eval/run_firebase_auth_tests.js` | 10-case backend Firebase Authentication test suite (401/403/RBAC/isolation/live app checks). |

### Changed Files
| File | Change Summary |
|---|---|
| `backend/config/firebase.js` | Added `getAuth` from `firebase-admin/auth`, compat `admin.auth` wrapper, and `getFirebaseAuth()` using existing singleton `getFirebaseApp()`. |
| `backend/middleware/authMiddleware.js` | Converted to compatibility shim aliasing `requireAuth` → `verifyFirebaseToken` and `optionalAuth` → `optionalFirebaseAuth`. |
| `backend/routes/authRoutes.js` | Replaced custom `bcrypt`/`jsonwebtoken`/`dossier_session` login, OTP reset, and password storage routes with Firebase-verified `GET /me`, `POST /register` (profile onboarding), `PUT/POST /profile` & `PUT /change-credentials` (metadata only), and `POST /logout` (cache clear + optional `revokeRefreshTokens`). |
| `backend/src/services/firestore/firestoreService.js` | Added `permissions` & `status` defaults in `createUser`, added `firebase_uid` cache invalidation in `updateUserFields`, and added transactional `linkUserFirebaseUid(userId, firebaseUid)`. |
| `backend/server.js` | Removed mandatory `SESSION_SECRET` startup requirement and `cookie-parser` middleware; updated CORS default & comments for Bearer auth. |
| `backend/scripts/setup_demo_account.js` | Extended Firestore demo provisioning to also sync `dossier_demo` in Firebase Auth and link `firebase_uid`. |
| `backend/.env.example` | Removed `SESSION_SECRET`; added `FIREBASE_CHECK_REVOKED=true` and updated `CORS_ORIGIN` / `CLIENT_URL` examples. |
| `backend/package.json` | Added `test:firebase-auth`, `auth:migrate:dry`, and `auth:migrate` scripts. |
| `backend/test_suite.js` & `backend/eval/run_firebase_readiness_tests.js` | Updated auth verification to use Firebase Bearer tokens & `verifyFirebaseToken` instead of legacy `dossier_session` cookies and `SESSION_SECRET`. |

---

## 2. Firebase Admin Verification & Middleware (`middleware/verifyFirebaseToken.js`)

1. Extracts `Authorization: Bearer <token>` (`401` on missing or malformed header).
2. Verifies token via `getFirebaseAuth().verifyIdToken(token, checkRevoked)` (with `checkRevoked = process.env.FIREBASE_CHECK_REVOKED !== 'false'`).
3. Maps `auth/user-disabled` → `403`; `auth/id-token-expired`, `auth/id-token-revoked`, or invalid tokens → `401`.
4. Loads the Firestore user document via `getUserByFirebaseUid(decodedToken.uid)` (cached in memory up to `AUTH_USER_CACHE_TTL_MS=30000` ms, invalidated on profile updates or logout).
5. Rejects missing Firestore profiles with `401` and disabled/inactive accounts (`isActive === false` or `status` in `['disabled', 'inactive', 'suspended']`) with `403`.
6. Sets `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache`.
7. Populates trusted `req.firebaseToken` and `req.user`:
   ```js
   req.user = {
     uid: decodedToken.uid,
     id: userProfile.id, // Preserves numeric owner_user_id across all collections & Storage paths
     email: decodedToken.email || userProfile.email || null,
     username: userProfile.username || null,
     name: userProfile.full_name || userProfile.name || userProfile.username || null,
     full_name: userProfile.full_name || userProfile.name || null,
     role: userProfile.role || (userProfile.is_demo_account ? 'demo' : 'owner'),
     permissions: Array.isArray(userProfile.permissions) ? userProfile.permissions : [],
     status: userProfile.status || (isDisabled ? 'inactive' : 'active'),
     isActive: !isDisabled,
     is_demo_account: Boolean(userProfile.is_demo_account),
     phone_region: userProfile.phone_region || null
   };
   ```

---

## 3. Protected Routes & Role Preservation

- All 9 CRM route modules (`askDossierRoutes`, `commitmentRoutes`, `contactRoutes`, `demoRoutes`, `interactionRoutes`, `relationshipRoutes`, `sourceRoutes`, `tellDossierRoutes`, `uploadRoutes`) plus `authRoutes` enforce `verifyFirebaseToken` (via `requireAuth` alias or direct import).
- Existing RBAC (`requireRole(...allowedRoles)`), `owner_user_id` isolation (`req.user.id`), `phone_region` defaults, `is_demo_account` protection on `POST /api/v1/demo/reset`, and owner-scoped Storage paths (`users/{userId}/...`) remain unchanged.
- `POST /api/v1/auth/register` uses `verifyFirebaseTokenOnly` (deriving `uid` and `email` strictly from the verified Firebase ID token and forcing `role: 'owner'`).

---

## 4. Old Session Code Removed vs. Retained

- **Removed from active runtime:** `SESSION_SECRET` startup enforcement, `cookie-parser` mounting in `server.js`, `dossier_session` cookie generation/clearing, `jsonwebtoken` signing/verification in `authMiddleware.js` / `authRoutes.js`, `/auth/login`, `/auth/forgot-password`, `/auth/verify-otp`, `/auth/reset-password` password mutations.
- **Retained safely:** `bcryptjs` in `package.json` for `setup_demo_account.js` compatibility; `lib/brevo.js` module intact for transactional email; MySQL fallback branches inside `firestoreService` / `authRoutes` / `verifyFirebaseToken` (expecting `firebase_uid` column if MySQL mode is ever re-enabled).

---

## 5. Environment Variables (Cloud Run & Local)

- `PORT=8080` (Cloud Run) / `5000` (local)
- `NODE_ENV=production` (Cloud Run)
- `DB_ENGINE=firestore`
- `STORAGE_BACKEND=firebase`
- `FIREBASE_PROJECT_ID=dossier-293fc`
- `FIREBASE_STORAGE_BUCKET=dossier-293fc.firebasestorage.app`
- `FIREBASE_CHECK_REVOKED=true`
- `CORS_ORIGIN=https://kumar-frontend--dossier-293fc.us-east4.hosted.app` *(comma-separated allowlist including `http://localhost:3000` for local dev if needed)*
- `GEMINI_API_KEY`, `AI_PROVIDER`, `GEMINI_MODEL` (unchanged)
- `GOOGLE_APPLICATION_CREDENTIALS` (local dev only; omitted in Cloud Run so ADC is used automatically)
- `SESSION_SECRET`: **Obsolete** (no longer read by active auth runtime).

---

## 6. Testing Results

- **`node backend/eval/run_firebase_auth_tests.js`:** **PASSED (10/10 + singleton verification)** — verified missing header (401), invalid/malformed token (401), expired token (401), valid token + spoofed role rejection (200), missing Firestore profile (401), disabled Firebase/Firestore user (403), owner RBAC (200), unauthorized role (403), `owner_user_id` isolation, and live `server.js` Bearer enforcement / removed `/auth/login` (404).
- **`node backend/eval/run_firebase_readiness_tests.js`:** **PASSED (8/8)** — verified Firebase Admin singleton, DB selector, Storage validation/ownership, Bearer 401 + RBAC 403, search tokens, `/health` + CORS header, and unauthenticated `/api/v1/contacts` (401).
- **`node backend/test_suite.js --auth-only`:** **PASSED (5/5 in Firestore mode)** — verified `/auth/register` onboarding (trusted `role: 'owner'`), `/auth/me` isolation, rejection of legacy `dossier_session` cookies and invalid tokens, and `/auth/logout` cache clear.
- **`node backend/scripts/migrate_users_to_firebase_auth.js --dry-run`:** **PASSED** — discovered 4 real users (`10012`–`10015`), all 4 valid `$2a$10$` bcrypt hashes ready for `BCRYPT` import, `0` conflicts, `0` missing emails, `0` disabled accounts, `0` errors.
- **Note on Legacy Eval Scripts:** `eval/run_demo_scenarios.js`, `eval/run_security_regression.js`, and `eval/run_sprint3a1_security_eval.js` are legacy MySQL cookie/login evaluation scripts that predate Firebase Auth and were not executed.

---

## 7. Deployment Instructions (Google Cloud Run)

1. Run the one-time user migration against `dossier-293fc`:
   `node backend/scripts/migrate_users_to_firebase_auth.js --execute`
2. Ensure Cloud Run service **`kumar-backend`** (`europe-west1`) has:
   - `DB_ENGINE=firestore`, `STORAGE_BACKEND=firebase`, `FIREBASE_PROJECT_ID=dossier-293fc`, `FIREBASE_STORAGE_BUCKET=dossier-293fc.firebasestorage.app`
   - `CORS_ORIGIN=https://kumar-frontend--dossier-293fc.us-east4.hosted.app`
   - Attached Cloud Run service account with Firebase Auth Admin / Token Verification, Firestore, and Storage IAM roles (ADC; no JSON key file uploaded).
3. Deploy from `backend/` using Cloud Run deploy (`gcloud run deploy kumar-backend --source . --region europe-west1`) once approved.
