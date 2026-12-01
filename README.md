# Bruno AI Gym Buddy — Backend API

Standalone Fastify + PostgreSQL + Drizzle ORM backend designed for **Render** + **Neon PostgreSQL**.

## Endpoints
- **Auth & Users:** `/api/v1/register`, `/login`, `/refresh`, `/logout`, `/users/me`, `/users/:id`
- **Gym Profiles & Constraints:** `/api/v1/gym-profiles`, `/api/v1/constraints`
- **Exercise Catalog (1,074+ auto-seeded):** `/api/v1/exercises`, `/api/v1/exercises/:id`
- **Programs, Schedule & Machine Swaps:** `/api/v1/programs/generate`, `/api/v1/programs/active`, `/api/v1/schedule/weekly`, `/api/v1/routines/:routineId/exercises/...`
- **Sessions & Overload:** `/api/v1/sessions/start`, `/sets`, `/finish`, `/complete-routine/:routineId`, `/toggle-routine/:routineId`, `/overload/*`, `/recovery/status`
- **AI Coach & Analytics:** `/api/v1/coach/chat`, `/briefing`, `/weekly-review`, `/mascot-state`, `/api/v1/analytics/*`, `/api/v1/bmi`
- **Swagger Docs:** `/docs`
- **Health Checks:** `/health`, `/health/live`, `/health/ready`

## Deploying to Render
1. Push `bruno-ai-backend` to GitHub.
2. Create a free PostgreSQL database on **Neon** and copy the connection string.
3. On **Render**, click **New -> Blueprint** (uses `render.yaml`) or **New -> Web Service**:
   - **Build Command:** `npm ci && npm run build`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
   - **Environment Variables:**
     - `NODE_ENV=production`
     - `DATABASE_URL=<your Neon connection string>`
     - `JWT_SECRET=<random secret>`
     - `GEMINI_API_KEY=<optional Gemini API key for live LLM Coach Bruno>`
     - `CORS_ORIGIN=*`
4. On boot, the server automatically creates tables (`AUTO_MIGRATE=true`) and seeds all 1,074 exercises (`AUTO_SEED=true`).
