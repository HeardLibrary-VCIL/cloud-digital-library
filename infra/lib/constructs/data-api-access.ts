import type * as iam from 'aws-cdk-lib/aws-iam';
import type * as rds from 'aws-cdk-lib/aws-rds';

/**
 * What a function needs to reach the stage database through the RDS Data API (build plan §6.2):
 * `rds-data:*Statement`/`*Transaction` on this cluster only, plus read access to its secret.
 */
export interface DataApiDatabase {
  readonly cluster: rds.DatabaseCluster;
  readonly databaseName: string;
}

/** Variable names match `DATA_API_ENV` in `@cdl/db`. */
export function dataApiEnvironment(database: DataApiDatabase): Record<string, string> {
  const secret = database.cluster.secret;
  if (secret === undefined) throw new Error('The cluster has no generated secret.');
  return {
    CDL_DB_CLUSTER_ARN: database.cluster.clusterArn,
    CDL_DB_SECRET_ARN: secret.secretArn,
    CDL_DB_NAME: database.databaseName,
  };
}

export function grantDataApiAccess(database: DataApiDatabase, grantee: iam.IGrantable): void {
  database.cluster.grantDataApiAccess(grantee);
}
