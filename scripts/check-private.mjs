// Fails when a tracked (or new, unignored) file names a private deployment detail (ADR 0038):
//   - a 12-digit AWS account id other than the obvious examples, an AWS SSO role name,
//     a CloudFront distribution domain other than AWS's example, a Cognito user pool id;
//   - a home directory path with a real user name in it (`/Users/<name>/`, `/home/<name>/`);
//   - a value from the local deployment target (cdl.local.json, CDL_AWS_* variables): its
//     account, profile and SSO session, the hosts of its public-site URLs and any string in its
//     optional "private" list; and this machine's user name and git email;
//   - a private term of the project: internal tool names and the names of people and partners
//     from its planning, which must stay out of the public repository. They are kept here as
//     SHA-256 hashes of the lowercase word, so the check names none of them either (`.gitignore`
//     is exempt: it ignores a local tool's working directory by name).
// The private values are read from those places, never written here.
//
// With --range <revisions> (e.g. origin/main..HEAD, or one commit for its whole history) or
// --pushed (the commits `git push` would send: @{push}..HEAD, else @{upstream}..HEAD, else
// origin/main..HEAD), the messages of those commits are checked the same way, after the files.
//
// Usage: node scripts/check-private.mjs [--range <revisions> | --pushed]
//        (plain form in npm run verify; --pushed in the pre-push hook; --range in CI)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = join(import.meta.dirname, '..');
/** AWS documentation example accounts: the test placeholder and the scripts tests' target. */
const EXAMPLE_ACCOUNTS = new Set(['123456789012', '111122223333']);
/** One digit twelve times (000000000000, 111111111111) is a test value too. */
const isExample = (account) => EXAMPLE_ACCOUNTS.has(account) || /^(\d)\1{11}$/.test(account);
/** Twelve digits standing alone, other than the last group of a UUID. */
const ACCOUNT_ID =
  /(?<![A-Za-z0-9])(?<![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-)[0-9]{12}(?![A-Za-z0-9])/gi;
const SSO_ROLE = /AWSReservedSSO_[A-Za-z0-9_+=,.@-]+/g;
/** A distribution's default domain; AWS's documentation example is allowed. */
const CLOUDFRONT = /(?<![A-Za-z0-9-])d[a-z0-9]{8,16}\.cloudfront\.net/g;
const EXAMPLE_CLOUDFRONT = new Set(['d111111abcdef8.cloudfront.net']);
/** `<region>_<9 characters>`; test fakes are shorter or say EXAMPLE. */
const USER_POOL_ID = /(?<![A-Za-z0-9])[a-z]{2}-[a-z]+-[0-9]_[A-Za-z0-9]{9}(?![A-Za-z0-9])/g;
const HOME_PATH = /\/(?:Users|home)\/([A-Za-z0-9._-]+)\//g;
/** SHA-256 of each private term (one lowercase word); add a term with `printf %s word | shasum -a 256`. */
const PRIVATE_TERM_HASHES = new Set([
  'b27ee0faae720916940f1ab2872c9d246ec0e176c15e44ef08239f9956096145',
  '6accd937d574615b71052b44f5df52a368034ab02198eff32d7212c64597608d',
  'dc12c22f0cab5fd6943c2870d9b8eaf55902c02ced0519a66cdb96bc47ac698a',
  '695d8a635e7168052998bf82256d4977c2571de8f8a3ce992b366747ae2b6986',
  '0d2c690e7dd5f94780383e9dfa1f4def044319104ad16ab15e45eeb2a8dfc81b',
  'ae74f72d212fb9871302a2459aeaf7b20bc2f792e4852be648a7d4e63967d9b1',
]);
/** Files the private terms may appear in. */
const TERM_EXEMPT = new Set(['.gitignore']);
const WORD = /[A-Za-z][A-Za-z0-9]*/g;
const termCache = new Map();
/** The private terms on a line, as they are written there. */
function privateTerms(line) {
  const found = [];
  for (const [word] of line.matchAll(WORD)) {
    const key = word.toLowerCase();
    let hit = termCache.get(key);
    if (hit === undefined) {
      hit = PRIVATE_TERM_HASHES.has(createHash('sha256').update(key).digest('hex'));
      termCache.set(key, hit);
    }
    if (hit) found.push(word);
  }
  return found;
}
/** User, profile and directory names too generic to be private. */
const GENERIC = new Set([
  '...',
  'admin',
  'codespace',
  'default',
  'ec2-user',
  'jdoe',
  'me',
  'node',
  'root',
  'runner',
  'someone',
  'ubuntu',
  'user',
  'username',
  'vscode',
  'you',
]);

/** The private values of the local deployment target and of this machine. */
function privateValues() {
  const values = new Set();
  const add = (value) => {
    if (
      typeof value === 'string' &&
      value.length >= 3 &&
      !GENERIC.has(value.toLowerCase()) &&
      // A placeholder left from cdl.local.example.json, e.g. <AWS_PROFILE>.
      !/^<[^<>]+>$/.test(value)
    ) {
      values.add(value);
    }
  };
  const file = resolve(process.env['CDL_LOCAL_CONFIG'] || join(REPO, 'cdl.local.json'));
  if (existsSync(file)) {
    const visit = (node) => {
      if (typeof node !== 'object' || node === null) return;
      for (const [key, value] of Object.entries(node)) {
        if (['account', 'profile', 'ssoSession'].includes(key)) add(value);
        else if (['apiBaseUrl', 'previewImage'].includes(key)) {
          if (typeof value === 'string' && URL.canParse(value)) add(new URL(value).hostname);
        } else if (key === 'private' && Array.isArray(value)) value.forEach(add);
        else visit(value);
      }
    };
    try {
      visit(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      console.error(`check:private: cannot read ${file}: ${error.message}`);
      process.exit(1);
    }
  }
  for (const name of ['CDL_AWS_ACCOUNT', 'CDL_AWS_PROFILE', 'CDL_SSO_SESSION']) {
    add(process.env[name]);
  }
  add(userInfo().username);
  try {
    add(execFileSync('git', ['config', 'user.email'], { cwd: REPO, encoding: 'utf8' }).trim());
  } catch {
    // No git email configured.
  }
  return [...values].filter((value) => !isExample(value) && !EXAMPLE_CLOUDFRONT.has(value));
}

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literals = privateValues().map(
  (value) => new RegExp(`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`, 'i'),
);

/** What a line names that must stay private, in words (empty when nothing). */
function lineFindings(line, { terms = true } = {}) {
  const found = [];
  for (const [match] of line.matchAll(ACCOUNT_ID)) {
    if (!isExample(match)) found.push(`AWS account id ${match}`);
  }
  for (const [match] of line.matchAll(SSO_ROLE)) found.push(`SSO role ${match}`);
  for (const [match] of line.matchAll(CLOUDFRONT)) {
    if (!EXAMPLE_CLOUDFRONT.has(match)) found.push(`CloudFront domain ${match}`);
  }
  for (const [match] of line.matchAll(USER_POOL_ID)) {
    if (!/example/i.test(match)) found.push(`Cognito user pool id ${match}`);
  }
  for (const [match, name] of line.matchAll(HOME_PATH)) {
    if (!GENERIC.has(name.toLowerCase())) found.push(`home directory ${match}`);
  }
  if (literals.some((pattern) => pattern.test(line))) {
    found.push('a value from the local deployment target or this machine');
  }
  if (terms) {
    for (const term of privateTerms(line)) found.push(`private term ${term}`);
  }
  return found;
}

const git = (args) =>
  execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** The revisions named by --range or --pushed; null without either. */
function commitRange(args) {
  if (args.length === 0) return null;
  if (args[0] === '--range' && args.length === 2 && args[1] !== '') return args[1];
  if (args[0] === '--pushed' && args.length === 1) {
    for (const base of ['@{push}', '@{upstream}', 'origin/main']) {
      try {
        git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
        return `${base}..HEAD`;
      } catch {
        // Not there; try the next.
      }
    }
    console.log('check:private: no upstream or origin/main; no commit messages checked');
    return '';
  }
  console.error('Usage: node scripts/check-private.mjs [--range <revisions> | --pushed]');
  process.exit(2);
}

const range = commitRange(process.argv.slice(2));

const files = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  .split('\0')
  .filter(Boolean);

const findings = [];
for (const file of new Set(files)) {
  const path = join(REPO, file);
  if (!existsSync(path)) continue;
  const bytes = readFileSync(path);
  if (bytes.subarray(0, 8000).includes(0)) continue;
  const terms = !TERM_EXEMPT.has(file);
  bytes
    .toString('utf8')
    .split('\n')
    .forEach((line, index) => {
      for (const what of lineFindings(line, { terms }))
        findings.push(`${file}:${index + 1}: ${what}`);
    });
}

let commits = 0;
if (range) {
  // NUL after each message: hash, then the raw message (subject and body).
  const log = git(['log', '--format=%H%n%B%x00', range]);
  for (const entry of log.split('\0')) {
    const [hash, ...lines] = entry.replace(/^\n/, '').split('\n');
    if (!hash) continue;
    commits += 1;
    lines.forEach((line, index) => {
      for (const what of lineFindings(line)) {
        findings.push(`commit ${hash.slice(0, 12)} message line ${index + 1}: ${what}`);
      }
    });
  }
}

if (findings.length > 0) {
  console.error(findings.join('\n'));
  console.error(
    `check:private: ${findings.length} private deployment detail(s). Use placeholders ` +
      '(123456789012, d111111abcdef8.cloudfront.net, <ACCOUNT_ID>, <AWS_PROFILE>, ' +
      '<SSO_SESSION>, <STAFF_UI_DOMAIN>, ~/ for home directories); the real values belong in ' +
      'cdl.local.json, which git ignores. Leave private terms out (say what the role is, e.g. ' +
      '"the implementation partner"); for a commit message, reword it before pushing.',
  );
  process.exit(1);
}
console.log(
  `check:private: OK (${files.length} files` +
    (range ? `, ${commits} commit message${commits === 1 ? '' : 's'} in ${range})` : ')'),
);
