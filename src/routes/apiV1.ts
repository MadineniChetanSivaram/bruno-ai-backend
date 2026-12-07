import type { FastifyInstance } from 'fastify';
import { analyticsRoutes } from '../modules/analytics/analytics.routes.js';
import { bmiRoutes } from '../modules/bmi/bmi.routes.js';
import { coachRoutes } from '../modules/coach/coach.routes.js';
import { constraintsRoutes } from '../modules/constraints/constraints.routes.js';
import { exercisesRoutes } from '../modules/exercises/exercises.routes.js';
import { gymProfilesRoutes } from '../modules/gym-profiles/gymProfiles.routes.js';
import { notificationsRoutes } from '../modules/notifications/notifications.routes.js';
import { nutritionRoutes } from '../modules/nutrition/nutrition.routes.js';
import { overloadRoutes } from '../modules/overload/overload.routes.js';
import { programsRoutes } from '../modules/programs/programs.routes.js';
import { sessionsRoutes } from '../modules/sessions/sessions.routes.js';
import { adminRoutes } from './admin.js';
import { authRoutes } from './auth.js';
import { usersRoutes } from './users.js';

/**
 * Aggregates all v1 API domain routes.
 */
export async function apiV1Routes(app: FastifyInstance): Promise<void> {
  await app.register(authRoutes);
  await app.register(usersRoutes);
  await app.register(adminRoutes);
  await app.register(gymProfilesRoutes);
  await app.register(constraintsRoutes);
  await app.register(exercisesRoutes);
  await app.register(programsRoutes);
  await app.register(sessionsRoutes);
  await app.register(overloadRoutes);
  await app.register(analyticsRoutes);
  await app.register(coachRoutes);
  await app.register(bmiRoutes);
  await app.register(nutritionRoutes);
  await app.register(notificationsRoutes);
}
