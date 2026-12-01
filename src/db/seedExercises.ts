import fs from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from './connection.js';
import { exercises } from './schema.js';

interface RawDatasetExercise {
  id: string;
  datasetId?: string;
  name: string;
  primaryMuscle?: string;
  secondaryMuscles?: string[];
  movementPattern?: string;
  requiredEquipment?: string;
  contraindications?: string[];
  defaultRepsMin?: number;
  defaultRepsMax?: number;
  defaultSets?: number;
  defaultRpe?: number;
  isCompound?: boolean;
  cueNote?: string;
  instructionSteps?: string[];
  image?: string;
  gifUrl?: string;
  cdnImageUrl?: string;
  cdnGifUrl?: string;
}

function resolveDatasetPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'src/data/hasanExercisesDataset.json'),
    path.resolve(process.cwd(), 'dist/data/hasanExercisesDataset.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function ensureExercisesSeeded(): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(exercises);

  if (count > 0) {
    return count;
  }

  const datasetPath = resolveDatasetPath();
  if (!datasetPath) {
    console.warn('[Seed] hasanExercisesDataset.json not found; skipping exercise seed');
    return 0;
  }

  const raw = fs.readFileSync(datasetPath, 'utf-8');
  const items: RawDatasetExercise[] = JSON.parse(raw);
  if (!Array.isArray(items) || items.length === 0) {
    return 0;
  }

  const chunkSize = 200;
  let inserted = 0;

  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize).map((item) => ({
      id: item.id,
      datasetId: item.datasetId ?? null,
      userId: null,
      name: item.name,
      primaryMuscleGroup: item.primaryMuscle || 'chest',
      secondaryMuscleGroups: Array.isArray(item.secondaryMuscles) ? item.secondaryMuscles : [],
      movementPattern: item.movementPattern || 'isolation',
      requiredEquipment: item.requiredEquipment || 'bodyweight',
      contraindicatedInjuries: Array.isArray(item.contraindications)
        ? item.contraindications
        : [],
      defaultRepsMin: item.defaultRepsMin || 8,
      defaultRepsMax: item.defaultRepsMax || 12,
      defaultSets: item.defaultSets || 3,
      defaultRpe: item.defaultRpe || 8,
      isCompound: item.isCompound !== undefined ? item.isCompound : true,
      cueNote: item.cueNote || 'Form over ego. Control the eccentric descent.',
      instructionSteps: Array.isArray(item.instructionSteps) ? item.instructionSteps : [],
      image: item.image ?? null,
      gifUrl: item.gifUrl ?? null,
      cdnImageUrl: item.cdnImageUrl ?? null,
      cdnGifUrl: item.cdnGifUrl ?? null,
    }));

    await db.insert(exercises).values(chunk).onConflictDoNothing();
    inserted += chunk.length;
  }

  console.log(`[Seed] Seeded ${inserted} global exercises into PostgreSQL`);
  return inserted;
}
