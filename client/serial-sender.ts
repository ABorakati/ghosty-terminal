/**
 * Sends values one request at a time, in order. Values that arrive while a request is in flight
 * are merged and sent together, so a burst of keystrokes costs a few requests, not one each.
 */
export function createSerialSender<Value>(
  send: (value: Value) => Promise<unknown>,
  merge: (pending: Value, next: Value) => Value,
  onError: (error: unknown) => void,
): (value: Value) => void {
  let pending: { value: Value } | null = null;
  let busy = false;

  const flush = () => {
    if (busy || !pending) return;
    const { value } = pending;
    pending = null;
    busy = true;
    send(value)
      .catch(onError)
      .finally(() => {
        busy = false;
        flush();
      });
  };

  return (value) => {
    pending = pending ? { value: merge(pending.value, value) } : { value };
    flush();
  };
}
