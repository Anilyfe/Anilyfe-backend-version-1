const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');
const crypto = require('crypto');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');

const backendRoot = path.resolve(__dirname, '..');
const envPath = path.join(backendRoot, '.env');
const examplePath = path.join(backendRoot, '.env.example');

const QUESTIONS = [
  {
    name: 'PAYSTACK_SECRET_KEY',
    what: 'Private key the backend uses to authenticate Paystack API requests.',
    where: 'Paystack dashboard, Settings, API Keys and Webhooks (newer dashboards: Developers, API configuration).',
    example: 'sk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    note: 'Live keys start with sk_live_.',
    mixup: 'This is not the public key. It must never be shared.',
    secret: true,
    validate: value => /^sk_(test|live)_[A-Za-z0-9]{30,60}$/.test(value),
    shape: 'Paystack secret key (sk_test_ or sk_live_ followed by about 40 letters and numbers)'
  },
  {
    name: 'PAYSTACK_PUBLIC_KEY',
    what: 'Public Paystack key used to identify the account for checkout.',
    where: 'The same Paystack API Keys and Webhooks page.',
    example: 'pk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    note: 'Live keys start with pk_live_; use the same mode as the secret key.',
    mixup: 'It must be in the same mode (test or live) as the secret key.',
    secret: false,
    validate: value => /^pk_(test|live)_[A-Za-z0-9]{30,60}$/.test(value),
    shape: 'Paystack public key (pk_test_ or pk_live_ followed by about 40 letters and numbers)'
  },
  {
    name: 'R2_ACCOUNT_ID',
    what: 'Identifier for the Cloudflare account that owns the R2 bucket.',
    where: 'Cloudflare dashboard, R2 Object Storage overview page, on the right side; it is also the first part of the R2 endpoint.',
    example: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
    mixup: 'It is not your email, account name, or bucket name.',
    secret: false,
    validate: value => /^[a-f0-9]{32}$/i.test(value),
    shape: '32 hexadecimal letters and numbers (a to f and 0 to 9)'
  },
  {
    name: 'R2_ACCESS_KEY_ID',
    what: 'Identifier for the R2 API token used by the backend.',
    where: 'Shown right after creating an R2 API token, labelled Access Key ID.',
    example: '1234abcd1234abcd1234abcd1234abcd',
    mixup: 'It is not the Token value.',
    secret: true,
    validate: value => /^[A-Za-z0-9]{32}$/.test(value),
    shape: '32 letters and numbers'
  },
  {
    name: 'R2_SECRET_ACCESS_KEY',
    what: 'Private key paired with the R2 Access Key ID.',
    where: 'Shown on the same screen, labelled Secret Access Key. Cloudflare shows it only once.',
    example: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
    mixup: 'If it was lost, create a new token. It cannot be shown again.',
    secret: true,
    validate: value => /^[A-Za-z0-9]{64}$/.test(value),
    shape: '64 letters and numbers'
  },
  {
    name: 'R2_BUCKET',
    what: 'Exact name of the R2 bucket that stores marketplace files.',
    where: 'Cloudflare dashboard, R2 Object Storage, in the list of buckets. Copy the name exactly.',
    example: 'anilyfe-images',
    mixup: 'It is a name, not a web address.',
    secret: false,
    validate: value => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value),
    shape: 'lowercase letters, numbers, and hyphens (3 to 63 characters)'
  },
  {
    name: 'R2_PUBLIC_URL',
    what: 'Public HTTPS base address used to serve files from the bucket.',
    where: 'Cloudflare dashboard, open the bucket, Settings, Public access. Use its custom domain or r2.dev address.',
    example: 'https://cdn.yourdomain.com or https://pub-0f1e2d3c4b5a69788796a5b4c3d2e1f0.r2.dev',
    mixup: 'It must start with https://, have no trailing slash, and not end in r2.cloudflarestorage.com.',
    secret: false,
    validate: value => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password &&
          !url.search && !url.hash && !value.endsWith('/') &&
          !url.hostname.endsWith('.r2.cloudflarestorage.com');
      } catch {
        return false;
      }
    },
    shape: 'an HTTPS custom domain or public r2.dev URL with no trailing slash'
  }
];

const SAFE_DEFAULTS = new Map([
  ['INVITE_EXPIRY_HOURS', '48'],
  ['MAX_WRONG_TRIES', '3']
]);

function questionsForMode(r2Only) {
  return r2Only ? QUESTIONS.filter(question => question.name.startsWith('R2_')) : QUESTIONS;
}

function parseEnv(text) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2];
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values.set(match[1], value);
  }
  return values;
}

