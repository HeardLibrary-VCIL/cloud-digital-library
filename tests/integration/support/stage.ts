import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { fromIni } from '@aws-sdk/credential-providers';
import { loadDeploymentTarget } from '../../../infra/lib/deployment-target.js';
import { isValidStageName, stackName } from '../../../infra/lib/stages.js';

/**
 * The stage under test, from `scripts/test-integration.sh --stage <stage>` (CDL_STAGE). The
 * script has already run the account guard; the clients below use the same profile and region.
 */
export function stageUnderTest(): string {
  const stage = process.env['CDL_STAGE'];
  if (stage === undefined || !isValidStageName(stage)) {
    throw new Error(
      'Run the integration tests through `npm run test:integration -- --stage <stage>`.',
    );
  }
  return stage;
}

/** The deployment target of the stage under test (cdl.local.json, as the script resolved it). */
export const deploymentTarget = loadDeploymentTarget(process.env['CDL_STAGE']);

export const awsClientConfig = {
  region: deploymentTarget.region,
  credentials: fromIni({ profile: deploymentTarget.profile }),
};

/** The outputs of `Cdl-<stage>-<name>`; throws when the stack is missing or incomplete. */
export async function stackOutputs(stage: string, name: string): Promise<Record<string, string>> {
  const cloudformation = new CloudFormationClient(awsClientConfig);
  const { Stacks } = await cloudformation.send(
    new DescribeStacksCommand({ StackName: stackName({ name: stage }, name) }),
  );
  const stack = Stacks?.[0];
  if (!stack?.StackStatus?.endsWith('_COMPLETE') || stack.StackStatus.includes('DELETE')) {
    throw new Error(`Stack ${stackName({ name: stage }, name)} is ${String(stack?.StackStatus)}`);
  }
  return Object.fromEntries(
    (stack.Outputs ?? []).map((output) => [output.OutputKey ?? '', output.OutputValue ?? '']),
  );
}

/** `fetch` with retries on network errors (a new CloudFront domain can take a moment to resolve). */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  attempts = 6,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, { redirect: 'manual', ...init });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw lastError;
}
