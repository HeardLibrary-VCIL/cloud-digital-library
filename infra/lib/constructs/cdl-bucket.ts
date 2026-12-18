import { Duration, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { resourceName, type StageConfig } from '../stages.js';
import { ownProviderLogGroup } from './raw-resources.js';

/** Construct ID CDK gives the per-stack provider behind `autoDeleteObjects`. */
const AUTO_DELETE_PROVIDER_ID = 'Custom::S3AutoDeleteObjectsCustomResourceProvider';

export interface CdlBucketProps {
  readonly stage: StageConfig;
  /** Middle part of the bucket name `cdl-<stage>-<purpose>-<account>`, e.g. `masters`. */
  readonly purpose: string;
  /**
   * Where S3 server access logs go (a bucket made with `CdlBucket.forAccessLogs`). Omit only
   * for the access-log bucket itself.
   */
  readonly serverAccessLogs?: { readonly bucket: s3.Bucket; readonly prefix: string };
  readonly versioned?: boolean;
  /** Expire current objects this many days after creation (e.g. the ingest drop zone). */
  readonly expireAfterDays?: number;
}

/**
 * The stage's standard S3 bucket (build plan §6.2, §6.10, §6.12): Block Public Access,
 * bucket-owner-enforced ownership (no ACLs), SSE-S3, TLS 1.2+ only, server access logs,
 * incomplete multipart uploads aborted after 7 days, noncurrent versions expired after 30 days
 * outside `demo`, and the stage's removal policy (dev stages also empty the bucket on delete).
 */
export class CdlBucket extends s3.Bucket {
  /** `cdl-<stage>-<purpose>-<account>`, as a plain string (no cross-stack reference). */
  static nameFor(stage: StageConfig, purpose: string): string {
    return resourceName(stage, `${purpose}-${stage.env.account}`);
  }

  /** The bucket name as a plain string, for literal ARNs in IAM policies. */
  readonly literalName: string;

  /**
   * The stage's server access log bucket. S3 log delivery may write to it only for this
   * account's `cdl-<stage>-*` buckets: one bucket-policy statement covers buckets in every
   * stack, so other stacks never have to modify this one's policy (which would be a cycle).
   */
  static forAccessLogs(scope: Construct, id: string, stage: StageConfig): CdlBucket {
    const bucket = new CdlBucket(scope, id, {
      stage,
      purpose: 'access-logs',
      expireAfterDays: stage.logRetention,
    });
    const stack = Stack.of(bucket);
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowStageServerAccessLogs',
        principals: [new iam.ServicePrincipal('logging.s3.amazonaws.com')],
        actions: ['s3:PutObject'],
        resources: [bucket.arnForObjects('*')],
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: { 'aws:SourceArn': `arn:${stack.partition}:s3:::${stage.prefix}-*` },
        },
      }),
    );
    return bucket;
  }

  constructor(scope: Construct, id: string, props: CdlBucketProps) {
    const { stage, purpose, serverAccessLogs, versioned = false, expireAfterDays } = props;
    super(scope, id, {
      bucketName: CdlBucket.nameFor(stage, purpose),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned,
      removalPolicy: stage.removalPolicy,
      autoDeleteObjects: stage.autoDeleteObjects,
      lifecycleRules: [
        {
          id: 'abort-incomplete-multipart-uploads',
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
        ...(expireAfterDays !== undefined
          ? [{ id: 'expire-objects', expiration: Duration.days(expireAfterDays) }]
          : []),
        ...(versioned && stage.kind !== 'demo'
          ? [
              {
                id: 'expire-noncurrent-versions',
                noncurrentVersionExpiration: Duration.days(30),
                expiredObjectDeleteMarker: true,
              },
            ]
          : []),
      ],
    });

    this.literalName = CdlBucket.nameFor(stage, purpose);

    if (serverAccessLogs !== undefined) {
      // Set on the L1 rather than through `serverAccessLogsBucket`, which would add a statement
      // to the log bucket's policy from this stack (see `forAccessLogs`).
      (this.node.defaultChild as s3.CfnBucket).loggingConfiguration = {
        destinationBucketName: serverAccessLogs.bucket.bucketName,
        logFilePrefix: serverAccessLogs.prefix,
      };
    }

    if (stage.autoDeleteObjects) {
      const stack = Stack.of(this);
      const logGroupId = 'S3AutoDeleteObjectsLogs';
      if (stack.node.tryFindChild(logGroupId) === undefined) {
        ownProviderLogGroup(stack, stage, {
          providerId: AUTO_DELETE_PROVIDER_ID,
          id: logGroupId,
          name: `s3-auto-delete-objects/${shortStackName(stack, stage)}`,
        });
      }
    }
  }
}

/** `Cdl-dev-mz-Data` → `data`. */
function shortStackName(stack: Stack, stage: StageConfig): string {
  return stack.stackName.slice(`Cdl-${stage.name}-`.length).toLowerCase();
}
