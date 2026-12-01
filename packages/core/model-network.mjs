import { BlockList, isIP } from 'node:net';
import { Agent, ProxyAgent } from 'undici';

const tls = { rejectUnauthorized: true };
const direct = new Agent({ connect: tls });
const proxies = new Map();
let systemFetch;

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
  if (!proxies.has(proxy.href)) {
    const credentials = proxy.username || proxy.password
      ? `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}` : undefined;
    const token = credentials === undefined ? undefined : `Basic ${Buffer.from(credentials).toString('base64')}`;
    proxies.set(proxy.href, new ProxyAgent({ uri: proxy.origin, token, requestTls: tls, proxyTls: tls, proxyTunnel: false }));
  }
  return proxies.get(proxy.href);
}

export async function fetchModel(value, init = {}) {
  const url = validateModelTarget(value);
  const headers = new Headers(init.headers);
  headers.delete('host');
  headers.delete('proxy-authorization');
  const options = { ...init, headers, redirect: 'manual', credentials: 'omit' };
  options.signal?.throwIfAborted();
  if (!shouldBypassProxy(url)) {
    const proxy = explicitProxy(url, process.env);
    if (proxy) return fetch(url.href, { ...options, dispatcher: proxy });
    const response = await systemFetch?.(url, options);
    if (response) return response;
    options.signal?.throwIfAborted();
  }
  return fetch(url.href, { ...options, dispatcher: direct });
}
