import { BlockList, isIP } from 'node:net';
import { Agent, buildConnector, Client, fetch as controlledFetch, ProxyAgent } from 'undici';

const tls = { rejectUnauthorized: true };
const direct = new Agent({ connect: tls });
const connectDirect = buildConnector({ ...tls, maxCachedSessions: 0 });
const proxies = new Map();
const defaultFetch = globalThis.fetch;
const observedPreWriteFailures = new WeakSet();
let systemFetch;

const certificateFailures = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REJECTED', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'INVALID_CA', 'INVALID_PURPOSE',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export function modelPreWriteFailureStage(code) {
  if (code === 'ENOTFOUND') return 'dns';
  if (code === 'ECONNREFUSED') return 'tcp';
  if (certificateFailures.has(code)) return 'tls';
}

export function isObservedModelPreWriteFailure(proof) {
  return observedPreWriteFailures.has(proof);
}

export function setModelSystemFetch(fetchImpl) {
  systemFetch = fetchImpl;
}

export function validateModelTarget(value, baseUrl = value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== new URL(baseUrl).origin) {
    throw new Error('模型 API 地址无效或超出了已配置的来源');
  }
  return url;
}

export function shouldBypassProxy(url, env = process.env) {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const localV4 = isIP(hostname) === 4 && (hostname.startsWith('127.') || hostname === '0.0.0.0');
  const localV6 = /^\[(?:::|::1|::ffff:7f[\da-f]{2}:[\da-f]+)\]$/.test(hostname);
  if (localV4 || localV6 || hostname === 'localhost' || hostname.endsWith('.localhost')) return true;

  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const rules = (env.no_proxy ?? env.NO_PROXY ?? '').toLowerCase().split(/[\s,]+/);
  return rules.some(rule => {
    if (rule === '*') return true;
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(rule);
    if (!match || (match[2] && match[2] !== port)) return false;
    const domain = match[1].replace(/\.$/, '');
    if (domain.startsWith('.') || domain.startsWith('*.')) return hostname.endsWith(domain.replace(/^\*/, ''));
    if (hostname === domain) return true;
    const [first, last, ...extra] = domain.split('-');
    if (extra.length || !last || isIP(hostname) !== 4 || isIP(first) !== 4 || isIP(last) !== 4) return false;
    const range = new BlockList();
    try { range.addRange(first, last); } catch { return false; }
    return range.check(hostname);
  });
}

function explicitProxy(url, env) {
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY;
  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY;
  const value = (url.protocol === 'https:' && httpsProxy) || httpProxy || (env.all_proxy ?? env.ALL_PROXY);
  if (!value?.trim()) return undefined;
  let proxy;
  try { proxy = new URL(value); } catch { /* Report configuration errors without including credentials. */ }
  if (!proxy || !['http:', 'https:'].includes(proxy.protocol) || proxy.pathname !== '/' || proxy.search || proxy.hash) {
    throw new Error('模型代理地址必须是 HTTP 或 HTTPS 代理的来源地址');
  }
  return proxy;
}

function createProxy(proxy, observeConnector) {
  const credentials = proxy.username || proxy.password
    ? `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}` : undefined;
  const token = credentials === undefined ? undefined : `Basic ${Buffer.from(credentials).toString('base64')}`;
  return new ProxyAgent({ uri: proxy.origin, token, requestTls: tls, proxyTls: tls, proxyTunnel: false,
    ...(observeConnector && {
      factory: (origin, options) => new Client(origin, { ...options, connect: observeConnector(options.connect) }),
    }),
  });
}

function pooledDispatcher(proxy) {
  if (!proxy) return direct;
  if (!proxies.has(proxy.href)) proxies.set(proxy.href, createProxy(proxy));
  return proxies.get(proxy.href);
}

function connectorFailureCode(error) {
  if (error instanceof AggregateError) {
    // Node may copy the first nested code onto a multi-address failure.
    if (error.errors.length && error.errors.every(cause => cause?.code === 'ECONNREFUSED')) return 'ECONNREFUSED';
    return;
  }
  return error.code === 'UND_ERR_PRX_TLS' ? error.cause?.code : error.code;
}

async function fetchObserved(url, options, proxy, { requestId, sendIndex, onPreWriteFailure }) {
  let socketHandedOff = false, connectFailure;
  const observeConnector = connect => (params, callback) => connect(params, (error, socket) => {
    // This boundary precedes HTTP framing, including the POST inside a proxy tunnel.
    if (!error || socket) socketHandedOff = true;
    connectFailure = error;
    callback(error, socket);
  });
  // The dispatcher belongs to this send alone. Pool events cannot prove which request held a socket.
  const dispatcher = proxy ? createProxy(proxy, observeConnector)
    : new Client(url.origin, { connect: observeConnector(connectDirect) });
  try {
    const response = await controlledFetch(url.href, { ...options, dispatcher });
    // Graceful close lets the provider consume the full streaming response.
    void dispatcher.close().catch(() => {});
    return response;
  } catch (error) {
    void dispatcher.destroy().catch(() => {});
    if (!socketHandedOff && connectFailure && !options.signal?.aborted &&
        (error === connectFailure || error.cause === connectFailure)) {
      const code = connectorFailureCode(connectFailure);
      const stage = modelPreWriteFailureStage(code);
      if (stage) {
        const proof = Object.freeze({ requestId, sendIndex, stage, code });
        observedPreWriteFailures.add(proof);
        onPreWriteFailure(proof);
      }
    }
    throw error;
  }
}

export async function fetchModel(value, init = {}, send) {
  const url = validateModelTarget(value);
  const headers = new Headers(init.headers);
  headers.delete('host');
  headers.delete('proxy-authorization');
  const options = { ...init, headers, redirect: 'manual', credentials: 'omit' };
  options.signal?.throwIfAborted();
  let proxy;
  if (!shouldBypassProxy(url)) {
    proxy = explicitProxy(url, process.env);
    if (!proxy && systemFetch) {
      const response = await systemFetch(url, options);
      if (response) return response;
      options.signal?.throwIfAborted();
      // The adapter exposes no write boundary, including when it declines the request.
      return fetch(url.href, { ...options, dispatcher: direct });
    }
  }
  if (globalThis.fetch === defaultFetch && typeof send?.requestId === 'string' && send.requestId &&
      Number.isSafeInteger(send.sendIndex) && send.sendIndex > 0 && typeof send.onPreWriteFailure === 'function') {
    return fetchObserved(url, options, proxy, send);
  }
  return fetch(url.href, { ...options, dispatcher: pooledDispatcher(proxy) });
}
