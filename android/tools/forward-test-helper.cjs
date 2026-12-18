"use strict";
const assert = require("node:assert/strict"), net = require("node:net");
const {randomUUID} = require("node:crypto");
const {readAtLeast, requestBytes} = require("../../scripts/socks-test-helper");

async function connect(port) {
  const socket=net.connect(port,"127.0.0.1");
  socket.setTimeout(5000,()=>socket.destroy(new Error("Fixture connection timed out")));
  await new Promise((resolve,reject)=>{
    socket.once("connect",resolve);socket.once("error",reject);
  });
  return socket;
}

async function roundTrip(port, proxyTarget) {
  const socket=await connect(port);
  try {
    if(proxyTarget){
      const auth=readAtLeast(socket,2,"SOCKS authentication");socket.write(Buffer.from([5,1,0]));
      assert.deepEqual([...await auth].slice(0,2),[5,0]);
      const response=readAtLeast(socket,10,"SOCKS connect");
      socket.write(requestBytes(proxyTarget.type,proxyTarget.host,proxyTarget.port));
      assert.equal((await response)[1],0);
    }
    const payload=Buffer.from("ANDROID_FORWARD_"+randomUUID()+"_中文");
    const result=readAtLeast(socket,payload.length,"Forward echo");socket.write(payload);
    assert.deepEqual((await result).subarray(0,payload.length),payload);
  } finally {socket.destroy();}
}

async function unusedPort() {
  const server=net.createServer();
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));return port;
}
module.exports={connect,roundTrip,unusedPort};
