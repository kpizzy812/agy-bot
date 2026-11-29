// Only the gateway knows the Telegram bot token. Workers make scoped requests over IPC.
let nextId = 0;
const pending = new Map();

export function gatewayCall(method, payload) {
  if (!process.send) throw new Error('Worker IPC is unavailable');
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Telegram gateway timed out'));
    }, 60000);
    pending.set(id, { resolve, reject, timer });
    process.send({ type: 'request', id, method, payload }, (err) => {
      if (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  });
}

export function handleGatewayResponse(message) {
  if (message?.type !== 'response') return false;
  const entry = pending.get(message.id);
  if (!entry) return true;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error));
  else entry.resolve(message.result);
  return true;
}
