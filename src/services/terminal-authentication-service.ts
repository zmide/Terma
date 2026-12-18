import {randomUUID} from "node:crypto";
import {authenticationError, type SshAuthenticationChallenge} from "./ssh-interactive-auth-service";

const timeoutMs = 120_000;
type Reply = string[] | "once" | "persist" | null;
interface Pending {
  id: string;
  kind: "authentication" | "host-trust";
  count: number;
  timer: ReturnType<typeof setTimeout>;
  resolve(answers: Reply): void;
  reject(error: Error): void;
}

export function createTerminalAuthentication(send: (value: unknown) => void) {
  const controller = new AbortController();
  let pending: Pending | null = null, disposed = false, hostChallenges = 0;
  function finish(answers: Reply, error?: Error) {
    const current = pending;
    pending = null;
    if (!current) return;
    clearTimeout(current.timer);
    if (error) current.reject(error); else current.resolve(answers);
  }
  function request(kind: Pending["kind"], challenge: unknown, count = 0): Promise<Reply> {
    if (disposed || pending) return Promise.reject(authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED"));
    return new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => finish(null, authenticationError("SSH_INTERACTIVE_AUTH_TIMEOUT")), timeoutMs);
        timer.unref?.();
        pending = {id, kind, count, timer, resolve, reject};
        try {
          send(kind === "authentication"
            ? {type:"terminal-auth", state:"challenge", id, ...(challenge as SshAuthenticationChallenge)}
            : {type:"terminal-host-trust", state:"challenge", id, challenge});
        }
        catch { finish(null, authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED")); }
      });
  }
  return {
    signal: controller.signal,
    get waiting() { return pending !== null; },
    async authenticate(challenge: SshAuthenticationChallenge): Promise<string[] | null> {
      const reply = await request("authentication", challenge, challenge.prompts.length);
      return Array.isArray(reply) ? reply : null;
    },
    async confirmHost(challenge: unknown): Promise<"once" | "persist" | null> {
      if (++hostChallenges > 4) throw authenticationError("SSH_INTERACTIVE_AUTH_INVALID_CHALLENGE");
      const reply = await request("host-trust", challenge);
      return reply === "once" || reply === "persist" ? reply : null;
    },
    reply(message: Record<string, unknown>) {
      // The receiver is the authenticated terminal socket itself. An id from a
      // different terminal or an earlier round cannot consume this challenge.
      if (!pending || typeof message.id !== "string" || message.id !== pending.id) return;
      if (pending.kind === "host-trust" ? message.type !== "terminal-host-trust-reply"
        : message.type === "terminal-host-trust-reply") return;
      if (message.cancel === true) {
        finish(null);
        send({type: "terminal-auth", state: "cancelled"});
        return;
      }
      if (pending.kind === "host-trust") {
        if (message.mode !== "once" && message.mode !== "persist") {
          finish(null, authenticationError("SSH_INTERACTIVE_AUTH_INVALID_REPLY")); return;
        }
        finish(message.mode);
        return;
      }
      const answers = message.answers;
      if (!Array.isArray(answers) || answers.length !== pending.count
        || answers.some(value => typeof value !== "string" || Buffer.byteLength(value) > 4096)) {
        finish(null, authenticationError("SSH_INTERACTIVE_AUTH_INVALID_REPLY")); return;
      }
      finish(answers);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      finish(null);
      controller.abort();
    }
  };
}
