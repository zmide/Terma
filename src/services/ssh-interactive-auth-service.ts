import type {EventEmitter} from "node:events";

export interface SshAuthenticationChallenge {
  name: string;
  instructions: string;
  prompts: Array<{prompt: string; echo: boolean}>;
  peer?: {host: string; port: number; user: string; role: "jump" | "target"};
}
export type SshAuthenticationPrompt = (challenge: SshAuthenticationChallenge) => Promise<string[] | null>;
type InteractiveOptions = {authenticate?: SshAuthenticationPrompt; signal?: AbortSignal};
const label = (value: unknown, limit: number) => String(value || "")
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, limit);

export function authenticationError(code: string) {
  const error = new Error(code === "SSH_INTERACTIVE_AUTH_CANCELLED"
    ? "SSH authentication cancelled" : "SSH interactive authentication could not be completed");
  return Object.assign(error, {code});
}

// One owner per SSH connection: answers are never cached or persisted.
export function bindSshInteractiveAuthentication(client: EventEmitter, connection: {ssh_password?: unknown},
  options: InteractiveOptions, fail: (error: Error) => void) {
  let disposed = false, pending = false, rounds = 0, totalPrompts = 0;
  const listener = async (name: unknown, instructions: unknown, _language: unknown,
    prompts: Array<{prompt?: unknown; echo?: unknown}>, complete: (answers: string[]) => void) => {
    if (disposed) return;
    if (!Array.isArray(prompts) || prompts.length > 8 || pending || ++rounds > 8
      || (totalPrompts += prompts.length) > 32) {
      fail(authenticationError("SSH_INTERACTIVE_AUTH_INVALID_CHALLENGE")); return;
    }
    if (!prompts.length) { complete([]); return; }
    const challenge: SshAuthenticationChallenge = {
      name: label(name, 256), instructions: label(instructions, 2048),
      prompts: prompts.map(item => ({prompt: label(item?.prompt, 512), echo: item?.echo === true}))
    };
    pending = true;
    try {
      let answers: string[] | null;
      // Preserve password-only servers; never submit a saved password to OTP,
      // recovery-code, repeated-password or arbitrary informational prompts.
      const passwordOnly = rounds === 1 && challenge.prompts.length === 1
        && !challenge.prompts[0].echo
        && /^\s*(?:password|密码|口令)\s*[:：]?\s*$/i.test(challenge.prompts[0].prompt);
      if (passwordOnly && connection.ssh_password) answers = [String(connection.ssh_password)];
      else answers = options.authenticate ? await options.authenticate(challenge) : null;
      if (disposed || options.signal?.aborted) return;
      if (answers === null) { fail(authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED")); return; }
      if (!Array.isArray(answers) || answers.length !== prompts.length
        || answers.some(value => typeof value !== "string" || Buffer.byteLength(value) > 4096)) {
        fail(authenticationError("SSH_INTERACTIVE_AUTH_INVALID_REPLY")); return;
      }
      complete(answers);
    } catch (error) {
      const receivedCode = error && typeof error === "object" && "code" in error ? error.code : "";
      const code = receivedCode === "SSH_INTERACTIVE_AUTH_TIMEOUT"
        || receivedCode === "SSH_INTERACTIVE_AUTH_INVALID_REPLY"
        ? receivedCode : "SSH_INTERACTIVE_AUTH_CANCELLED";
      if (!disposed) fail(authenticationError(code));
    } finally { pending = false; }
  };
  client.on("keyboard-interactive", listener);
  return () => { disposed = true; client.removeListener("keyboard-interactive", listener); };
}
