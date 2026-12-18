/**
 * Starts the content embedder's image backfill on a deployed stage (S14a, ADR 0040): every
 * finished access image without a current Nova MME vector is embedded, a page at a time, the
 * function continuing itself until done. Images uploaded after the embedder was deployed are
 * embedded through the outbox; this covers what came before, a model change, and refusals worth
 * retrying. Re-running is harmless. After scripts/aws-guard.sh for the stage.
 *
 *   npm run embed:backfill -- --stage demo                 start it (asynchronous)
 *   npm run embed:backfill -- --stage demo --dry-run       count what it would embed, and wait
 *   npm run embed:backfill -- --stage demo --retry-refused also retry inputs refused before
 *
 * Progress and counts are in the function's log group, /cdl-<stage>/lambda/content-embedder.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { fromIni } from '@aws-sdk/credential-providers';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadDeploymentTarget } from '../infra/lib/deployment-target.js';
import { isValidStageName, PROJECT, resourceName } from '../infra/lib/stages.js';

export interface BackfillArgs {
  readonly stage: string;
  readonly dryRun: boolean;
  readonly retryRefused: boolean;
}

/** The invocation the script sends: a dry run waits for its counts; a real run is queued. */
export function backfillInvocation(args: BackfillArgs) {
  return {
    FunctionName: resourceName({ prefix: `${PROJECT}-${args.stage}` }, 'content-embedder'),
    InvocationType: args.dryRun ? ('RequestResponse' as const) : ('Event' as const),
    Payload: JSON.stringify({
      backfill: {
        ...(args.dryRun ? { dryRun: true } : {}),
        ...(args.retryRefused ? { retryRefused: true } : {}),
      },
    }),
  };
}

export function parseBackfillArgs(argv: readonly string[]): BackfillArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      stage: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'retry-refused': { type: 'boolean', default: false },
    },
  });
  if (values.stage === undefined || !isValidStageName(values.stage)) {
    throw new Error(
      'usage: npm run embed:backfill -- --stage <dev-name|test|demo|share> [--dry-run] [--retry-refused]',
    );
  }
  return { stage: values.stage, dryRun: values['dry-run'], retryRefused: values['retry-refused'] };
}

async function main(): Promise<void> {
  const args = parseBackfillArgs(process.argv.slice(2));
  execFileSync(join(import.meta.dirname, 'aws-guard.sh'), ['--stage', args.stage], {
    stdio: ['ignore', 2, 'inherit'],
  });
  const target = loadDeploymentTarget(args.stage);
  const lambda = new LambdaClient({
    region: target.region,
    credentials: fromIni({ profile: target.profile }),
  });
  const invocation = backfillInvocation(args);
  const response = await lambda.send(
    new InvokeCommand({ ...invocation, Payload: new TextEncoder().encode(invocation.Payload) }),
  );
  if (response.FunctionError !== undefined) {
    throw new Error(`The backfill failed: ${new TextDecoder().decode(response.Payload)}`);
  }
  process.stdout.write(
    args.dryRun
      ? `${new TextDecoder().decode(response.Payload)}\n`
      : `Backfill started on ${invocation.FunctionName}; follow /cdl-${args.stage}/lambda/content-embedder.\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
