import { pool } from './connection.js';
import { ensureSchemaReady } from './bootstrap.js';
import { ensureExercisesSeeded } from './seedExercises.js';

try {
  await ensureSchemaReady();
  const count = await ensureExercisesSeeded();
  console.log(`Exercise catalog ready (${count} exercises).`);
} catch (err) {
  console.error('Seed failed:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
