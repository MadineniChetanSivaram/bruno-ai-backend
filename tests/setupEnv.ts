process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/bruno_test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests-only';
