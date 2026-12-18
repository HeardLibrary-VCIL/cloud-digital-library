import { AxeBuilder } from '@axe-core/playwright';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { expect, type Page } from '@playwright/test';
import { createDataApiDatabase, fileSets, type Database } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { pyramidKey } from '../../packages/iiif-image/src/pairtree.js';
import { buildPyramid, validatorImage } from '../../packages/iiif-image/test/fixtures.js';
import {
  required,
  StaffUsers,
  type StaffRole,
  type StaffUser,
} from '../integration/support/staff.js';
import { awsClientConfig, stackOutputs, stageUnderTest } from '../integration/support/stage.js';

/**
 * The deployed stage the e2e tests drive, plus run-scoped fixtures: throwaway staff users, a
 * work with two image file sets (pyramids in the derivatives bucket), and cleanup of everything
 * they or the tests created.
 */

export const run = `e2e${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

export interface Fixture {
  readonly stage: string;
  readonly uiUrl: string;
  readonly cognitoDomain: string;
  readonly users: Record<Exclude<StaffRole, 'none'>, StaffUser>;
  /** A work with access file sets `Front` and `Back` (in that order), both with pyramids. */
  readonly seeded: { readonly workId: string; readonly fileSetIds: readonly [string, string] };
  cleanup(): Promise<void>;
}

async function wake(db: Database): Promise<void> {
  // A paused writer takes ~15-30 s to resume; the Data API client retries meanwhile.
  await db.execute(sql`select 1`);
}

export async function setUp(): Promise<Fixture> {
  const stage = stageUnderTest();
  const [data, edge] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Edge'),
  ]);
  const staff = new StaffUsers(
    required(data, 'UserPoolId'),
    required(data, 'AdminUiClientId'),
    run,
  );
  const db = createDataApiDatabase(
    {
      resourceArn: required(data, 'ClusterArn'),
      secretArn: required(data, 'SecretArn'),
      database: required(data, 'DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  const s3 = new S3Client(awsClientConfig);
  const bucket = required(data, 'DerivativesBucketName');
  await wake(db);

  const [admin, editor, viewer] = await Promise.all([
    staff.create('admin'),
    staff.create('editor'),
    staff.create('viewer'),
  ]);

  // The seeded work goes through the API (revision, document, outbox like any work); its file
  // sets and pyramids are what ingest (S5b) will write.
  const uiUrl = required(edge, 'AdminUiUrl');
  const token = await staff.accessToken(editor);
  const created = await fetch(new URL('/api/admin/v1/works', uiUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      accessionNumber: `${run}-seeded`,
      mods: { titleInfo: [{ title: `Seeded postcard ${run}` }] },
    }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const workId = ((await created.json()) as { id: string }).id;
  const pyramid = await buildPyramid(validatorImage());
  const rows = await db
    .insert(fileSets)
    .values(
      ['Front', 'Back'].map((label, index) => ({
        workId,
        role: 'A' as const,
        rank: index + 1,
        accessionNumber: `${run}-${label.toLowerCase()}`,
        label,
        mime: 'image/tiff',
        width: pyramid.width,
        height: pyramid.height,
        status: 'complete' as const,
      })),
    )
    .returning({ id: fileSets.id });
  const ids = rows.map((row) => row.id);
  const keys: string[] = [];
  for (const id of ids) {
    const key = pyramidKey(id);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: pyramid.body,
        ContentType: 'image/tiff',
        Metadata: pyramid.metadata,
      }),
    );
    keys.push(key);
    await db.execute(sql`update file_sets set pyramid_key = ${key} where id = ${id}::uuid`);
  }
  const [front, back] = ids;
  if (front === undefined || back === undefined) throw new Error('file sets not created');

  return {
    stage,
    uiUrl,
    cognitoDomain: required(edge, 'CognitoDomainUrl'),
    users: { admin, editor, viewer },
    seeded: { workId, fileSetIds: [front, back] },
    async cleanup() {
      const like = `${run}%`;
      // Works of this run (cascading file sets, revisions, documents, memberships), the
      // collections the tests made, and their outbox rows.
      await db.execute(sql`
        delete from outbox where aggregate_id in (
          select id from works where accession_number like ${like}
          union select id from collections where slug like ${`${run.toLowerCase()}%`})`);
      await db.execute(sql`delete from works where accession_number like ${like}`);
      await db.execute(sql`delete from collections where slug like ${`${run.toLowerCase()}%`}`);
      await Promise.all(
        keys.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }))),
      );
      await staff.deleteAll();
    },
  };
}

/** Fails the test on CSP violations, uncaught errors and console errors of the page. */
export function watch(page: Page): { problems: string[] } {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      problems.push(`console: ${message.text()} (${message.location().url})`);
    }
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  // Where a CSP violation comes from (the console message alone does not say).
  void page.addInitScript(`document.addEventListener('securitypolicyviolation', (e) => {
    console.error('CSP ' + e.violatedDirective + ' at ' + e.sourceFile + ':' + e.lineNumber + ':' +
      e.columnNumber + ' ' + e.sample);
  });`);
  return { problems };
}

/** WCAG 2.2 A/AA through axe-core (with colour contrast, which needs a real browser). */
export async function expectAccessible(page: Page, screen: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    results.violations.map(
      (v) =>
        `${v.id} (${v.impact ?? ''}): ${v.help} — ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    ),
    `axe on ${screen}`,
  ).toEqual([]);
}

/**
 * Signs in through Cognito managed login, as staff do: the UI redirects there with a PKCE
 * authorize request, Cognito redirects back to /auth/callback, the UI exchanges the code.
 */
export async function signIn(page: Page, fixture: Fixture, user: StaffUser, path = '/works') {
  await page.goto(new URL(path, fixture.uiUrl).href);
  await page.waitForURL((url) => url.href.startsWith(fixture.cognitoDomain));
  await page
    .getByLabel(/username/i)
    .first()
    .fill(user.username);
  const password = page.getByLabel(/password/i).first();
  if (!(await password.isVisible())) {
    await page.getByRole('button', { name: /^next$/i }).click();
  }
  await password.fill(user.password);
  await page.getByRole('button', { name: /^(sign in|continue)$/i }).click();
  await page.waitForURL((url) => url.href.startsWith(new URL(path, fixture.uiUrl).href));
  await expect(page.getByRole('button', { name: user.username })).toBeVisible();
}
