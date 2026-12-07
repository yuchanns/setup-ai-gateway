import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { restoreCache, saveCache } from '@actions/cache';
import { compose, record } from './runtime.mjs';

async function fetchHF(url, label) {
  const token = process.env.HF_TOKEN?.trim();
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(url, { headers });
    if (response.ok) return response;
    if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
      await response.body?.cancel().catch(() => {});
      const retryAfter = Number(response.headers.get('retry-after'));
      const rateLimitMatch = response.headers.get('ratelimit')?.match(/(?:^|;)\s*t=(\d+)/i);
      const headerWait = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : (rateLimitMatch ? Number(rateLimitMatch[1]) : NaN);
      const fallback = Math.min(60, 5 * 2 ** (attempt - 1));
      const waitSeconds = Math.min(90, Math.max(5, Number.isFinite(headerWait) && headerWait > 0 ? headerWait : fallback));
      console.log(`${label}: HTTP ${response.status}, retrying in ${waitSeconds}s (attempt ${attempt}/${maxAttempts})`);
      await delay(waitSeconds * 1000);
      continue;
    }
    throw new Error(`${label}: HTTP ${response.status}`);
  }
}

async function verifyGGUF(filePath, expectedSize, expectedSha256) {
  if (!existsSync(filePath) || statSync(filePath).size !== expectedSize) {
    return false;
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex') === expectedSha256;
}

const here = dirname(fileURLToPath(import.meta.url));
const root = existsSync(join(here, 'compose.yml')) ? here : dirname(here);
const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'ai-gateway-'));
const state = {
  project: `ai-gateway-${randomBytes(6).toString('hex')}`,
  compose: join(root, 'compose.yml'),
  directory,
  key: randomBytes(32).toString('base64url'),
  environment: {
    GATEWAY_PORT: process.env.INPUT_PORT,
    THREADS: process.env.INPUT_THREADS,
    CONTEXT_SIZE: process.env['INPUT_CONTEXT-SIZE'],
  },
};
const statePath = join(directory, 'state.json');
writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
record(process.env.GITHUB_STATE, { gateway: statePath });
console.log(`::add-mask::${state.key}`);

try {
  const repository = process.env.INPUT_MODEL;
  const filename = process.env['INPUT_MODEL-FILE'];
  const response = await fetchHF(`https://huggingface.co/api/models/${repository}?blobs=true`, 'Model metadata');
  const model = await response.json();
  const file = model.siblings.find(file => file.rfilename === filename);
  if (!file?.lfs?.sha256) throw new Error(`GGUF file not found: ${filename}`);
  const modelDir = join(process.env.RUNNER_TOOL_CACHE || directory, 'setup-ai-gateway', 'models', file.lfs.sha256);
  mkdirSync(modelDir, { recursive: true });
  const path = join(modelDir, 'model.gguf');
  const cacheEnabled = (process.env.INPUT_CACHE ?? 'true').toLowerCase() !== 'false'
    && Boolean(process.env.ACTIONS_CACHE_URL || process.env.ACTIONS_RESULTS_URL);
  const cacheKey = `setup-ai-gateway-gguf-${file.lfs.sha256}`;
  let cacheHit = existsSync(path);
  if (!cacheHit && cacheEnabled) {
    try {
      const hit = await restoreCache([modelDir], cacheKey);
      if (hit) {
        console.log(`Restored model cache: ${hit}`);
        cacheHit = existsSync(path);
      }
    } catch (error) {
      console.warn(`Model cache restore skipped: ${error?.message || error}`);
    }
  }
  if (existsSync(path) && !await verifyGGUF(path, file.lfs.size, file.lfs.sha256)) {
    console.warn(`Removing corrupted cached model at ${path}`);
    rmSync(path, { force: true });
    cacheHit = false;
  }
  if (!existsSync(path)) {
    cacheHit = false;
    const url = `https://huggingface.co/${repository}/resolve/${model.sha}/${filename}`;
    const response = await fetchHF(url, 'Model download');
    if (!response.body) throw new Error('Model download: empty body');
    console.log(`Downloading ${repository}/${filename}`);
    const temporary = `${path}.${state.project}.download`;
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { mode: 0o600 }));
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    if (!await verifyGGUF(path, file.lfs.size, file.lfs.sha256)) {
      rmSync(path, { force: true });
      throw new Error('GGUF size or SHA256 differs from Hugging Face metadata');
    }
    if (cacheEnabled) {
      try {
        const cacheId = await saveCache([modelDir], cacheKey);
        console.log(`Saved model cache: ${cacheKey} (id ${cacheId})`);
      } catch (error) {
        console.warn(`Model cache save skipped: ${error?.message || error}`);
      }
    }
  }
  writeFileSync(join(directory, 'model.json'), JSON.stringify({
    repository, filename, revision: model.sha, sha256: file.lfs.sha256, size: file.lfs.size,
  }, null, 2));
  state.environment.MODEL_PATH = path;
  writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  console.log(`Verified ${repository}/${filename} at ${model.sha} (cache-hit: ${cacheHit})`);
  compose(state, ['up', '--detach', '--wait'], { stdio: 'inherit' });
  compose(state, ['exec', '-T', 'magpie', 'magpie', 'provider', 'add', 'local',
    'url=http://model:8080/v1', 'key=local-only', 'models=local-model']);
  compose(state, ['exec', '-T', 'magpie', 'magpie', 'gateway-key', 'add', 'CI', '--key', '-'], {
    input: `${state.key}\n`,
  });
  const origin = `http://127.0.0.1:${state.environment.GATEWAY_PORT}`;
  const name = 'local/local-model';
  record(process.env.GITHUB_ENV, {
    AI_GATEWAY_BASE_URL: origin, AI_API_KEY: state.key,
  });
  record(process.env.GITHUB_OUTPUT, {
    'base-url': origin,
    'api-key': state.key,
    model: name,
    'cache-hit': String(cacheHit),
  });
  console.log(`AI gateway ready: ${origin} (model ${name})`);
} catch (error) {
  console.error(`::error::${error.message.replaceAll(state.key, '[gateway key]')}`);
  process.exitCode = 1;
}
