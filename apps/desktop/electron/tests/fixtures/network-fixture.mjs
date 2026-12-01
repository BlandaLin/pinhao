import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as requestHttp } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const fixtureHost = 'pinhao-network.test';
export const fixtureUsage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 };
export const fixtureSse = 'data: {"ok":true}\n\ndata: [DONE]\n\n';

async function findOpenSSL() {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    const programs = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:/Program Files';
    candidates.push(path.join(programs, 'Git/mingw64/bin/openssl.exe'));
    candidates.push(path.join(programs, 'Git/usr/bin/openssl.exe'));
  }
  for (const candidate of candidates) {
    try {
      await execute(candidate, ['version'], { timeout: 5_000, windowsHide: true });
      return candidate;
    } catch {
      // Try the next installed certificate generator.
    }
  }
  throw new Error('The local HTTPS fixture requires OpenSSL.');
}

async function createCertificates(directory) {
  const openssl = await findOpenSSL();
  const command = (...args) => execute(openssl, args, { cwd: directory, timeout: 15_000, windowsHide: true });
  const identities = { trusted: 'root', unknown: 'untrusted-root', wrong: 'root' };
  const roots = [...new Set(Object.values(identities))];
  await Promise.all(roots.map(name => command('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-keyout', `${name}.key`, '-out', `${name}.crt`, '-subj', `/CN=Fixture ${name}`,
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign')));
  await Promise.all(Object.entries(identities).map(async ([name, root]) => {
    const hostname = name === 'wrong' ? 'different-name.test' : fixtureHost;
    const alternatives = name === 'wrong' ? `DNS:${hostname}` : `DNS:${hostname},DNS:localhost,IP:127.0.0.1`;
    await Promise.all([
      writeFile(path.join(directory, `${name}.ext`), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${alternatives}\n`),
      command('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${hostname}`),
    ]);
    await command('x509', '-req', '-in', `${name}.csr`, '-CA', `${root}.crt`, '-CAkey', `${root}.key`,
      '-set_serial', name === 'wrong' ? '2' : '1', '-sha256', '-days', '1', '-extfile', `${name}.ext`, '-out', `${name}.crt`);
  }));
  return Object.keys(identities);
}

async function reply(request, response, requests, closed, name) {
  const url = new URL(request.url, 'https://fixture.invalid');
  requests.push({ name, url: request.url, method: request.method, authorization: request.headers.authorization });
  if (url.pathname === '/redirect') {
    response.writeHead(307, { location: url.searchParams.get('to') });
    response.end();
    return;
  }
  const stream = url.pathname.startsWith('/sse') || url.pathname === '/hold';
  response.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
  response.setHeader('x-request-id', stream ? 'fixture-sse' : 'fixture-json');
  if (url.pathname === '/hold') {
    response.once('close', () => closed.push(request.url));
    response.write('data: {"ok":true}\n\n');
    return;
  }
  if (request.method !== 'POST') {
    response.end(stream ? fixtureSse : JSON.stringify({ ok: true }));
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const input = JSON.parse(body);
  const technicalProbe = input.messages.some(message => String(message.content).includes('{"records":[]}'));
  const content = technicalProbe ? '{"records":[]}' : '[u1]\n连接正常\n[完成]';
  const identity = { id: 'fixture-completion', created: 1, model: input.model };
  if (!stream) {
    response.end(JSON.stringify({ ...identity, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: fixtureUsage }));
    return;
  }
  const event = (delta, finishReason, usage) => `data: ${JSON.stringify({ ...identity, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}) })}\n\n`;
  response.write(event({ role: 'assistant', content }, null));
  await delay(20);
  response.end(event({}, 'stop', fixtureUsage) + 'data: [DONE]\n\n');
}

export async function createNetworkFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-tls-test-'));
  const servers = [], sockets = new Set(), requests = [], tunnels = [], closed = [], proxyRequests = [];
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const listen = async server => {
    servers.push(server);
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };

  const names = await createCertificates(directory);
  const ports = Object.fromEntries(await Promise.all(names.map(async name => {
    const [key, cert] = await Promise.all(['key', 'crt'].map(extension => readFile(path.join(directory, `${name}.${extension}`))));
    const server = createHttpsServer({ key, cert }, (request, response) => {
      reply(request, response, requests, closed, name).catch(error => response.destroy(error));
    });
    return [name, await listen(server)];
  })));
  let pac;
  const plainPort = await listen(createHttpServer((request, response) => {
    if (request.url === '/proxy.pac') {
      response.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig' });
      response.end(pac);
      return;
    }
    reply(request, response, requests, closed, 'plain').catch(error => response.destroy(error));
  }));
  const plainTarget = `http://${fixtureHost}:${plainPort}`;
  const proxy = createHttpServer((request, response) => {
    const target = URL.parse(request.url);
    if (target?.origin !== plainTarget) return response.writeHead(403).end();
    proxyRequests.push(target.href);
    const upstream = requestHttp(`http://127.0.0.1:${plainPort}${target.pathname}${target.search}`,
      { method: request.method, headers: request.headers }, incoming => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      });
    response.once('close', () => upstream.destroy());
    upstream.on('error', () => response.destroy());
    request.pipe(upstream);
  });
  const allowedTargets = new Map(Object.values(ports).map(port => [`${fixtureHost}:${port}`, port]));
  proxy.on('connect', (request, socket, head) => {
    tunnels.push(request.url);
    const port = allowedTargets.get(request.url);
    if (!port) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const upstream = connect(port, '127.0.0.1');
    sockets.add(upstream);
    upstream.once('close', () => { sockets.delete(upstream); socket.destroy(); });
    socket.once('close', () => upstream.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  const proxyPort = await listen(proxy);
  const pacUrl = `http://127.0.0.1:${plainPort}/proxy.pac`;
  pac = `function FindProxyForURL(url, host) { if (shExpMatch(url, "*/direct")) return "DIRECT"; return "PROXY 127.0.0.1:${proxyPort}"; }`;
  const urls = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, `https://127.0.0.1:${port}`]));
  const proxyTargets = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, `https://${fixtureHost}:${port}`]));
  return { directory, root: path.join(directory, 'root.crt'), urls, proxyTargets,
    proxyUrl: `http://127.0.0.1:${proxyPort}`, pacUrl, plainTarget, requests, tunnels, closed, proxyRequests };
}
