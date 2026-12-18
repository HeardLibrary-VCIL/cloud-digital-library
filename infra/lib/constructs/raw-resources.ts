import { CfnResource, TagManager, type IAspect, type Stack } from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { IConstruct } from 'constructs';
import type { StageConfig } from '../stages.js';

/**
 * Resource types that CDK sometimes emits as raw `CfnResource`s (e.g. the handler and role of a
 * `CustomResourceProvider`) and that `Tags.of()` therefore skips, although CloudFormation
 * accepts a `Tags` list for them.
 */
const RAW_TAGGABLE_TYPES = new Set(['AWS::IAM::Role', 'AWS::Lambda::Function']);

/** Applies the stage tags to raw CfnResources that the `Tags` aspect cannot reach. */
export class TagRawResources implements IAspect {
  constructor(private readonly tags: Readonly<Record<string, string>>) {}

  visit(node: IConstruct): void {
    if (!(node instanceof CfnResource) || TagManager.isTaggable(node)) return;
    if (!RAW_TAGGABLE_TYPES.has(node.cfnResourceType)) return;
    node.addPropertyOverride(
      'Tags',
      Object.entries(this.tags).map(([Key, Value]) => ({ Key, Value })),
    );
  }
}

/** A property as passed to a raw `CfnResource` (CDK keeps them in the protected `_cfnProperties`). */
function rawProperty(resource: CfnResource, name: string): unknown {
  return (resource as unknown as { _cfnProperties: Record<string, unknown> })._cfnProperties[name];
}

/**
 * Gives a CDK-internal `CustomResourceProvider` handler a stage-owned log group with retention
 * and the stage removal policy. Without it Lambda creates `/aws/lambda/<name>` on first invoke,
 * which never expires and outlives `cdk destroy`.
 *
 * The provider role's `AWSLambdaBasicExecutionRole` (which allows `logs:CreateLogGroup` on `*`)
 * is replaced by write access to this log group only. Otherwise the logs of the provider's final
 * Delete invocation, delivered after CloudFormation has removed the log group, re-create it
 * without retention and leave it behind (seen on the first dev-stage teardown).
 */
export function ownProviderLogGroup(
  stack: Stack,
  stage: StageConfig,
  options: {
    /** Construct ID of the provider at stack level, e.g. `Custom::VpcRestrictDefaultSGCustomResourceProvider`. */
    readonly providerId: string;
    /** Construct ID for the new log group. */
    readonly id: string;
    /** Log group name suffix, e.g. `vpc-restrict-default-sg`. */
    readonly name: string;
  },
): logs.LogGroup {
  const { providerId, id, name } = options;
  const provider = stack.node.tryFindChild(providerId);
  const handler = provider?.node.tryFindChild('Handler');
  const role = provider?.node.tryFindChild('Role');
  if (
    !(handler instanceof CfnResource) ||
    handler.cfnResourceType !== 'AWS::Lambda::Function' ||
    !(role instanceof CfnResource) ||
    role.cfnResourceType !== 'AWS::IAM::Role'
  ) {
    throw new Error(`No CustomResourceProvider found at ${stack.stackName}/${providerId}`);
  }
  const logGroup = new logs.LogGroup(stack, id, {
    logGroupName: `/${stage.prefix}/custom-resource/${name}`,
    retention: stage.logRetention,
    removalPolicy: stage.removalPolicy,
  });
  handler.addPropertyOverride('LoggingConfig', { LogGroup: logGroup.logGroupName });
  handler.node.addDependency(logGroup);

  role.addPropertyDeletionOverride('ManagedPolicyArns');
  const policy = {
    PolicyName: 'WriteOwnLogGroup',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          Resource: logGroup.logGroupArn,
        },
      ],
    },
  };
  // A provider with policy statements renders one inline policy ("Inline") at index 0; append
  // ours after it. Others (e.g. S3 auto-delete, whose access comes from the bucket policy)
  // render no `Policies` at all, and an index override would then produce an object.
  if (stack.resolve(rawProperty(role, 'Policies')) === undefined) {
    role.addPropertyOverride('Policies', [policy]);
  } else {
    role.addPropertyOverride('Policies.1', policy);
  }
  return logGroup;
}
