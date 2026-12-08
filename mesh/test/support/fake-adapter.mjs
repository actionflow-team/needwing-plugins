// A scripted host adapter: records every call, answers `wake` from a queue of outcomes.

export function fakeHost({ detect = { available: true, version: "1.0.0" }, outcomes = [], chooseError, replaceLegacySession } = {}) {
  const queue = [...outcomes];
  const host = {
    kind: "codex",
    calls: [],
    closed: 0,
    detect: async () => { host.calls.push({ call: "detect", at: Date.now() }); return typeof detect === "function" ? detect() : detect; },
    chooseThread: async (choice) => { host.calls.push({ call: "chooseThread", choice }); if (chooseError) throw chooseError; return { id: choice.existingId ?? "thr_new", title: choice.title ?? "Needwing" }; },
    wake: async (request) => {
      host.calls.push({ call: "wake", at: Date.now(), request: { ...request, signal: undefined }, hadSignal: request.signal instanceof AbortSignal, signal: request.signal });
      const next = queue.shift();
      return typeof next === "function" ? next(request) : next ?? { kind: "started" };
    },
    onQueuedDelivered: (listener) => { host.queuedListener = listener; },
    close: async () => { host.closed += 1; },
    ...(replaceLegacySession ? { replaceLegacySession: async (stored) => { host.calls.push({ call: "replaceLegacySession", stored }); return replaceLegacySession(stored); } } : {}),
  };
  return host;
}

export const wakes = (host) => host.calls.filter((entry) => entry.call === "wake");
