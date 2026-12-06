// Unit tests mock upstream calls, so recorded fixtures (FIXTURES=1 in .env or the shell) must not intercept them
process.env.FIXTURES = '0';
// .env sets NODE_ENV=development, which would otherwise win over bun test's default of test
process.env.NODE_ENV = 'test';
