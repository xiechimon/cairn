import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';

// A tiny OpenAI-compatible proxy for Vertex's partner models. Every request
// fetches a fresh gcloud access token inside this process and puts it straight
// on the upstream Authorization header; the token is never printed, logged,
// written to disk or returned to a client. The calibration arm on the mini
// points its OpenAI-compatible provider here, so only the model API calls run
// on this Mac while the heavy checkout and test work stays on the mini.

const port = Number(process.env.EVAL_PROXY_PORT ?? 18081);
const host = process.env.EVAL_PROXY_HOST ?? '127.0.0.1';
const localKey = process.env.EVAL_PROXY_TOKEN ?? '';
if (localKey === '') throw new Error('EVAL_PROXY_TOKEN is required');
const project =
  process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
  execFileSync('gcloud', ['config', 'get-value', 'project'], { encoding: 'utf8' }).trim();
const upstream = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/endpoints/openapi`;

function accessToken() {
  return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
}

const server = createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (
    req.headers['x-eval-proxy-key'] !== localKey &&
    req.headers.authorization !== `Bearer ${localKey}`
  ) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"unauthorized"}');
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (parsed?.model !== undefined)
      console.log(
        `proxy ${req.method} ${req.url} model=${parsed.model} ua=${req.headers['user-agent']}`,
      );
  } catch {}
  const headers = {
    authorization: `Bearer ${accessToken()}`,
    'x-goog-user-project': project,
    'content-type': req.headers['content-type'] ?? 'application/json',
    accept: req.headers.accept ?? 'application/json',
  };
  try {
    const response = await fetch(`${upstream}${req.url?.replace(/^\/v1/, '') ?? ''}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
    });
    if (response.body === null) {
      res.end();
      return;
    }
    for await (const chunk of response.body) res.write(chunk);
    res.end();
  } catch (error) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'proxy failure' }));
  }
});

server.listen(port, host, () => {
  console.log(`vertex proxy listening on ${host}:${port} for project ${project}`);
});
