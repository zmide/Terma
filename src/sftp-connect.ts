import type {IncomingMessage} from "node:http";
import type {Socket} from "node:net";
import {handleSshOperationUpgrade} from "./services/ssh-operation-service";
const {connectSftpSession} = require("./sftp-session");

export function handleSftpConnectUpgrade(req: IncomingMessage, socket: Socket,
  authorize: (value: unknown, quickToken: string) => {id: number}) {
  return handleSshOperationUpgrade(req, socket, {
    requestType:"sftp-connect", resultType:"sftp-connected",
    errorType:"sftp-error", errorMessage:"SFTP connection failed",
    validate:message => Number.isSafeInteger(message.connectionId) && Boolean(message.connectionId)
      && (message.quickToken === undefined || typeof message.quickToken === "string" && message.quickToken.length <= 512),
    async perform(message, authentication) {
      const connection = authorize(message.connectionId, typeof message.quickToken === "string" ? message.quickToken : "");
      return connectSftpSession(connection.id, {
        explicit:true, authenticate:authentication.authenticate,
        confirmHost:authentication.confirmHost, signal:authentication.signal
      });
    }
  });
}