function showHelp(question) {
  console.log('\n┌────────────────────────────────────────────────────────────');
  console.log(`│ ${question.name}`);
  console.log(`│ What: ${question.what}`);
  console.log(`│ Where: ${question.where}`);
  console.log(`│ Looks like: ${question.example} — this example is fake`);
  if (question.note) console.log(`│ Note: ${question.note}`);
  console.log(`│ Common mix-up: ${question.mixup}`);
  console.log('└────────────────────────────────────────────────────────────');
}

function questionVisible(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(prompt, answer => {
    rl.close();
    resolve(answer.trim());
  }));
}

function questionHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
      reject(new Error('Hidden key entry needs an interactive terminal. Run node tools/setup-keys.js in your terminal.'));
      return;
    }
    process.stdout.write(prompt);
    let value = '';
    const finish = answer => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(answer);
    };
    const onData = chunk => {
      for (const character of chunk) {
        const code = character.charCodeAt(0);
        if (code === 3) {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', onData);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (code === 13 || code === 10) {
          finish(value);
          return;
        }
        if (code === 127 || code === 8) {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else if (code >= 32) {
          value += character;
          process.stdout.write('*');
        }
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
  });
}

function validateAnswer(question, value) {
  if (!value || question.validate(value)) return null;
  if (['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'].includes(question.name)) {
    return `This is ${value.length} characters, but ${question.name.replace(/_/g, ' ')} should be ${question.shape}.`;
  }
  return `That does not look like ${question.shape}.`;
}

function checkIgnoredEnv(backendRootPath) {
  const gitignorePath = path.join(backendRootPath, '.gitignore');
  if (!fs.existsSync(gitignorePath) || !fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).some(line => line.trim() === '.env' || line.trim() === '.env*')) {
    console.warn('Warning: .env is not listed in this folder’s .gitignore. Add .env before continuing; never commit it.');
  }
}

function appendMissingLines(original, values) {
  const lines = original.split(/\r?\n/);
  const present = new Set();
  for (const line of lines) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (match) present.add(match[1]);
  }
  for (const [name, value] of values) {
    if (!present.has(name)) lines.push(`${name}=${value}`);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
}

function requestPaystack(secretKey) {
  return new Promise((resolve, reject) => {
    const request = https.get({
      hostname: 'api.paystack.co',
      path: '/bank?country=nigeria&perPage=1',
      headers: { Authorization: `Bearer ${secretKey}` },
      timeout: 10000
    }, response => {
      response.resume();
      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`Paystack returned HTTP ${response.statusCode}. Check that the secret key is correct and active.`));
      });
    });
    request.on('error', () => reject(new Error('Could not reach Paystack. Check your internet connection and try again.')));
    request.on('timeout', () => request.destroy(new Error('Paystack request timed out. Check your connection and try again.')));
  });
}

function requestPublicUrl(url) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = https.get({
      hostname: parsed.hostname,
      path: `${parsed.pathname}${parsed.search}`,
      timeout: 10000
    }, response => {
      response.resume();
      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`The public URL returned HTTP ${response.statusCode}. Turn on public access and check the URL.`));
      });
    });
    request.on('error', () => reject(new Error('Could not reach the R2 public URL. Check that it is enabled and correctly copied.')));
    request.on('timeout', () => request.destroy(new Error('The R2 public URL request timed out. Check the URL and try again.')));
  });
}

async function verifyR2(values) {
  const account = values.get('R2_ACCOUNT_ID');
  const accessKey = values.get('R2_ACCESS_KEY_ID');
  const secretKey = values.get('R2_SECRET_ACCESS_KEY');
  const bucket = values.get('R2_BUCKET');
  const publicUrl = values.get('R2_PUBLIC_URL');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey }
  });
  const key = `anilyfe-setup-check-${crypto.randomBytes(12).toString('hex')}.txt`;
  let uploaded = false;
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.from('ANILyfe R2 setup test'),
      ContentType: 'text/plain'
    }));
    uploaded = true;
    console.log('R2 test upload: passed.');
    await requestPublicUrl(`${publicUrl}/${key}`);
    console.log('R2 public URL request: passed.');
  } catch (error) {
    const code = String(error.name || error.Code || '');
    if (code === 'AccessDenied' || code === 'Forbidden') {
      throw new Error('R2 rejected the upload. Check Object Read and Object Write permissions and the token bucket scope.');
    }
    if (code === 'NoSuchBucket' || code === 'NotFound') {
      throw new Error('R2 could not find that bucket. Check the bucket name and account ID.');
    }
    if (code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch') {
      throw new Error('R2 rejected the credentials. Check that the account ID, Access Key ID, and Secret Access Key are from the same token.');
    }
    throw new Error('R2 verification failed. Check the account ID, token permissions, bucket name, and public URL.');
  } finally {
    if (uploaded) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      } catch {
        console.warn('The R2 test object could not be removed automatically. Delete the object beginning anilyfe-setup-check- in the bucket.');
      }
    }
    client.destroy();
  }
}

