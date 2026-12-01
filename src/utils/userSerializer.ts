export interface UserRecordForResponse {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  goal: 'strength' | 'muscle' | 'fitness' | 'recomp';
  experienceLevel: 'beginner' | 'intermediate' | 'advanced';
  unit: 'kg' | 'lbs';
  daysPerWeek: number;
  sessionDurationMinutes: number;
  onboardingCompleted: boolean;
  heightCm: number | null;
  weightKg: number | null;
  weeklySchedule: Record<number, string>;
  soundEnabled: boolean;
  createdAt: Date;
}

export function toUserResponse(user: UserRecordForResponse) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    goal: user.goal,
    experienceLevel: user.experienceLevel,
    unit: user.unit,
    daysPerWeek: user.daysPerWeek,
    sessionDurationMinutes: user.sessionDurationMinutes,
    onboardingCompleted: user.onboardingCompleted,
    heightCm: user.heightCm,
    weightKg: user.weightKg,
    weeklySchedule: user.weeklySchedule,
    soundEnabled: user.soundEnabled,
    created_at: user.createdAt.toISOString(),
  };
}
