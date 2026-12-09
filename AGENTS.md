# AGENTS.md — Engineering Standards (Standalone Express + MongoDB Backend)

All coding agents and contributors working in this backend repository MUST follow these permanent engineering standards (aligned with `node-express-boilerplate` patterns).

## 1. Layered Architecture (SOLID / Separation of Concerns)
- **Routes (`src/routes/`)**: Route definitions, rate limiters, auth guards, and schema validation middleware ONLY.
- **Controllers (`src/controllers/`)**: Parse validated HTTP inputs, invoke services, and format HTTP responses using `catchAsync`.
- **Services (`src/services/`)**: Business logic, MongoDB queries, IST visibility checks, optimistic locking, and cache invalidation.
- **Middlewares (`src/middleware/`)**: Auth/RBAC, rate limiting, NoSQL operator rejection, request validation, and centralized `errorHandler` (`ApiError`).
- **Utilities (`src/utils/`)**: Pure helpers (`ist.ts`, `validation.ts`, `cache.ts`, `ApiError.ts`, `catchAsync.ts`, `logger.ts`).

## 2. Performance & Caching
- Keep all hot queries indexed via composite indexes in `src/db.ts`. Never load entire collections into Node memory when an aggregation or projection suffices.
- Use smart in-memory caching (`src/utils/cache.ts`) capped by `computeSmartCacheTtlMs` (next scheduled `publish_at` or IST midnight), and call `invalidatePublicCache()` immediately on every admin mutation.

## 3. Data Integrity, Timezone & Security
- Enforce strict `Asia/Kolkata` (IST) dates and fail-closed `publish_at <= now` visibility.
- Validate 2-digit numbers strictly as `"00"`–`"99"` strings; reject `NaN`, floats, booleans, objects, and out-of-range values.
- Enforce optimistic locking (`version` / `expected_version` -> `409 Conflict`) on concurrent daily result updates.
- Enforce CORS allowlist, `INTERNAL_PROXY_SECRET` (when set), `helmet`, bounded rate limiting, and MongoDB `$`-operator rejection.
- Never leak internal stack traces or MongoDB driver errors in production responses.
- Never use the production database for automated tests; always use an isolated in-memory or ephemeral test DB.

## 4. Mandatory Quality Checks
Before completing any change, ALWAYS run and verify:
- `npm run typecheck`
- `npm run lint`
- `npm run format:check`
- `npm run test`
- `npm run test:coverage`
