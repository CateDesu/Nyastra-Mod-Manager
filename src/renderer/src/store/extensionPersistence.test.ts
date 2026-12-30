import { afterEach, expect, it, vi } from "vitest";

import { drainExtensionPersistors, ExtensionPersistence } from "./extensionPersistence";

afterEach(() => vi.useRealTimers());

it("drains debounced changes through the backend, including a concurrent edit", async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<void>();
  const backend = {
    setItem: vi.fn(),
    removeItem: vi.fn(),
    flush: vi.fn().mockReturnValueOnce(gate.promise),
  };
  const queue = new ExtensionPersistence("loadOrder", backend as never, { old: 1 }, 200);
  queue.update({ next: 1 });
  const done = queue.flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(backend.removeItem).toHaveBeenCalledWith(["old"]);
  expect(backend.setItem).toHaveBeenCalledWith(["next"], "1");
  expect(backend.flush).toHaveBeenCalledOnce();
  expect(queue.dirty).toBe(true);
  queue.update({ next: 2 });
  gate.resolve();
  await done;
  expect(backend.setItem).toHaveBeenLastCalledWith(["next"], "2");
  expect(backend.flush).toHaveBeenCalledTimes(2);
  expect(queue.dirty).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["setItem", "flush"] as const)(
  "retains the failed target after %s rejects",
  async (method) => {
    const backend = { setItem: vi.fn(), flush: vi.fn() };
    backend[method].mockRejectedValueOnce(new Error("read only"));
    const original = { enabled: false };
    const queue = new ExtensionPersistence("loadOrder", backend as never, original, 200);
    queue.update({ enabled: true });
    await expect(queue.flush()).rejects.toThrow("read only");
    expect(queue.dirty).toBe(true);
    queue.update(original);
    await queue.flush();
    expect(backend.setItem.mock.calls.map(([, value]) => value)).toEqual(["true", "true", "false"]);
    expect(queue.dirty).toBe(false);
  },
);

it("persists a plugin toggle while the main write is finishing", async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const backend = { setItem: vi.fn(), flush: vi.fn() };
  const queue = new ExtensionPersistence("loadOrder", backend as never, { enabled: false }, 200);
  const finalizeWrite = vi.fn(async () => {
    started.resolve();
    await gate.promise;
  });
  const closing = drainExtensionPersistors([queue], finalizeWrite);
  await started.promise;
  queue.update({ enabled: true });
  gate.resolve();
  await closing;
  expect(backend.setItem).toHaveBeenCalledWith(["enabled"], "true");
  expect(backend.flush).toHaveBeenCalledTimes(2);
  expect(finalizeWrite).toHaveBeenCalledTimes(2);
  expect(queue.dirty).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
