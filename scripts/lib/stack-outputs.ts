import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { fromIni } from '@aws-sdk/credential-providers';
import { loadDeploymentTarget } from '../../infra/lib/deployment-target.js';
import { stackName } from '../../infra/lib/stages.js';

/**
 * The outputs of one deployed stack of a stage, `Cdl-<stage>-<name>` (CloudFormation
 * DescribeStacks, read-only), with the stage's deployment target from cdl.local.json; undefined
 * when the stack does not exist. Deployed URLs are read from here rather than written down
 * (ADR 0038).
 */
export async function stackOutputs(
  stage: string,
  name: string,
): Promise<Record<string, string> | undefined> {
  const target = loadDeploymentTarget(stage);
  const client = new CloudFormationClient({
    region: target.region,
    credentials: fromIni({ profile: target.profile }),
  });
  const StackName = stackName({ name: stage }, name);
  try {
    const { Stacks } = await client.send(new DescribeStacksCommand({ StackName }));
    return Object.fromEntries(
      (Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']),
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('does not exist')) return undefined;
    throw error;
  }
}
