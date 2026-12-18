/**
 * Finishes rebuilding a deployed stage's work documents after a migration that changed the
 * search analyzer (ADR 0051): the deploy's migrator rebuilds for three minutes, which covers a
 * small stage; on demo's ~500k works this invokes the migrator with `{ "rebuild": "documents" }`
 * (three minutes a call, in chunks of 2,000 works) until none are left. Each call is one
 * synchronous Lambda invocation; re-running is harmless (it rebuilds only stale documents).
 * Writes to the stage's database: run it only where you would deploy. After scripts/aws-guard.sh.
 *
 *   npm run search:rebuild -- --stage demo
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { fromIni } from '@aws-sdk/credential-providers';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadDeploymentTarget } from '../infra/lib/deployment-target.js';
import { isValidStageName, PROJECT, resourceName } from '../infra/lib/stages.js';

export interface RebuildProgress {
  readonly rebuilt: number;
  readonly remaining: number;
  readonly elapsedMs: number;
}

/** One call of the migrator: its name and the payload that only rebuilds documents. */
export function rebuildInvocation(stage: string) {
  return {
    FunctionName: resourceName({ prefix: `${PROJECT}-${stage}` }, 'migrator'),
    InvocationType: 'RequestResponse' as const,
    Payload: JSON.stringify({ rebuild: 'documents' }),
  };
}

/** Calls are made until no document is left, or a call rebuilds none (something is wrong). */
export async function rebuildAll(
  invoke: () => Promise<RebuildProgress>,
  report: (progress: RebuildProgress, total: number) => void,
): Promise<number> {
  let total = 0;
  for (;;) {
    const progress = await invoke();
    total += progress.rebuilt;
    report(progress, total);
    if (progress.remaining === 0) return total;
    if (progress.rebuilt === 0) {
      throw new Error(
        `${String(progress.remaining)} documents left, but the last call rebuilt none`,
      );
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { stage: { type: 'string' } } });
  const stage = values.stage;
  if (stage === undefined || !isValidStageName(stage)) {
    throw new Error('usage: npm run search:rebuild -- --stage <dev-name|test|demo|share>');
  }
  execFileSync(join(import.meta.dirname, 'aws-guard.sh'), ['--stage', stage], {
    stdio: ['ignore', 2, 'inherit'],
  });
  const target = loadDeploymentTarget(stage);
  const lambda = new LambdaClient({
    region: target.region,
    credentials: fromIni({ profile: target.profile }),
  });
  const invocation = rebuildInvocation(stage);
  const total = await rebuildAll(
    async () => {
      const response = await lambda.send(
        new InvokeCommand({ ...invocation, Payload: new TextEncoder().encode(invocation.Payload) }),
      );
      const text = new TextDecoder().decode(response.Payload);
      if (response.FunctionError !== undefined) throw new Error(`The rebuild failed: ${text}`);
      return (JSON.parse(text) as { documents: RebuildProgress }).documents;
    },
    (progress, sum) => {
      process.stdout.write(
        `${String(sum)} rebuilt, ${String(progress.remaining)} left (${(progress.elapsedMs / 1000).toFixed(0)} s)\n`,
      );
    },
  );
  process.stdout.write(`Done: ${String(total)} documents rebuilt on ${invocation.FunctionName}.\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
