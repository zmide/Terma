"use strict";

const assert = require("node:assert/strict");
const net = require("node:net");
const {openDevTools, device} = require("./check-runtime.cjs");

// Minimal RFB server for the real bundled noVNC renderer. No host desktop or
// external server is modified. A blue framebuffer and key events cross the proxy.
function framebufferServer() {
  const sockets = new Set();
  const keys = [];
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let pending = Buffer.alloc(0);
    let stage = "version";
    socket.write("RFB 003.008\n");
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        let length;
        if (stage === "version") {
          length = 12;
          if (pending.length < length) return;
          socket.write(Buffer.from([1, 1]));
          stage = "security";
        } else if (stage === "security") {
          length = 1;
          socket.write(Buffer.alloc(4));
          stage = "init";
        } else if (stage === "init") {
          length = 1;
          const name = Buffer.from("Terma Android VNC");
          const init = Buffer.alloc(24);
          init.writeUInt16BE(64, 0); init.writeUInt16BE(48, 2);
          init[4] = 32; init[5] = 24; init[7] = 1;
          init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
          init[14] = 16; init[15] = 8;
          init.writeUInt32BE(name.length, 20);
          socket.write(Buffer.concat([init, name]));
          stage = "messages";
        } else {
          const type = pending[0];
          if (type === 0) length = 20;
          else if (type === 2) {
            if (pending.length < 4) return;
            length = 4 + pending.readUInt16BE(2) * 4;
          } else if (type === 3) length = 10;
          else if (type === 4) length = 8;
          else if (type === 5) length = 6;
          else if (type === 6) {
            if (pending.length < 8) return;
            length = 8 + pending.readUInt32BE(4);
          } else return socket.destroy();
          if (pending.length < length) return;
          if (type === 3 && pending[1] === 0) {
            const header = Buffer.alloc(16);
            header.writeUInt16BE(1, 2);
            header.writeUInt16BE(64, 8); header.writeUInt16BE(48, 10);
            const pixels = Buffer.alloc(64 * 48 * 4);
            for (let offset = 0; offset < pixels.length; offset += 4) pixels[offset + 2] = 255;
            socket.write(Buffer.concat([header, pixels]));
          }
          if (type === 4) keys.push({down:pending[1], key:pending.readUInt32BE(4)});
        }
        pending = pending.subarray(length);
      }
    });
  });
  return {server, sockets, keys};
}

async function main() {
  const fixture = framebufferServer();
  let cdp;
  let profileId;
  try {
    await new Promise(resolve => fixture.server.listen(0, "127.0.0.1", resolve));
    cdp = await openDevTools();
    profileId = await cdp.evaluate(`fetch('/api/remote-profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      name:'Android VNC check',protocol:'vnc',host:'10.0.2.2',port:${fixture.server.address().port},options:{client_mode:'embedded'}
    })}).then(r=>r.json()).then(p=>p.id)`);
    assert.ok(profileId);
    await cdp.evaluate(`(async () => {
      const {default:RFB}=await import('/vendor/novnc/core/rfb.js');
      const host=document.createElement('div');host.id='android-vnc-check';
      host.style.cssText='position:fixed;inset:0;background:#000;z-index:2147483647';document.body.append(host);
      const rfb=new RFB(host,location.origin.replace('http:','ws:')+'/ws/vnc?id=${profileId}');
      window.__androidVncCheck=rfb;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('RFB connection timed out')),10000);
        rfb.addEventListener('connect',()=>{clearTimeout(timer);resolve(true)},{once:true});
        rfb.addEventListener('securityfailure',()=>{clearTimeout(timer);reject(Error('RFB security failure'))},{once:true});
      });
    })()`);
    const pixel = await cdp.evaluate(`new Promise((resolve,reject)=>{
      let attempts=0;
      const timer=setInterval(()=>{
        const canvas=document.querySelector('#android-vnc-check canvas');
        if(canvas?.width===64&&canvas.height===48){
          const pixel=[...canvas.getContext('2d').getImageData(10,10,1,1).data];
          if(pixel[2]===255){clearInterval(timer);resolve(pixel);}
        }
        if(++attempts>60){clearInterval(timer);reject(Error('VNC framebuffer missing'));}
      },100);
    })`);
    assert.deepEqual(pixel, [0, 0, 255, 255]);
    await cdp.evaluate("window.__androidVncCheck.sendKey(0x61,'KeyA',true);window.__androidVncCheck.sendKey(0x61,'KeyA',false)");
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(fixture.keys.some(event => event.key === 0x61 && event.down === 1));
    assert.ok(fixture.keys.some(event => event.key === 0x61 && event.down === 0));
    console.log("PASS Android noVNC: real RFB handshake, rendered pixels and keyboard through the shared proxy");
  } finally {
    if (cdp) {
      await cdp.evaluate(`window.__androidVncCheck?.disconnect();delete window.__androidVncCheck;
        document.querySelector('#android-vnc-check')?.remove();
        ${profileId ? `fetch('/api/remote-profiles/${profileId}',{method:'DELETE'})` : ""}`)
        .catch(error => console.error("VNC cleanup:", error.message));
      cdp.close();
    }
    if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    for (const socket of fixture.sockets) socket.destroy();
    await new Promise(resolve => fixture.server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
