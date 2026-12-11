import dns from 'node:dns';
import { buildApp } from './app.js';
import { env } from './config/env.js';
import { ensureSchemaReady } from './db/bootstrap.js';
import { pool } from './db/connection.js';
import { ensureExercisesSeeded } from './db/seedExercises.js';
import { dispatchScheduledDailyReminders } from './modules/notifications/notifications.service.js';

dns.setDefaultResultOrder('ipv4first');

let shuttingDown = false;
let reminderDispatchTimer: NodeJS.Timeout | null = null;

const app = buildApp();

async function gracefulShutdown(signal: string) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  app.log.info({ signal }, 'Graceful shutdown initiated');

  const forceExitTimer = setTimeout(() => {
    app.log.error('Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  if (reminderDispatchTimer) {
    clearInterval(reminderDispatchTimer);
    reminderDispatchTimer = null;
  }

  try {
    await app.close();
    await pool.end();
    app.log.info('Graceful shutdown completed');
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'Error occurred during graceful shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  app.log.fatal({ err: reason }, 'Unhandled promise rejection');
  void gracefulShutdown('unhandledRejection');
});

process.on('uncaughtException', (err) => {
  app.log.fatal({ err }, 'Uncaught exception');
  void gracefulShutdown('uncaughtException');
});

if (env.AUTO_MIGRATE) {
  await ensureSchemaReady();
}
if (env.AUTO_SEED) {
  await ensureExercisesSeeded();
}

await app.listen({ port: env.PORT, host: '0.0.0.0' });

const REMINDER_CHECK_INTERVAL_MS = 15 * 60 * 1000;
reminderDispatchTimer = setInterval(() => {
  void dispatchScheduledDailyReminders().catch((err) => {
    app.log.warn({ err }, 'Scheduled daily reminder dispatch failed');
  });
}, REMINDER_CHECK_INTERVAL_MS);
reminderDispatchTimer.unref();
