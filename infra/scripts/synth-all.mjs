// Synthesizes every stage kind (with cdk-nag) so a stage-specific mistake fails `verify`.
// Runs offline: stacks resolve AZs with Fn::GetAZs and do no context lookups.
import { execFileSync } from 'node:child_process';

const stages = ['dev-verify', 'test', 'demo'];
// What `npm run deploy` passes from the stage's Edge output PublicApiBaseUrl, here AWS's example
// distribution, so a stage with a public site synthesizes it on every clone, offline.
const deployedApi = 'https://d111111abcdef8.cloudfront.net/api/v1';

for (const stage of stages) {
  console.log(`cdk synth -c stage=${stage}`);
  execFileSync(
    'npx',
    [
      'cdk',
      'synth',
      '--quiet',
      '--ci',
      '-c',
      `stage=${stage}`,
      '-c',
      `deployedApiBaseUrl=${deployedApi}`,
      '--output',
      `cdk.out/${stage}`,
    ],
    { stdio: 'inherit' },
  );
}
