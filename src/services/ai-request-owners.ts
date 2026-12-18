import {publicError} from "../public-error";

const CAPACITY = 128;
const CANCEL_TTL = 15_000;
type Entry = {controller: AbortController | null; expires: number};

/** WebView disconnects are best effort. Cancellation belongs to the caller's
 * authenticated session, never to a caller-supplied process ID. */
export function createAiRequestOwners(kind: "AI" | "MCP", now: () => number = Date.now) {
  const entries = new Map<string, Entry>();
  const errors = kind === "MCP" ? {
    invalid: ["MCP_REQUEST_INVALID", "MCP 请求标识无效"],
    limit: ["MCP_REQUEST_LIMIT", "MCP 请求过多，请稍后重试"],
    conflict: ["MCP_REQUEST_CONFLICT", "MCP 请求已存在"]
  } : {
    invalid: ["AI_REQUEST_INVALID", "AI 请求标识无效"],
    limit: ["AI_REQUEST_LIMIT", "AI 请求过多，请稍后重试"],
    conflict: ["AI_REQUEST_CONFLICT", "AI 请求已存在"]
  };
  function key(binding: string, id: unknown) {
    if (!binding || typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw publicError(errors.invalid[0], errors.invalid[1], {}, 400);
    }
    return binding + "\0" + id.toLowerCase();
  }
  function reserve() {
    for (const [id, entry] of entries) {
      if (!entry.controller && entry.expires <= now()) entries.delete(id);
    }
    if (entries.size >= CAPACITY) throw publicError(errors.limit[0], errors.limit[1], {}, 429);
  }
  return {
    own(binding: string, id: unknown, controller: AbortController) {
      if (id === undefined) return () => {};
      const ownedKey = key(binding, id);
      const previous = entries.get(ownedKey);
      if (previous?.controller) throw publicError(errors.conflict[0], errors.conflict[1], {}, 409);
      if (previous && previous.expires > now()) {
        controller.abort();
        return () => {};
      }
      entries.delete(ownedKey);
      reserve();
      const entry = {controller, expires:0};
      entries.set(ownedKey, entry);
      return () => {if (entries.get(ownedKey) === entry) entries.delete(ownedKey);};
    },
    cancel(binding: string, id: unknown) {
      const ownedKey = key(binding, id), entry = entries.get(ownedKey);
      if (entry?.controller) entry.controller.abort();
      else if (!entry || entry.expires <= now()) {
        entries.delete(ownedKey);
        reserve();
        entries.set(ownedKey, {controller:null, expires:now() + CANCEL_TTL});
      }
    }
  };
}
