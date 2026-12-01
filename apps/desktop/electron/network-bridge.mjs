import { MessageChannel } from 'node:worker_threads';

const errorRecord = error => ({ name: error?.name ?? 'Error', message: error?.message ?? String(error), code: error?.code });
const remoteError = record => Object.assign(new Error(record.message), record);

export function createWorkerProviderFetch(parent) {
  return (url, { method, headers, body, signal } = {}) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const { port1, port2 } = new MessageChannel();
    const abort = () => {
      reject(signal.reason);
      port1.postMessage(errorRecord(signal.reason));
    };
    port1.once('message', ({ response, body, error }) => {
      try {
        signal?.throwIfAborted();
        if (error) reject(remoteError(error));
        else resolve(response ? new Response(body, response) : undefined);
      } catch (error) { reject(error); }
    });
    port1.once('close', () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('后台网络传输已关闭。'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      parent.postMessage({ type: 'provider-fetch', port: port2, url: String(url), method,
        headers: [...new Headers(headers)], body }, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      reject(error);
    }
  });
}

export function attachProviderFetch(worker, fetch) {
  worker.on('message', async ({ type, port, url, method, headers, body }) => {
    if (type !== 'provider-fetch') return;
    const controller = new AbortController();
    const close = () => port.close();
    port.once('message', error => controller.abort(remoteError(error)));
    port.once('close', () => controller.abort());
    try {
      const result = await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      controller.signal.throwIfAborted();
      const response = result && { status: result.status, statusText: result.statusText, headers: [...result.headers] };
      if (result?.body) {
        // Transfer a backpressured stream and keep the cancellation channel until its body settles.
        const stream = new TransformStream();
        void result.body.pipeTo(stream.writable, { signal: controller.signal }).then(close, close);
        port.postMessage({ response, body: stream.readable }, [stream.readable]);
        return;
      }
      port.postMessage({ response, body: null });
    } catch (error) { port.postMessage({ error: errorRecord(error) }); }
    close();
  });
}
