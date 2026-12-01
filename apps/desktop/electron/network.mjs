import { Readable } from 'node:stream';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { shouldBypassProxy, validateModelTarget } from '../../../packages/core/model-network.mjs';

export function configureSystemTrust() {
  const defaults = getCACertificates('default');
  const system = getCACertificates('system');
  // Retain bundled/extra roots and include the trust already configured in Windows.
  setDefaultCACertificates([...defaults, ...system]);
  return { system: system.length, total: getCACertificates('default').length };
}

async function resolveProxy(session, url, signal) {
  const resolving = session.resolveProxy(url);
  if (!signal) return resolving;
  let abort;
  try {
    return await Promise.race([resolving, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

function responseFrom(status, statusText, fields, body = null) {
  const headers = new Headers();
  for (const [name, field] of Object.entries(fields)) {
    for (const value of Array.isArray(field) ? field : [field]) {
      headers.append(name, /[^\u0000-\u00ff]/u.test(value) ? Buffer.from(value).toString('latin1') : value);
    }
  }
  return new Response(body, { status, statusText, headers });
}

export function createDesktopProviderFetch(session, request) {
  return async (value, { method = 'GET', headers, body, signal } = {}) => {
    const url = validateModelTarget(value);
    signal?.throwIfAborted();
    if (shouldBypassProxy(url)) return;
    const route = await resolveProxy(session, url.href, signal);
    signal?.throwIfAborted();
    if (route.trim() === 'DIRECT') return;

    return new Promise((resolve, reject) => {
      const requestHeaders = new Headers(headers);
      requestHeaders.delete('host');
      const outbound = request({ url: url.href, session, method, headers: Object.fromEntries(requestHeaders),
        redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store', bypassCustomProtocolHandlers: true });
      let incoming;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const fail = error => { cleanup(); reject(error); };
      const abort = () => {
        const reason = signal.reason;
        incoming?.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        outbound.abort();
        fail(reason);
      };
      outbound.on('error', fail);
      // Electron's fetch wrapper drops manual redirects. Capture the headers before Chromium cancels the redirect.
      outbound.once('redirect', (status, _method, _target, fields) => {
        cleanup();
        try { resolve(responseFrom(status, '', fields)); }
        catch (error) { reject(error); }
      });
      outbound.once('response', message => {
        incoming = message;
        incoming.on('error', fail);
        incoming.once('close', () => {
          cleanup();
          if (!incoming.readableEnded) outbound.abort();
        });
        incoming.once('end', cleanup);
        try {
          const { statusCode, statusMessage, headers } = incoming;
          const noBody = method.toUpperCase() === 'HEAD' || [204, 205, 304].includes(statusCode);
          const stream = noBody ? null : Readable.toWeb(incoming, { strategy: { highWaterMark: 1 } });
          if (noBody) incoming.resume();
          resolve(responseFrom(statusCode, statusMessage, headers, stream));
        } catch (error) { outbound.abort(); fail(error); }
      });
      signal?.addEventListener('abort', abort, { once: true });
      try { outbound.end(body ?? undefined); }
      catch (error) { outbound.abort(); fail(error); }
    });
  };
}
