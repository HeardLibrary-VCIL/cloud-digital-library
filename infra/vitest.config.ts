import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'infra',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Synthesizing CDK apps with cdk-nag takes a few seconds per test file.
    testTimeout: 60_000,
    // Tests synthesize for the placeholder target of test/fixtures/cdl.local.json, whatever the
    // repo's cdl.local.json or the shell holds (empty variables count as unset).
    env: {
      CDL_LOCAL_CONFIG: `${import.meta.dirname}/test/fixtures/cdl.local.json`,
      CDL_AWS_ACCOUNT: '',
      CDL_AWS_REGION: '',
      CDL_AWS_PROFILE: '',
      CDL_SSO_SESSION: '',
    },
  },
});
