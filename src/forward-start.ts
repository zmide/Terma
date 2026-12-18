import type {IncomingMessage} from "node:http";
import type {Socket} from "node:net";
import {handleSshOperationUpgrade} from "./services/ssh-operation-service";
import {publicErrorDetails} from "./public-error";
const {getForward} = require("./db");
const {startForward, startConnectionForwards} = require("./ssh");

interface ForwardStartPort {
  authorize(value: unknown): {id: number; name: string};
  completed(connection: {id: number; name: string}, forwardId?: number): void;
  failed(connection: {id: number; name: string}, code: string, forwardId?: number): void;
}

export function handleForwardStartUpgrade(req: IncomingMessage, socket: Socket, port: ForwardStartPort) {
  return handleSshOperationUpgrade(req, socket, {
    requestType:"forward-start", resultType:"forward-started",
    errorType:"forward-error", errorMessage:"Forward start failed",
    validate:message => {
      const key = message.forwardId !== undefined ? "forwardId" : "connectionId";
      return Object.keys(message).every(name => name === "type" || name === key)
        && Number.isSafeInteger(message[key]) && Number(message[key]) > 0;
    },
    async perform(message, authentication) {
      const forwardId = message.forwardId === undefined ? undefined : Number(message.forwardId);
      const connection = port.authorize(forwardId === undefined ? message.connectionId : getForward(forwardId).connection_id);
      const options = {authenticate:authentication.authenticate, confirmHost:authentication.confirmHost, signal:authentication.signal};
      try {
        if (forwardId === undefined) await startConnectionForwards(connection.id, options);
        else await startForward(forwardId, options);
        port.completed(connection, forwardId);
        return {ok:true};
      } catch (error) {
        port.failed(connection, publicErrorDetails(error).code, forwardId);
        throw error;
      }
    }
  });
}