async function main() {
  const r2Only = process.argv.includes('--r2-only');
  if (!fs.existsSync(envPath) || !fs.existsSync(examplePath)) {
    throw new Error('The backend .env and .env.example must exist. Create .env before running this tool.');
  }
  checkIgnoredEnv(backendRoot);
  const original = fs.readFileSync(envPath, 'utf8');
  const existing = parseEnv(original);
  const pending = new Map();

  for (const question of questionsForMode(r2Only)) {
    showHelp(question);
    const answer = await (question.secret
      ? questionHidden(`${question.name} (hidden; Enter keeps saved value): `)
      : questionVisible(`${question.name} (Enter keeps saved value): `));
    const value = answer || existing.get(question.name) || '';
    if (!value) {
      console.log(`No saved value for ${question.name}.`);
      continue;
    }
    const error = validateAnswer(question, value);
    if (error) {
      console.log(`Looks wrong: ${error}`);
      process.exitCode = 2;
      return;
    }
    pending.set(question.name, value);
  }

  const secretKey = pending.get('PAYSTACK_SECRET_KEY') || existing.get('PAYSTACK_SECRET_KEY');
  const publicKey = pending.get('PAYSTACK_PUBLIC_KEY') || existing.get('PAYSTACK_PUBLIC_KEY');
  if (!r2Only && secretKey && publicKey && secretKey.slice(3, 7) !== publicKey.slice(3, 7)) {
    console.log('Looks wrong: the Paystack secret and public keys are in different modes. Use two test keys or two live keys.');
    process.exitCode = 2;
    return;
  }

  if (!r2Only) {
    for (const [name, value] of SAFE_DEFAULTS) {
      if (!existing.has(name)) pending.set(name, value);
    }
    for (const name of SAFE_DEFAULTS.keys()) {
      if (!existing.has(name)) console.log(`Safe default: ${name}=${SAFE_DEFAULTS.get(name)}`);
    }
  }

  const candidate = new Map(existing);
  for (const [name, value] of pending) candidate.set(name, value);
  let checksPassed = true;
  if (!r2Only) {
    if (candidate.has('PAYSTACK_SECRET_KEY')) {
      try {
        await requestPaystack(candidate.get('PAYSTACK_SECRET_KEY'));
        console.log('Paystack key check: passed.');
      } catch (error) {
        checksPassed = false;
        console.log(`Paystack key check failed: ${error.message}`);
      }
    } else {
      checksPassed = false;
      console.log('Paystack key check skipped: PAYSTACK_SECRET_KEY is missing.');
    }
  }

  const r2Names = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL'];
  if (r2Names.every(name => candidate.has(name) && candidate.get(name))) {
    try {
      await verifyR2(candidate);
    } catch (error) {
      checksPassed = false;
      console.log(`R2 check failed: ${error.message}`);
      console.log('Check that the API token has Object Read and Object Write access for this bucket, and that public access is enabled.');
    }
  } else {
    checksPassed = false;
    console.log('R2 checks skipped: one or more R2 values are missing.');
  }

  if (!pending.size) {
    console.log('No values to save.');
    return;
  }
  const saveDescription = r2Only ? 'Save the entered R2 values' : 'Save the entered values and safe defaults';
  const confirmation = await questionVisible(`${saveDescription} to .env${checksPassed ? '' : ' despite failed or skipped live checks'}? Type YES to confirm: `);
  if (confirmation.toUpperCase() !== 'YES') {
    console.log('Nothing was saved.');
    return;
  }

  let output = original;
  const toWrite = new Map();
  for (const [name, value] of pending) {
    if (SAFE_DEFAULTS.has(name) && existing.has(name)) continue;
    toWrite.set(name, value);
  }
  const replacements = new Map([...toWrite].filter(([name]) => existing.has(name)));
  output = output.split(/\r?\n/).map(line => {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    return match && replacements.has(match[1]) ? `${match[1]}=${replacements.get(match[1])}` : line;
  }).join('\n');
  const additions = new Map([...toWrite].filter(([name]) => !existing.has(name)));
  output = appendMissingLines(output, additions);
  fs.writeFileSync(envPath, output, { encoding: 'utf8', mode: 0o600 });
  console.log('.env updated. Existing unrelated lines were kept; values were not printed.');
}

module.exports = { parseEnv, validateAnswer, appendMissingLines, questionsForMode, SAFE_DEFAULTS, QUESTIONS };

if (require.main === module) {
  main().catch(error => {
    console.error(`Setup stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
