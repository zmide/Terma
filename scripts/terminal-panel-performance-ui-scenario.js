"use strict";

async function runPanelPerformanceMatrix(driver) {
  const {execute, wait, check, click, shot, prefix, delay, browser} = driver;
  await execute(`const f=window.__panelFixture;
    f.performanceApi=api;f.performanceRequests=[];f.performanceMode='normal';f.performanceVary=false;
    for(const s of window.termaTerminalState.terminalSessions.values())if(s.key.startsWith('terminal-panel-review-'))s.connected=true;
    activeTabKey='terminal-panel-review-0';window.dispatchEvent(new CustomEvent('terma:workspace-target-changed'));
    api=async(url,options={})=>{
      if(/\\/host-performance$/.test(url)){
        f.performanceRequests.push({url,signal:options.signal});
        if(f.performanceMode==='slow')await new Promise((resolve,reject)=>{
          const timer=setTimeout(resolve,500);
          options.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new DOMException('Aborted','AbortError'));},{once:true});
        });
        if(f.performanceMode==='error')throw Error('Private diagnostic must not appear');
        const wave=f.performanceVary?f.performanceRequests.length%4:0;
        const rates=(values)=>values[wave];
        return {supported:f.performanceMode!=='unsupported',sampledAt:Date.now(),cpuPercent:rates([25.5,72.5,31.25,57.5]),
          memory:{totalBytes:4294967296,usedBytes:rates([1073741824,3221225472,1610612736,2684354560])},load:rates([[0.1,0.2,0.3],[1.2,0.7,0.3],[0.5,0.25,0.2],[0.8,0.4,0.2]]),
          uptimeSeconds:93784,
          network:{rxBytesPerSec:rates([1234567,5242880,2097152,8388608]),txBytesPerSec:rates([524288,1048576,786432,2097152]),rxBytes:987654321+wave*4096,txBytes:123456789+wave*2048,
            interfaces:[{name:'eth0',rxBytes:987654321+wave*4096,txBytes:123456789+wave*2048,rxBytesPerSec:rates([1234567,5242880,2097152,8388608]),txBytesPerSec:rates([524288,1048576,786432,2097152])}]},
          disks:{readBytesPerSec:rates([8388608,12582912,4194304,0]),writeBytesPerSec:rates([4194304,2097152,8388608,16777216]),readBytes:9876543210+wave*8192,writeBytes:1234567890+wave*4096,
            devices:[{name:'sda',readBytes:9876543210+wave*8192,writeBytes:1234567890+wave*4096,readBytesPerSec:rates([8388608,12582912,4194304,0]),writeBytesPerSec:rates([4194304,2097152,8388608,16777216])}]},
          filesystems:[{mount:'/',totalBytes:42949672960,usedBytes:rates([17179869184,19327352832,18253611008,21474836480]),availableBytes:25769803776,usedPercent:rates([40,45,42.5,50])}],
          processes:[{pid:11,name:'worker',cpu:5.5,memoryBytes:1048576},{pid:22,name:'service',cpu:1.5,memoryBytes:2097152}]};
      }
      return f.performanceApi(url,options);
    };
    const p=window.termaEfficiency.panel;p.dispose();p.install();
    const m=p.model;m.restore({});m.current().height=390;f.performanceTab=m.add('performance');m.publish();`);
  try {
    await wait("document.querySelector('[data-panel-process]')");
    await check(prefix+" performance starts automatically without pause controls", "window.__panelFixture.performanceRequests.length>0&&!document.querySelector('[data-panel-performance-toggle]')");
    await wait("document.querySelector('[data-panel-gauge=\"disk\"] .panel-performance-ring-number strong')?.textContent==='40'");
    await wait("document.querySelector('.panel-performance-line.is-rx')?.getAttribute('d')?.includes(' Q ')", 160);
    await check(prefix+" probe gauges show CPU memory and disk percentages", "['cpu','memory','disk'].every(k=>document.querySelector('[data-panel-gauge=\"'+k+'\"] .panel-performance-ring-number strong')?.textContent===(k==='cpu'?'26':k==='memory'?'25':'40'))&&['cpu','memory','disk'].every(k=>{const r=document.querySelector('[data-panel-gauge=\"'+k+'\"] .panel-performance-ring').getBoundingClientRect();return r.width>=60&&r.height>=60;})");
    await check(prefix+" normal sampling hides status wording and timestamp", "!document.querySelector('.panel-performance [data-panel-performance-status]')&&!document.querySelector('.panel-performance .panel-performance-state')&&!document.querySelector('.panel-performance time')&&!document.querySelector('.panel-performance').textContent.includes(tr('terminal:panel.sampling_live'))&&!document.querySelector('.panel-performance').textContent.includes(tr('terminal:panel.sampling'))");
    await check(prefix+" disk uses a readable root label instead of a slash separator", "document.querySelector('[data-panel-gauge=\"disk\"] .panel-performance-gauge-detail').textContent.startsWith(tr('terminal:panel.performance_root')+' ·')&&!document.querySelector('[data-panel-gauge=\"disk\"] .panel-performance-gauge-detail').textContent.includes('/ ·')");
    await check(prefix+" probe cards show throughput totals and uptime", "document.querySelector('.panel-performance-totals').textContent.includes('942 MB')&&/1\\s*(天|d)/.test(document.querySelector('.panel-performance-metrics').textContent)");
    await check(prefix+" throughput and disk charts have smooth curves", "['cpu','memory','rx','tx','read','write'].every(k=>document.querySelector('.panel-performance-line.is-'+k)?.getAttribute('d')?.includes(' Q '))&&document.querySelectorAll('.panel-performance-area').length===6");
    await check(prefix+" refresh dropdown is shared and persisted as one second by default", "document.querySelector('[data-panel-performance-interval]').value==='1000'&&document.querySelector('[data-panel-performance-interval]').options.length===5");
    await check(prefix+" history window is a selectable shared setting with a two-hour default", "document.querySelector('[data-panel-performance-retention]').value==='2'&&document.querySelector('[data-panel-performance-retention]').options.length===6&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_history_hours===2&&document.querySelector('.panel-performance-memory-only').textContent===tr('terminal:panel.performance_memory_only')");
    const initialInterval = await execute("return window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms");
    const initialRetention = await execute("return window.termaRuntimeSettingsModel.snapshot.saved.host_performance_history_hours");
    await execute(`window.__panelFixture.performanceInitialInterval=${JSON.stringify(initialInterval)};window.__panelFixture.performanceInitialRetention=${JSON.stringify(initialRetention)};`);
    await execute(`window.__panelFixture.performanceOriginal=api;window.__panelFixture.performanceSaved=[];window.__panelFixture.performanceMode='normal';api=async(url,options={})=>{
      if(url==='/api/runtime-settings'&&options.method==='PUT'){
        if(window.__panelFixture.performanceMode==='save-error')throw Error('save unavailable');
        const result=await window.__panelFixture.performanceOriginal(url,options);
        window.__panelFixture.performanceSaved.push({...JSON.parse(options.body),saved:result.saved.host_performance_refresh_interval_ms,savedRetention:result.saved.host_performance_history_hours});
        return result;
      }
      return window.__panelFixture.performanceOriginal(url,options);
    };`);
    await execute(`const s=document.querySelector('[data-panel-performance-interval]');s.value='5000';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("window.__panelFixture.performanceSaved.length>0&&!document.querySelector('[data-panel-performance-interval]').disabled");
    await check(prefix+" refresh dropdown saves the global setting", "window.__panelFixture.performanceSaved[0].host_performance_refresh_interval_ms===5000&&window.__panelFixture.performanceSaved[0].saved===5000&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms===5000&&document.querySelector('[data-panel-performance-interval]').value==='5000'");
    await execute(`const s=document.querySelector('[data-panel-performance-interval]');s.value='2000';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("window.__panelFixture.performanceSaved.length>1&&!document.querySelector('[data-panel-performance-interval]').disabled");
    await check(prefix+" saving a refresh choice updates the single shared value", "window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms===2000&&document.querySelector('[data-panel-performance-interval]').value==='2000'");
    await execute(`window.__panelFixture.performanceMode='save-error';const s=document.querySelector('[data-panel-performance-interval]');s.value='1000';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("document.querySelector('[data-panel-performance-refresh-error]')&&!document.querySelector('[data-panel-performance-interval]').disabled");
    await check(prefix+" failed save keeps the last applied interval and explains the error", "document.querySelector('[data-panel-performance-interval]').value==='2000'&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms===2000&&!document.querySelector('.panel-performance').textContent.includes('save unavailable')");
    await execute(`window.__panelFixture.performanceMode='normal';const s=document.querySelector('[data-panel-performance-interval]');s.value='${initialInterval}';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("!document.querySelector('[data-panel-performance-interval]').disabled&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms==="+initialInterval);
    await execute(`const s=document.querySelector('[data-panel-performance-retention]');s.value='4';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("window.__panelFixture.performanceSaved.at(-1)?.host_performance_history_hours===4&&!document.querySelector('[data-panel-performance-retention]').disabled");
    await check(prefix+" history window dropdown saves the shared global setting", "window.__panelFixture.performanceSaved.at(-1).savedRetention===4&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_history_hours===4&&document.querySelector('[data-panel-performance-retention]').value==='4'&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_refresh_interval_ms==="+initialInterval);
    await execute(`window.__panelFixture.performanceMode='save-error';const s=document.querySelector('[data-panel-performance-retention]');s.value='1';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("document.querySelector('[data-panel-performance-retention-error]')&&!document.querySelector('[data-panel-performance-retention]').disabled");
    await check(prefix+" failed history window save keeps the last applied value and explains the error", "document.querySelector('[data-panel-performance-retention]').value==='4'&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_history_hours===4&&!document.querySelector('.panel-performance').textContent.includes('save unavailable')");
    await execute(`window.__panelFixture.performanceMode='normal';const s=document.querySelector('[data-panel-performance-retention]');s.value='${initialRetention}';s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait("!document.querySelector('[data-panel-performance-retention]').disabled&&window.termaRuntimeSettingsModel.snapshot.saved.host_performance_history_hours==="+initialRetention);
    await execute(`api=window.__panelFixture.performanceOriginal;delete window.__panelFixture.performanceOriginal;`);
    await execute(`window.__panelFixture.performanceBefore=window.__panelFixture.performanceRequests.length;`);
    await delay(1200);
    await check(prefix+" live performance refresh runs on the selected one-second interval", "window.__panelFixture.performanceRequests.length>window.__panelFixture.performanceBefore&&document.querySelector('.panel-performance-line.is-rx')?.getAttribute('d')?.includes(' Q ')");
    await execute(`window.__panelFixture.performanceVary=true;`);
    await wait("(()=>{const p=document.querySelector('.panel-performance-line.is-rx'),r=p.closest('svg').getBoundingClientRect(),b=p.getBBox();return r.width>150&&r.height>=70&&b.width>150&&b.height>2;})()");
    await check(prefix+" live charts use real plot space and visibly follow changing samples", "['cpu','memory','rx','tx','read','write'].every(k=>{const p=document.querySelector('.panel-performance-line.is-'+k),b=p.getBBox();return b.width>150&&b.height>2;})&&[...document.querySelectorAll('.panel-performance-area')].every(a=>{const b=a.getBBox(),p=a.closest('svg').getBoundingClientRect();return b.width>150&&b.height>2&&b.height<=76;})");
    const chartFrame = await execute(`const f=document.querySelector('.panel-performance-chart-frame[data-panel-chart-frame="network"]');
      f.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const b=f.getBoundingClientRect();return {left:b.left,top:b.top,width:b.width,height:b.height};`);
    const hoverAt = async ratio => {
      browser.webContents.sendInputEvent({type:'mouseMove', x:Math.round(chartFrame.left + chartFrame.width * ratio), y:Math.round(chartFrame.top + chartFrame.height * 0.5)});
      await delay(80);
    };
    await hoverAt(0.15);
    await wait("document.querySelector('[data-panel-chart-frame=\"network\"] [data-panel-chart-tooltip]')");
    const firstHover = await execute(`const f=document.querySelector('[data-panel-chart-frame="network"]'),tip=f.querySelector('[data-panel-chart-tooltip]'),time=tip.querySelector('[data-panel-chart-hover-time]');
      return {time:time?.textContent,rows:[...tip.querySelectorAll('[data-panel-tooltip-series]')].map(n=>n.textContent),cross:f.querySelector('[data-panel-chart-crosshair]')?.style.left,markers:f.querySelectorAll('[data-panel-chart-marker]').length};`);
    await check(prefix+" hovering a trend chart shows time, live values, crosshair and markers inside the plot", "(()=>{const f=document.querySelector('[data-panel-chart-frame=\"network\"]'),tip=f.querySelector('[data-panel-chart-tooltip]'),time=tip?.querySelector('[data-panel-chart-hover-time]'),rows=[...(tip?.querySelectorAll('[data-panel-tooltip-series]')||[])],r=f.getBoundingClientRect(),t=tip?.getBoundingClientRect();return !!time&&!isNaN(Date.parse(time.dateTime))&&/\\d{2}:\\d{2}:\\d{2}/.test(time.textContent||'')&&rows.length===2&&rows.every(n=>/\\d/.test(n.querySelector('b')?.textContent||''))&&rows.every(n=>/\\/s$/.test(n.querySelector('b')?.textContent||''))&&!!f.querySelector('[data-panel-chart-crosshair]')&&f.querySelectorAll('[data-panel-chart-marker]').length===2&&!!t&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1;})()");
    await hoverAt(0.88);
    await delay(160);
    const secondHover = await execute(`const f=document.querySelector('[data-panel-chart-frame="network"]'),tip=f.querySelector('[data-panel-chart-tooltip]'),time=tip.querySelector('[data-panel-chart-hover-time]');
      return {time:time?.textContent,rows:[...tip.querySelectorAll('[data-panel-tooltip-series]')].map(n=>n.textContent),cross:f.querySelector('[data-panel-chart-crosshair]')?.style.left};`);
    await check(prefix+" pointer position selects another sample time and updates its plotted values", "("+JSON.stringify(firstHover)+".time!=="+JSON.stringify(secondHover.time)+"&&"+JSON.stringify(firstHover.rows)+".join('|')!=="+JSON.stringify(secondHover.rows)+".join('|')&&"+JSON.stringify(firstHover.cross)+"!=="+JSON.stringify(secondHover.cross)+")");
    const hoverBeforeRefresh = await execute("return window.__panelFixture.performanceRequests.length");
    await delay(1200);
    await check(prefix+" hover readout stays visible while live samples arrive", "window.__panelFixture.performanceRequests.length>"+hoverBeforeRefresh+"&&!!document.querySelector('[data-panel-chart-frame=\"network\"] [data-panel-chart-tooltip]')&&!!document.querySelector('[data-panel-chart-frame=\"network\"] [data-panel-chart-crosshair]')&&document.querySelectorAll('[data-panel-chart-frame=\"network\"] [data-panel-chart-marker]').length===2");
    await shot(prefix+"-performance-hover");
    browser.webContents.sendInputEvent({type:'mouseMove', x:3, y:3});
    await wait("!document.querySelector('[data-panel-chart-tooltip]')");
    await execute(`document.querySelector('.panel-performance-scroll').scrollTop=0;`);
    await check(prefix+" leaving a chart hides its hover readout", "!document.querySelector('[data-panel-chart-tooltip]')&&!document.querySelector('[data-panel-chart-crosshair]')");
    await check(prefix+" cpu process sort", "document.querySelector('[data-panel-process]').dataset.panelProcess==='11'");
    await check(prefix+" compact process rows", "[...document.querySelectorAll('.panel-performance tbody tr')].every(n=>n.getBoundingClientRect().height<=30)");
    await check(prefix+" compact narrow performance summary", "[...document.querySelectorAll('.panel-performance')].filter(n=>n.checkVisibility()).every(n=>n.getBoundingClientRect().width>450||n.querySelector('.panel-performance-metrics').getBoundingClientRect().height<=58)");
    await check(prefix+" chart cards reflow inside the visible pane", "[...document.querySelectorAll('.panel-performance')].filter(n=>n.checkVisibility()).every(n=>{const host=n.getBoundingClientRect(),cards=[...n.querySelectorAll('.panel-performance-card')];return cards.length===4&&cards.every(c=>{const b=c.getBoundingClientRect();return b.left>=host.left-1&&b.right<=host.right+1&&b.width>150;});})");
    await click('[data-panel-process-sort="memoryBytes"]');
    await check(prefix+" memory process sort", "document.querySelector('[data-panel-process]').dataset.panelProcess==='22'");
    await shot(prefix+"-performance-live");
    await click('[data-panel-action="split_horizontal"]');
    await wait("document.querySelectorAll('[data-panel-pane]').length===2");
    await execute(`const f=window.__panelFixture,m=window.termaEfficiency.panel.model;
      f.performanceSecond=m.pane().activeTabKey;f.performanceBefore=f.performanceRequests.length;`);
    await delay(100);
    await check(prefix+" splitting retains one performance tool and cached sample", "window.__panelFixture.performanceRequests.length<=window.__panelFixture.performanceBefore+1&&document.querySelectorAll('[data-panel-process=\"11\"]').length===1");
    await shot(prefix+"-performance-shared");
    await execute(`window.termaEfficiency.panel.toggle();window.__panelFixture.performanceBefore=window.__panelFixture.performanceRequests.length;`);
    await delay(2100);
    await check(prefix+" hidden performance sends no requests", "window.__panelFixture.performanceRequests.length===window.__panelFixture.performanceBefore");
    await execute(`window.termaEfficiency.panel.toggle();`);
    await wait("window.__panelFixture.performanceRequests.length>window.__panelFixture.performanceBefore");
    await execute(`Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
      document.dispatchEvent(new Event('visibilitychange'));
      window.__panelFixture.performanceBefore=window.__panelFixture.performanceRequests.length;`);
    await delay(2100);
    await check(prefix+" background document stops sampling", "window.__panelFixture.performanceRequests.length===window.__panelFixture.performanceBefore");
    await execute("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))");
    await execute(`const s=window.termaTerminalState.terminalSessions.get('terminal-panel-review-0');
      s.connected=false;window.dispatchEvent(new CustomEvent('terma:terminal-toolbar-ready'));`);
    await wait("document.querySelector('.terminal-panel-pane.focused [data-panel-performance-status]')?.textContent===tr('terminal:panel.performance_disconnected')");
    await check(prefix+" disconnect retains stale readings without a timestamp", "!!document.querySelector('.terminal-panel-pane.focused .panel-performance-line')&&!document.querySelector('.terminal-panel-pane.focused .panel-performance time')&&document.querySelector('.terminal-panel-pane.focused .panel-performance').textContent.includes(tr('terminal:panel.performance_disconnected'))");
    await shot(prefix+"-performance-disconnected");
    await execute(`const f=window.__panelFixture,s=window.termaTerminalState.terminalSessions.get('terminal-panel-review-0');
      s.connected=true;f.performanceMode='error';window.dispatchEvent(new CustomEvent('terma:terminal-toolbar-ready'));`);
    await wait("document.querySelector('.terminal-panel-pane.focused [data-panel-performance-status]')?.textContent===tr('terminal:panel.performance_failed')");
    await check(prefix+" errors do not expose remote details", "!document.querySelector('#terminalPanel').textContent.includes('Private diagnostic')");
    await shot(prefix+"-performance-error");
    await execute(`window.__panelFixture.performanceMode='unsupported';`);
    await wait("document.querySelector('.terminal-panel-pane.focused .panel-performance').textContent.includes(tr('terminal:panel.performance_unsupported'))");
    await check(prefix+" unsupported status never claims live sampling", "document.querySelector('.terminal-panel-pane.focused [data-panel-performance-status]')?.textContent===tr('terminal:panel.sampling_unavailable')");
    await shot(prefix+"-performance-unsupported");
    await execute(`window.__panelFixture.performanceBefore=window.__panelFixture.performanceRequests.length;`);
    await delay(2100);
    await check(prefix+" unsupported target stops sampling", "window.__panelFixture.performanceRequests.length===window.__panelFixture.performanceBefore");
    await execute(`window.__panelFixture.performanceMode='slow';activeTabKey='terminal-panel-review-1';window.dispatchEvent(new CustomEvent('terma:workspace-target-changed'));`);
    await wait("window.__panelFixture.performanceRequests.at(-1)?.url.includes('/9972/')");
    await check(prefix+" pending sample hides transient sampling wording", "!document.querySelector('.terminal-panel-pane.focused [data-panel-performance-status]')&&!document.querySelector('.terminal-panel-pane.focused .panel-performance time')&&!document.querySelector('.terminal-panel-pane.focused .panel-performance').textContent.includes(tr('terminal:panel.sampling'))");
    await shot(prefix+"-performance-loading");
    await execute(`window.termaEfficiency.panel.toggle();`);
    await wait("window.__panelFixture.performanceRequests.at(-1).signal.aborted");
    await check(prefix+" hiding cancels in-flight sample", "window.__panelFixture.performanceRequests.at(-1).signal.aborted");
    await execute(`window.termaEfficiency.panel.toggle();`);
    await execute(`const f=window.__panelFixture,m=window.termaEfficiency.panel.model;
      const s=window.termaTerminalState.terminalSessions.get('terminal-panel-review-0');
      f.savedPerformanceSessionId=s.id;s.id=-9971;
      activeTabKey='terminal-panel-review-0';
      window.dispatchEvent(new CustomEvent('terma:workspace-target-changed'));`);
    await wait("document.querySelector('.terminal-panel-pane.focused [data-panel-performance-status]')?.textContent===tr('terminal:panel.performance_saved_target')");
    await check(prefix+" unsaved targets explain unavailable sampling without requests",
      "!document.querySelector('[data-panel-performance-toggle]')&&!window.__panelFixture.performanceRequests.some(r=>r.url.includes('/-9971/'))");
    await shot(prefix+"-performance-unsaved");
  } finally {
    await execute(`const f=window.__panelFixture,s=window.termaTerminalState.terminalSessions.get('terminal-panel-review-0');
      if(s&&f.savedPerformanceSessionId!==undefined)s.id=f.savedPerformanceSessionId;
      delete f.savedPerformanceSessionId;window.termaEfficiency.panel.model.restore({});
      if(f.performanceOriginal){await f.performanceOriginal('/api/runtime-settings',{method:'PUT',body:JSON.stringify({host_performance_refresh_interval_ms:f.performanceInitialInterval??1000,host_performance_history_hours:f.performanceInitialRetention??2})});api=f.performanceOriginal;}
      else api=f.performanceApi;delete f.performanceOriginal;`);
  }
}
module.exports = {runPanelPerformanceMatrix};
