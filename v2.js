/* V2.5 dashboard logic: configurable CAN channels, explicit analysis and hardware bridge. */
(() => {
  const channelNames = ['E-CAN', 'M-CAN', 'P-CAN', 'Chassis CAN', 'ADAS CAN', 'Body CAN', 'Gateway CAN', 'Battery CAN'];
  const pretty = s => String(s || '').replaceAll('_', ' ').replace(/\b\w/g, c => c.toUpperCase());
  const esc = s => String(s ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
  state.channels = channelNames.map((networkName, i) => ({
    index: i, name: `CAN ${i + 1}`, networkName, physical: i, bitrate: 500000, dataBitrate: 2000000, mode: 'CAN FD', enabled: true,
    loadPct: null, fps: 0, dbcName: '', dbcText: '', nodes: [], messages: {}, signals: [], voltageSignal: '', currentSignals: [], nmConfigured: false,
    nmState: 'unknown', activeControllers: [], latestNm: null,
  }));
  state.v2 = { selectedChannel: 0, rows: [], stagedRows: null, stagedLogFile: null, stagedLogName: '', currentSignals: [], mode: 'idle', modeChoice: 'offline', analysisStarted: false, hardwareReady: false, decoding: false, liveStartedAt: null, channelCount: 8, busView: 'load', timeoutMs: 5000,
    limits: { sleepCurrentMa: 40, voltageMin: 11.8, voltageMax: 14.8, quietWindowMin: 15 },
    profile: { name: 'EV Platform · Alpha', platform: 'EV Platform', architecture: '12V + 8 CAN / CAN FD', batteryType: 'AGM · 70 Ah' },
    bridge: { host: 'http://127.0.0.1:8765', token: '', vectorApp: 'VDA_DarkCurrent' }, polling: false };
  try { const settings=JSON.parse(localStorage.getItem('vdaSettingsV25')||'{}'); if(settings.channelCount>=1&&settings.channelCount<=8)state.v2.channelCount=Number(settings.channelCount); if(settings.limits)Object.assign(state.v2.limits,settings.limits);if(settings.profile)Object.assign(state.v2.profile,settings.profile); } catch {}
  state.channels.forEach(c=>{c.enabled=c.index<state.v2.channelCount;});
  try { const saved = JSON.parse(localStorage.getItem('vdaBridge') || '{}'); Object.assign(state.v2.bridge, saved); } catch {}
  state.vehicle=state.v2.profile.name;

  function parseDbcV2(text) {
    const nodes = new Set(), messages = {}, signals = [];
    const bo = /^\s*BO_\s+(\d+)\s+([^:]+):\s+\d+\s+(.+)$/gm;
    const defs=[...text.matchAll(bo)], nmPattern=/(?:network.?management|(?:^|[_\W])(?:NM|NMT|CANNM|COMNM)(?:[_\W]|$)|(?:^|[_\W])NM(?=[A-Za-z]))/i;
    for (let i=0;i<defs.length;i++) {
      const m=defs[i];
      const id = Number(m[1]) & 0x1fffffff, name = m[2].trim(), sender = m[3].trim();
      if (sender && sender !== 'Vector__XXX') nodes.add(sender);
      const block=text.slice(m.index,defs[i+1]?.index??text.length), signalNames=[...block.matchAll(/^\s*SG_\s+(\S+)/gm)].map(s=>s[1]);
      const nm = nmPattern.test(name)||signalNames.some(n=>nmPattern.test(n));
      messages[String(id)] = { id, name, sender, nm, signalNames };
    }
    for (const m of text.matchAll(/^\s*BU_:\s*(.+)$/gm)) m[1].trim().split(/\s+/).forEach(n => n !== 'Vector__XXX' && nodes.add(n));
    for (const m of text.matchAll(/^\s*SG_\s+(\S+)\s*:\s*\d+\|\d+@\d+[+-]?\s+\([^)]*\)\s+\[[^]]*\]\s+"([^"]*)"/gm)) signals.push({ name: m[1], unit: m[2] });
    return { nodes: [...nodes], messages, signals, messageCount: Object.keys(messages).length, signalCount: signals.length };
  }
  window.parseDbc = parseDbcV2;
  function channelFromLabel(value) {
    const s = String(value || '').trim().toLowerCase().replace(/[ _-]/g, '');
    let m = s.match(/(?:can|channel|ch)(\d+)/); if (m) return Number(m[1]) - 1;
    if (/^\d+$/.test(s)) { const n = Number(s); return n === 0 ? 0 : (n >= 1 && n <= 8 ? n - 1 : -1); }
    const nameIndex = state.channels.findIndex(c => c.networkName.toLowerCase().replace(/[ _-]/g, '') === s);
    return nameIndex >= 0 ? nameIndex : -1;
  }
  function updateMeasurementNotes(mode, rows = []) {
    const tag=$('#dataSourceTag'), capture=$('#captureInfo');
    if(mode==='live') { tag.textContent='DATA SOURCE: LIVE WINDOWS BRIDGE'; capture.textContent=`Live acquisition · ${state.channels.filter(c=>c.enabled).length} configured channels`; $('#busOffInfo').textContent='Bus-off events · not supplied'; $('#uptimeInfo').textContent='Receiver status only'; }
    else if(mode==='offline') { tag.textContent='DATA SOURCE: OFFLINE TRACE'; capture.textContent=`${state.traceName||'Imported log'} · ${rows.length} frames`; $('#busOffInfo').textContent='Bus-off events · trace dependent'; $('#uptimeInfo').textContent='Uptime · not calculated'; }
    const current=Number($('#currentValue').textContent), unit=$('#currentUnit').textContent, target=Number(state.v2.limits.sleepCurrentMa);
    $('#currentTarget').textContent=`Sleep target < ${target} mA`;
    if(unit==='mA'&&Number.isFinite(current)) { const delta=current-target; $('#currentAssessment').textContent=delta>0?`↑ ${delta.toFixed(1)} mA over`: `${Math.abs(delta).toFixed(1)} mA below`; $('#currentAssessment').className=delta>0?'change warn':'change'; }
    else $('#currentAssessment').textContent='No current reading';
    if(mode==='offline') { const volts=rows.filter(r=>Number.isFinite(r.voltage)).map(r=>r.voltage); if(volts.length)$('#voltageMin').textContent=`Min ${Math.min(...volts).toFixed(2)} V`; else $('#voltageMin').textContent='Min · not in trace'; }
    else if(mode==='live') $('#voltageMin').textContent='Min · capture pending';
  }
  function analyzeRows(rows, origin = 'trace') {
    state.v2.rows = rows;
    for (const c of state.channels) {
      if (!c.enabled) { c.nmState = 'unknown'; c.activeControllers = []; continue; }
      if (!rows.length) { if (origin !== 'demo') c.nmState = 'unknown'; continue; }
      const channelRows = rows.filter(r => r.channel === c.index);
      if (origin === 'offline') c.loadPct = null;
      if (!channelRows.length) { c.nmState = 'unknown'; c.activeControllers = []; c.latestNm = null; c.fps = 0; continue; }
      const nmMessages = Object.values(c.messages).filter(m => m.nm);
      c.nmConfigured = nmMessages.length > 0;
      c.fps = rows.length ? channelRows.length / Math.max(1, rowsDurationSeconds(rows, c.index)) : 0;
      if (!c.nmConfigured) { c.nmState = 'unknown'; c.activeControllers = []; c.latestNm = null; continue; }
      const ids = new Set(nmMessages.map(m => m.id));
      const nmRows = channelRows.filter(r => ids.has(r.id) || r.messageNm === true);
      const channelTimes = channelRows.map(r => Number.isFinite(r.timeMs) ? r.timeMs : Date.parse(r.time || '')).filter(Number.isFinite);
      const newest = channelTimes.length ? Math.max(...channelTimes) : NaN;
      const fresh = Number.isFinite(newest) ? nmRows.filter(r => (Number.isFinite(r.timeMs) ? r.timeMs : Date.parse(r.time || '')) >= newest - state.v2.timeoutMs) : nmRows;
      c.activeControllers = [...new Map(fresh.map(r => [String(r.sender || c.messages[String(r.id)]?.sender || ''), r]).filter(([name]) => name).map(([name, r]) => [name, { name, message: r.messageName || c.messages[String(r.id)]?.name || 'NM frame', id: r.id, age: 'within timeout' }])).values()];
      c.nmState = c.activeControllers.length ? 'awake' : 'sleep';
      c.latestNm = fresh.at(-1) || null;
    }
    state.v2.mode = origin;
    renderSleepAnalysis(); renderBusStats();
    if (origin !== 'demo') {
      const loads = state.channels.map(c => c.loadPct).filter(Number.isFinite);
      $('#totalLoad').textContent = loads.length ? (loads.reduce((a, b) => a + b, 0) / loads.length).toFixed(1) : '—';
      $('.metric .metric-foot span', $('#totalLoad').closest('.metric')).textContent = origin === 'live' ? 'Estimated · passive CAN RX' : 'Offline trace · frames/s';
      $('#busStatsSubtitle').textContent = origin === 'live' ? 'Live Vector statistics · 8 channels' : 'Frame activity · imported trace';
      if (origin === 'offline' && !loads.length) $('#busAverage').textContent = '—';
    }
  }
  function rowsDurationSeconds(rows, channelIndex) {
    const ts = rows.filter(r => r.channel === channelIndex).map(r => Number.isFinite(r.timeMs) ? r.timeMs : Date.parse(r.time || '')).filter(Number.isFinite);
    return ts.length > 1 ? Math.max(0.001, (Math.max(...ts) - Math.min(...ts)) / 1000) : 1;
  }
  function renderBusStats() {
    const list = $('#busList'); if (!list) return;
    list.innerHTML = state.channels.filter(c => c.enabled).map(c => {
      const awake = c.nmState === 'awake', unknown = c.nmState === 'unknown';
      const value = (state.v2.mode === 'offline' || state.v2.busView === 'frames') ? `${c.fps.toFixed(c.fps >= 10 ? 0 : 1)} /s` : Number.isFinite(c.loadPct) ? `${c.loadPct.toFixed(1)}%` : '—';
      const width = Number.isFinite(c.loadPct) ? Math.max(2, Math.min(100, c.loadPct)) : Math.min(100, c.fps * 2);
      const seen = state.v2.mode === 'offline' ? state.v2.rows.some(r=>r.channel===c.index) : Number(c.rxTotal)>0;
      const status = state.v2.decodeError && state.v2.stagedLogFile ? 'Decode failed' : awake ? 'NM active' : unknown ? (c.dbcName && !c.nmConfigured ? 'Map NM' : state.v2.mode==='idle'?'Waiting':seen ? 'Unmapped' : 'No frames') : 'Sleep';
      return `<div class="bus-row ${awake ? 'attention' : ''}"><span class="bus-name"><i></i>${esc(c.name)}</span><div class="bar"><span style="--w:${width}%"></span></div><span class="bus-pct">${value}</span><span class="bus-state">${status}</span></div>`;
    }).join('');
    const loads = state.channels.filter(c => c.enabled && Number.isFinite(c.loadPct)).map(c => c.loadPct);
    const rates=state.channels.filter(c=>c.enabled&&Number.isFinite(c.fps)).map(c=>c.fps);
    $('#busAverage').textContent = state.v2.mode === 'offline' ? `${state.v2.rows.length} frames` : state.v2.busView === 'frames' ? (rates.length?`${(rates.reduce((a,b)=>a+b,0)/rates.length).toFixed(1)} /s`:'—') : loads.length ? `${(loads.reduce((a,b)=>a+b,0)/loads.length).toFixed(1)}%` : '—';
    $('.bus-foot span').textContent = state.v2.mode === 'offline' ? 'Total frames · imported capture' : state.v2.busView === 'frames' ? 'Average frames per second' : state.v2.mode === 'live' ? 'Estimated bus load · passive RX' : 'Waiting for analyzed capture';
  }
  function renderSleepAnalysis() {
    const networks = $('#sleepNetworkList');
    const enabledChannels=state.channels.filter(c=>c.enabled);
    if(!enabledChannels.some(c=>c.index===state.v2.selectedChannel))state.v2.selectedChannel=enabledChannels[0]?.index||0;
    networks.innerHTML = enabledChannels.map(c => {
      const awake = c.nmState === 'awake', unknown = c.nmState === 'unknown';
      const hasFrames = state.v2.mode === 'offline' ? state.v2.rows.some(r=>r.channel===c.index) : state.v2.mode === 'live' ? Number(c.rxTotal)>0 : false;
      const decodeFailed=!!(state.v2.decodeError&&state.v2.stagedLogFile);
      const stateLabel = decodeFailed ? 'DECODE FAILED' : awake ? 'NOT SLEEPING' : unknown ? (c.dbcName && !c.nmConfigured ? 'MAP NM' : state.v2.mode==='idle'?(c.dbcName?'WAITING':'NEEDS DBC'):hasFrames ? 'NO NM MAP' : c.dbcName ? 'NO FRAMES' : 'NEEDS DBC') : 'SLEEP';
      return `<div class="sleep-network-row ${decodeFailed?'unknown':awake ? 'awake' : unknown ? 'unknown' : ''}" data-channel="${c.index}"><span class="state-dot"></span><b>${esc(c.name)}</b><small>${esc(c.networkName)}${c.dbcName ? ` · ${c.nodes.length} ECUs` : ''}</small><span class="network-state-chip">${stateLabel}</span></div>`;
    }).join('');
    $$('.sleep-network-row', networks).forEach(row => row.onclick = () => selectChannel(Number(row.dataset.channel)));
    const awake = state.channels.filter(c => c.enabled && c.nmState === 'awake');
    const unknown = state.channels.filter(c => c.enabled && c.nmState === 'unknown');
    const chip = $('#sleepSummaryChip');
    if (awake.length) { chip.className = 'status-chip awake'; chip.textContent = `${awake.length} CAN NOT SLEEP`; }
    else if (unknown.length === enabledChannels.length) { chip.className = 'status-chip'; chip.textContent = state.v2.mode === 'idle' ? 'WAITING FOR ANALYSIS' : 'ASSIGN DBC / NM'; }
    else { chip.className = 'status-chip'; chip.textContent = 'ALL MAPPED BUSES ASLEEP'; }
    const c = state.channels[state.v2.selectedChannel];
    $('#controllerChannelTitle').textContent = `${c.name} · ${c.networkName}`;
    $('#controllerCount').textContent = c.dbcName ? `DBC senders · ${c.nodes.length}` : 'Assign this channel’s DBC';
    $('#controllerChannelSelect').innerHTML = enabledChannels.map(ch => `<option value="${ch.index}" ${ch.index === c.index ? 'selected' : ''}>${ch.name}</option>`).join('');
    const list = $('#controllerList'); list.classList.add('controller-pane-list');
    if (!c.nodes.length) list.innerHTML = `<div class="controller-empty"><strong>No DBC assigned to ${c.name}</strong>Assign this channel’s DBC. Sender nodes and NM messages will be extracted automatically.</div>`;
    else list.innerHTML = c.nodes.map(name => {
      const active = c.activeControllers.some(n => n.name.toLowerCase() === name.toLowerCase());
      const last = active ? c.activeControllers.find(n => n.name.toLowerCase() === name.toLowerCase()) : null;
      const nmNames = Object.values(c.messages).filter(m => m.sender === name && m.nm).map(m => m.name);
      const detail = nmNames.length ? `${nmNames.slice(0,2).join(', ')} · ${last ? `0x${Number(last.id).toString(16).toUpperCase()}` : 'no NM in timeout'}` : 'No NM message identified in DBC';
      const nodeState = active ? 'AWAKE' : !nmNames.length ? 'UNMAPPED' : c.nmState==='unknown' ? 'NO DATA' : 'SLEEP';
      return `<div class="controller-row ${active ? 'sleep-alert' : ''}"><div class="controller-avatar">${esc(name.split(/[_\s-]+/).map(x=>x[0]).join('').slice(0,2).toUpperCase())}</div><div class="controller-info"><b>${esc(pretty(name))}</b><span>${esc(detail)}</span></div><span class="status-chip ${active ? 'awake' : ''}">${nodeState}</span><span class="last-seen">${active ? last.age : 'quiet'}</span><span class="row-arrow">›</span></div>`;
    }).join('');
    const insight = $('#sleepInsight span');
    if (awake.length) {
      const cAwake = awake[0], n = cAwake.activeControllers[0];
      insight.innerHTML = `<strong>${esc(cAwake.name)} / ${esc(cAwake.networkName)} is not sleeping.</strong> NM traffic is still present from ${esc(pretty(n.name))} (${esc(n.message)}, ID 0x${Number(n.id).toString(16).toUpperCase()}).`;
    } else if (state.v2.decodeError && state.v2.stagedLogFile) insight.innerHTML = `<strong>Offline decode failed.</strong> ${esc(state.v2.decodeError)}. Start the bridge service and retry; this state does not mean the CAN networks have no frames.`;
    else if (state.v2.mode === 'idle') insight.innerHTML = '<strong>Analysis has not started.</strong> Assign the channel DBC files, load a CAN trace or connect the Windows bridge, then select Start Analysis.';
    else if (unknown.some(ch=>ch.dbcName&&ch.nmConfigured&&!state.v2.rows.some(r=>r.channel===ch.index)&&!Number(ch.rxTotal))) insight.innerHTML = '<strong>No frames observed on one or more mapped networks.</strong> The dashboard marks those channels as no data until the receiver sees traffic.';
    else if (unknown.length) insight.innerHTML = '<strong>NM mapping is incomplete.</strong> A DBC needs identifiable NM message names for the app to confirm sleep. Unmapped networks are shown in gray.';
    else insight.innerHTML = `<strong>All mapped networks are quiet.</strong> No configured NM frames were seen in the latest ${state.v2.timeoutMs / 1000} seconds of the capture.`;
  }
  function selectChannel(index) { if (!state.channels[index]) return; state.v2.selectedChannel = index; renderSleepAnalysis(); }
  function parseCsvV2(text) {
    const lines = text.split(/\r?\n/).filter(Boolean), headers = csvCells(lines.shift() || '').map(h => h.replace(/^\ufeff/, '').trim().toLowerCase().replace(/[\s_-]/g,''));
    const ix = keys => headers.findIndex(h => keys.includes(h));
    const bi=ix(['bus','network','channel','canal']), ci=ix(['canid','arbitrationid','id','identifier']), si=ix(['controller','node','sender','transmitter']), ti=ix(['timestamp','time','datetime']), ni=ix(['message','messagename','name']), vi=ix(['voltagev','supplyvoltagev','voltage']), ii=ix(['currentma','currentdrawma','current']);
    const numeric = v => String(v??'').trim()===''?NaN:Number(v);
    return lines.map(line => { const cells=csvCells(line), channel=channelFromLabel(bi>=0?cells[bi]:''); const idRaw=ci>=0?cells[ci]:'', rawId=String(idRaw).trim(), id=/^0x/i.test(rawId)?parseInt(rawId.slice(2),16):/[a-f]/i.test(rawId)?parseInt(rawId,16):Number(rawId); let time=cells[ti]||'', timeMs=/^\d+(\.\d+)?$/.test(time)?Number(time)*1000:Date.parse(time);const ch=state.channels[channel], message=ch?.messages[String(id)]; return {channel,id:Number.isFinite(id)?id:0,idRaw,time,timeMs,sender:(si>=0?cells[si]:'')||message?.sender||'',messageName:(ni>=0?cells[ni]:'')||message?.name||'',messageNm:message?.nm||/network.?management|(?:^|[_\W])nm(?:[_\W]|$)/i.test(ni>=0?cells[ni]:''),voltage:vi>=0?numeric(cells[vi]):NaN,current:ii>=0?numeric(cells[ii]):NaN}; }).filter(r => r.channel >= 0);
  }
  function analyzeOfflineRows(rows, fileName) {
    for (const row of rows) {
      const c = state.channels[row.channel]; if (!c) continue;
      const msg = c.messages[String(row.id)]; if (msg) { row.sender ||= msg.sender; row.messageName ||= msg.name; row.messageNm ||= msg.nm; }
    }
    const volts = rows.filter(r => Number.isFinite(r.voltage)).map(r=>r.voltage);
    state.v2.currentSignals=rows.flatMap(r=>(r.currentSignals||[]).map(s=>({channel:r.channel,name:s.name,value:Number(s.value),unit:s.unit||''}))).filter(s=>Number.isFinite(s.value));
    for(const c of state.channels)c.currentSignals=state.v2.currentSignals.filter(s=>s.channel===c.index);
    if (volts.length) { const v=volts.at(-1);$('#voltageValue').textContent=v.toFixed(2);$('#voltageUnit').textContent='V';$('#voltageSource').textContent=`CAN log · ${fileName}`;const limits=state.v2.limits;const inRange=v>=limits.voltageMin&&v<=limits.voltageMax;$('#voltageRange').textContent=inRange?'Within configured range':`Outside ${limits.voltageMin}–${limits.voltageMax} V`;$('#voltageRange').className=inRange?'change':'change warn'; }
    else { $('#voltageValue').textContent='Not connected';$('#voltageUnit').textContent='';$('#voltageSource').textContent=`No voltage signal in ${fileName}`; }
    if (rows.some(r=>Number.isFinite(r.current))) { const v=rows.filter(r=>Number.isFinite(r.current)).at(-1).current;$('#currentValue').textContent=v.toFixed(1);$('#currentUnit').textContent='mA';$('#currentSource').textContent=`Log current field · ${fileName}`; }
    else { const reading=[...state.v2.currentSignals].reverse().find(s=>['a','amp','amps','ampere','amperes','ma','milliamp','milliamps','milliamperes'].includes(String(s.unit||'').trim().toLowerCase()))||[...state.v2.currentSignals].reverse()[0];if(reading){const unit=String(reading.unit||'').trim().toLowerCase(),hasAmpUnit=['a','amp','amps','ampere','amperes','ma','milliamp','milliamps','milliamperes'].includes(unit),ma=['a','amp','amps','ampere','amperes'].includes(unit)?reading.value*1000:reading.value;$('#currentValue').textContent=hasAmpUnit?ma.toFixed(1):Number(reading.value).toFixed(1);$('#currentUnit').textContent=hasAmpUnit?'mA':(reading.unit||'raw');$('#currentSource').textContent=`CAN DBC signal · ${state.channels[reading.channel].name} / ${reading.name} · ${fileName}`;}else{$('#currentValue').textContent='Not connected';$('#currentUnit').textContent='';$('#currentSource').textContent=`No current signal in ${fileName}`;}}
    const activeCount=state.channels.filter(c=>c.enabled).length, seenCount=new Set(rows.filter(r=>state.channels[r.channel]?.enabled).map(r=>r.channel)).size;
    $('#canStatusValue').textContent=`${seenCount} / ${activeCount} seen`;
    $('#canStatusSubline').textContent='Offline trace · last capture window';
    state.traceName=fileName; state.v2.analysisStarted=true; analyzeRows(rows,'offline'); toast(`Analysis complete · ${fileName} · ${rows.length} CAN frames`);
    updateMeasurementNotes('offline',rows);
    updateAnalysisControls();
  }
  function resetAnalysisDisplay(message='Assign DBC files and load a CAN log to prepare analysis', keepStaged=false) {
    state.v2.analysisStarted=false; state.v2.mode='idle'; state.v2.rows=[]; state.v2.currentSignals=[]; state.traceName='';
    if(!keepStaged){state.v2.stagedRows=null;state.v2.stagedLogFile=null;state.v2.stagedLogName='';}
    for(const c of state.channels){c.nmState='unknown';c.activeControllers=[];c.latestNm=null;c.loadPct=null;c.fps=0;c.currentSignals=[];}
    $('#totalLoad').textContent='—';$('#busAverage').textContent='—';$('#voltageValue').textContent='Not connected';$('#voltageUnit').textContent='';$('#voltageSource').textContent='CAN voltage source unavailable';$('#voltageMin').textContent='Min —';$('#voltageRange').textContent='No data';$('#currentValue').textContent='Not connected';$('#currentUnit').textContent='';$('#currentSource').textContent='Fluke / CAN current source unavailable';$('#currentAssessment').textContent='Awaiting analysis';$('#canStatusValue').textContent='Not connected';$('#canStatusSubline').textContent='No bridge or log analysis';$('#captureInfo').textContent='No capture analyzed';$('#dataSourceTag').textContent='DATA SOURCE: NOT CONNECTED';
    renderSleepAnalysis();renderBusStats();$('#analysisState').textContent=message;updateAnalysisControls();
  }
  function updateSessionLabel(){
    const source=state.v2.mode==='live'?'Live capture':state.traceName||state.v2.stagedLogName||'No capture';
    $('#sessionLabel').textContent=`Session · ${source}`;
  }
  function formatDuration(milliseconds){
    if(!Number.isFinite(milliseconds)||milliseconds<0)return 'Not available';
    const total=Math.floor(milliseconds/1000),hours=Math.floor(total/3600),minutes=Math.floor((total%3600)/60),seconds=total%60;
    return hours?`${hours} h ${minutes} min ${seconds} s`:minutes?`${minutes} min ${seconds} s`:`${seconds} s`;
  }
  function showSessionDetails(){
    const fileName=state.traceName||state.v2.stagedLogName,rows=state.v2.rows.length?state.v2.rows:(state.v2.stagedRows||[]);
    let values=[];
    if(state.v2.mode==='live'&&state.v2.liveStartedAt){const elapsed=Date.now()-state.v2.liveStartedAt.getTime(),frameCount=state.channels.reduce((sum,c)=>sum+(Number(c.rxTotal)||0),0);values=[['Session name',`Live capture · ${state.v2.profile.name}`],['Started at',state.v2.liveStartedAt.toLocaleString()],['Duration',formatDuration(elapsed)],['Frames received',frameCount.toLocaleString()],['Mode','Online · live hardware']];}
    else if(rows.length){const times=rows.map(r=>Number.isFinite(r.timeMs)?r.timeMs:Date.parse(r.time||'')).filter(Number.isFinite),start=times.length?Math.min(...times):NaN,end=times.length?Math.max(...times):NaN,startText=Number.isFinite(start)?(start>=946684800000?new Date(start).toLocaleString():`T+${(start/1000).toFixed(3)} s`):'Timestamp not present in log';values=[['Session name',fileName||'Offline capture'],['Started at',startText],['Duration',Number.isFinite(start)&&Number.isFinite(end)?formatDuration(end-start):'Not available in log'],['CAN frames',rows.length.toLocaleString()],['Mode','Offline · imported log']];}
    else if(fileName)values=[['Session name',fileName],['Started at','Available after analysis'],['Duration','Available after analysis'],['CAN frames','Available after analysis'],['Mode','Offline · log loaded']];
    else values=[['Session name','No capture loaded'],['Started at','—'],['Duration','—'],['CAN frames','—'],['Mode',state.v2.modeChoice==='online'?'Online · live hardware':'Offline · waiting for log']];
    const body=`<div style="margin-top:14px">${values.map(([label,value])=>`<div class="settings-row"><span>${esc(label)}</span><b>${esc(value)}</b></div>`).join('')}</div><div class="modal-footer"><span class="modal-hint">Capture metadata only · no estimated dates</span><div class="modal-actions"><button class="primary-btn" data-close>Done</button></div></div>`;
    openModal('Session details','Session name, start time and duration from the active capture.',body);$('[data-close]',ui.modal).onclick=closeModal;
  }
  function updateAnalysisControls() {
    const hasDbc=state.channels.some(c=>c.enabled&&c.dbcName);
    const offlineReady=!!((state.v2.stagedRows?.length||state.v2.stagedLogFile)&&hasDbc), liveReady=!!(state.v2.hardwareReady&&hasDbc), ready=state.v2.modeChoice==='offline'?offlineReady:liveReady;
    const button=$('#startAnalysisBtn');
    if(state.v2.decoding){button.disabled=true;button.textContent='Decoding log…';$('#analysisState').textContent=`Reading ${state.v2.stagedLogName} · Offline`;}
    else if(state.v2.analysisStarted&&state.v2.mode==='live'){button.disabled=true;button.textContent='Analysis Running';$('#analysisState').textContent='Live acquisition is being analyzed';}
    else if(state.v2.analysisStarted&&state.v2.mode==='offline'){button.disabled=state.v2.modeChoice==='online'&&!liveReady;button.textContent='Re-run Analysis';$('#analysisState').textContent=`Analysis complete · ${state.traceName||'offline trace'}`;}
    else if(state.v2.decodeError&&state.v2.stagedLogFile){button.disabled=!ready;button.textContent='Start Analysis';$('#analysisState').textContent='Decode failed · check bridge host/token, then retry';}
    else {button.disabled=!ready;button.textContent='Start Analysis';if(state.v2.modeChoice==='offline'){$('#analysisState').textContent=hasDbc?(state.v2.stagedRows?.length?`${state.v2.stagedLogName} · ${state.v2.stagedRows.length} frames ready · Offline`:state.v2.stagedLogFile?`${state.v2.stagedLogName} ready · Offline analysis`:'Offline · DBC assigned · load a CAN log'):(state.v2.stagedLogName?`${state.v2.stagedLogName} loaded · assign DBC to enable analysis`:'Offline · assign DBC and load a CAN log');}else{$('#analysisState').textContent=liveReady?'Online hardware ready · select Start Analysis':hasDbc?'Online · connect live hardware to enable Start Analysis':'Online · assign DBC and connect live hardware';}}
    updateSessionLabel();
  }
  function stageOfflineRows(rows,fileName) {
    if(!rows.length){toast('No CAN frames found in this file');return;}
    state.v2.modeChoice='offline';$('#analysisModeSelect').value='offline';state.v2.decodeError='';state.v2.stagedRows=rows;state.v2.stagedLogFile=null;state.v2.stagedLogName=fileName;
    resetAnalysisDisplay(`${fileName} · ${rows.length} frames staged`,true);
    updateAnalysisControls();toast(`Loaded ${fileName} · ready when you select Start Analysis`);
  }
  function stageOfflineFile(file) {
    state.v2.modeChoice='offline';$('#analysisModeSelect').value='offline';state.v2.decodeError='';state.v2.stagedRows=null;state.v2.stagedLogFile=file;state.v2.stagedLogName=file.name;
    resetAnalysisDisplay(`${file.name} · offline log ready`,true);updateAnalysisControls();toast(`${file.name} loaded · Start Analysis to decode the offline log`);
  }
  async function decodeStagedLog() {
    const file=state.v2.stagedLogFile;if(!file)return;
    state.v2.decoding=true;state.v2.decodeError='';updateAnalysisControls();
    try {
      if(isLocalBridgeHost()&&!await ensureLocalBridgeToken())throw Error(`Cannot reach the local bridge at ${state.v2.bridge.host}. On Windows run StartBridge.cmd, then open http://127.0.0.1:8765; ASC/BLF/MF4 offline decoding needs the bridge software, but not live CAN hardware.`);
      if(!state.v2.bridge.token)throw Error('Bridge token is missing. Open Hardware bridge → Check host and copy the Windows token.');
      const bytes=new Uint8Array(await file.arrayBuffer());let bin='';for(let i=0;i<bytes.length;i+=0x8000)bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
      const result=await request('/api/analyze-log',{filename:file.name,data_b64:btoa(bin),channels:state.channels.map(c=>({index:c.index,network_name:c.networkName,dbc_name:c.dbcName,dbc_text:c.dbcText,voltage_signal:c.voltageSignal,enabled:c.enabled}))});
      if(!Array.isArray(result.frames)||!result.frames.length)throw Error('No CAN frames were decoded from this log');
      state.v2.stagedLogFile=null;state.v2.stagedRows=result.frames;state.v2.decoding=false;analyzeOfflineRows(result.frames,file.name);
    } catch(err) {
      state.v2.decoding=false;state.v2.decodeError=err.message||'Bridge request failed';updateAnalysisControls();
      const bridgeHelp=/load failed|failed to fetch|networkerror|connection refused|cannot reach the local bridge/i.test(state.v2.decodeError)?' On Windows, run StartBridge.cmd and open the dashboard at http://127.0.0.1:8765; if this dashboard is on a Mac, enter the Windows PC host URL and current token in Hardware bridge.':'';
      toast(`Offline log decode failed: ${state.v2.decodeError}.${bridgeHelp} Live CAN hardware is not required.`);
      if(/failed to fetch|load failed|networkerror|401|403|token/i.test(state.v2.decodeError))setTimeout(showHardwareBridge,80);
    }
  }
  function isLocalBridgeHost(){return /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:|\/|$)/i.test(state.v2.bridge.host);}
  async function ensureLocalBridgeToken() {
    if(!isLocalBridgeHost())return !!state.v2.bridge.token;
    try{const local=await request('/api/local-token',null,'GET');state.v2.bridge.token=local.token;try{localStorage.setItem('vdaBridge',JSON.stringify(state.v2.bridge));}catch{}return true;}catch{return false;}
  }
  async function changeAnalysisMode(value) {
    state.v2.modeChoice=value;updateAnalysisControls();
    if(value==='online') {
      await ensureLocalBridgeToken();await pollBridge();
      if(!state.v2.hardwareReady)showHardwareBridge();else toast('Online mode ready · select Start Analysis to begin live acquisition');
    } else toast(state.v2.stagedLogFile||state.v2.stagedRows?.length?'Offline log selected · choose Start Analysis':'Offline mode selected · load a CAN log');
  }
  async function startAnalysis() {
    const hasDbc=state.channels.some(c=>c.enabled&&c.dbcName);
    if(!hasDbc){toast('Assign at least one channel DBC before starting analysis');return;}
    if(state.v2.modeChoice==='offline'){
      if(state.v2.stagedRows?.length){analyzeOfflineRows(state.v2.stagedRows,state.v2.stagedLogName);return;}
      if(state.v2.stagedLogFile){await decodeStagedLog();return;}
      toast('Load a CAN log for Offline analysis');return;
    }
    if(state.v2.hardwareReady){state.v2.liveStartedAt=new Date();state.v2.analysisStarted=true;state.v2.mode='live';$('.live-pill').innerHTML='<span class="pulse"></span>LIVE ANALYSIS';$('.live-pill').classList.remove('disconnected');await pollBridge();updateAnalysisControls();return;}
    toast('Connect the live Windows hardware bridge before starting Online analysis');
  }
  function showDbcAssignments() {
    const active=state.channels.filter(c=>c.enabled);
    const body=`<div class="dbc-assignment-list">${active.map(c=>`<div class="dbc-assignment-row" data-dbc-row="${c.index}"><div><b>${c.name}</b><small>${esc(c.networkName)} · ${c.nodes.length} senders · ${Object.values(c.messages).filter(m=>m.nm).length} NM messages</small></div><div class="dbc-file-name" id="dbcFileName${c.index}">${esc(c.dbcName||'No DBC assigned')}<input data-voltage-signal="${c.index}" list="voltageSignals${c.index}" value="${esc(c.voltageSignal)}" placeholder="Voltage signal · auto" /><datalist id="voltageSignals${c.index}">${c.signals.map(sig=>`<option value="${esc(sig.name)}">`).join('')}</datalist></div><button class="outline-btn" data-dbc-pick="${c.index}">${c.dbcName?'Replace DBC':'Assign DBC'}</button><input class="hidden" type="file" accept=".dbc,.txt" data-dbc-input="${c.index}" /></div>`).join('')}</div><div class="bridge-state"><strong>Automatic extraction:</strong> each DBC’s transmitters are grouped by CAN channel. NM messages are used to infer controller wake/sleep state. Load the log after assigning the DBCs, then use Start Analysis on the dashboard. DBC files stay on this computer.</div><div class="modal-footer"><span class="modal-hint">${active.length} configured CAN channel(s)</span><div class="modal-actions"><button class="primary-btn" data-close>Done</button></div></div>`;
    openModal(`DBC file assignment · ${active.length} channels`,'Assign a separate DBC to each enabled CAN network.',body);
    $('[data-close]',ui.modal).onclick=closeModal;
    $$('[data-dbc-pick]',ui.modal).forEach(btn=>btn.onclick=()=>{ $(`[data-dbc-input="${btn.dataset.dbcPick}"]`,ui.modal).click(); });
    $$('[data-dbc-input]',ui.modal).forEach(input=>input.onchange=async e=>{const f=e.target.files[0];if(!f)return;await assignDbc(Number(input.dataset.dbcInput),f);showDbcAssignments();});$$('[data-voltage-signal]',ui.modal).forEach(input=>input.onchange=async()=>{state.channels[Number(input.dataset.voltageSignal)].voltageSignal=input.value.trim();await pushBridgeConfig();toast('Voltage signal mapping updated')});
  }
  async function assignDbc(index,file) {
    const text=await file.text(), parsed=parseDbcV2(text), c=state.channels[index];
    if(!parsed.nodes.length){toast(`${file.name}: no DBC sender nodes found`);return;}
    c.dbcName=file.name;c.dbcText=text;c.nodes=parsed.nodes;c.messages=parsed.messages;c.signals=parsed.signals;c.voltageSignal=parsed.signals.find(s=>/vbat|vbatt|batt.*volt|volt.*batt|battery.*volt|supply.*volt|system.*volt|vehicle.*volt/i.test(s.name))?.name||'';c.nmConfigured=Object.values(parsed.messages).some(m=>m.nm);c.nmState='unknown';
    resetAnalysisDisplay(`${file.name} assigned · load a trace, then start analysis`,true);
    await pushBridgeConfig(); toast(`${c.name}: ${file.name} · ${c.nodes.length} controllers · ${Object.values(c.messages).filter(m=>m.nm).length} NM messages`);
  }
  async function showChannelConfig() {
    let hardware=[];
    try { hardware=(await request('/api/vector/channels',null,'GET')).channels||[]; } catch {}
    const physicalCount=Math.max(8,hardware.length), selectedCount=state.v2.channelCount;
    const body=`<div class="settings-row channel-count-setting"><span>Number of CAN channels</span><select id="channelCountSelect" class="form-select">${Array.from({length:8},(_,i)=>`<option value="${i+1}" ${i+1===selectedCount?'selected':''}>${i+1} channel${i?'s':''}</option>`).join('')}</select></div><div style="overflow:auto;max-height:490px"><table class="channel-config-table"><thead><tr><th>NETWORK</th><th>NETWORK NAME</th><th>VECTOR PHYSICAL PORT</th><th>NOMINAL RATE</th><th>MODE</th><th>FD DATA RATE</th><th>ON</th></tr></thead><tbody>${state.channels.map(c=>`<tr data-channel-row="${c.index}" style="${c.index<selectedCount?'':'display:none'}"><td>${esc(c.name)}</td><td><input data-network="${c.index}" value="${esc(c.networkName)}" maxlength="24" /></td><td><select data-physical="${c.index}">${Array.from({length:physicalCount},(_,j)=>{const h=hardware[j];const label=h?`${j+1} · ${h.name||'Vector'} · ${h.serial||'unit'} · HW ${Number(h.hw_index)+1} / CH ${Number(h.hw_channel)+1}`:`${j+1} · Vector XL channel ${j+1}`;return `<option value="${j}" ${j===c.physical?'selected':''}>${esc(label)}</option>`}).join('')}</select></td><td><select data-bitrate="${c.index}">${[125000,250000,500000,1000000,2000000].map(n=>`<option value="${n}" ${n===c.bitrate?'selected':''}>${n>=1000000?`${n/1000000} Mbit/s`:`${n/1000} kbit/s`}</option>`).join('')}</select></td><td><select data-mode="${c.index}"><option ${c.mode==='CAN FD'?'selected':''}>CAN FD</option><option ${c.mode==='CAN'?'selected':''}>CAN</option></select></td><td><select data-data-bitrate="${c.index}" ${c.mode==='CAN'?'disabled':''}>${[500000,1000000,2000000,4000000,5000000,8000000].map(n=>`<option value="${n}" ${n===c.dataBitrate?'selected':''}>${n/1000000} Mbit/s</option>`).join('')}</select></td><td><input type="checkbox" data-enabled="${c.index}" ${c.index<selectedCount&&c.enabled?'checked':''} /></td></tr>`).join('')}</tbody></table></div><div class="bridge-state"><strong>Two VN1630/VN1640 units:</strong> select the number of networks used, then assign each to a Vector physical port. Set bitrates and CAN / CAN FD mode to match the vehicle.</div><div class="modal-footer"><span class="modal-hint"><span id="channelCountHint">${selectedCount} active channel slots</span> · ${hardware.length?`${hardware.length} Vector ports detected`:'connect Windows bridge to detect physical ports'}</span><div class="modal-actions"><button class="outline-btn" data-close>Cancel</button><button class="primary-btn" data-save>Save mapping</button></div></div>`;
    openModal('Channel assignment','Map dashboard channels to Vector hardware application channels.',body);
    $('[data-close]',ui.modal).onclick=closeModal;
    $('#channelCountSelect').onchange=()=>{const n=Number($('#channelCountSelect').value);$$('[data-channel-row]',ui.modal).forEach((row,i)=>row.style.display=i<n?'':'none');$$('[data-enabled]',ui.modal).forEach(input=>{if(Number(input.dataset.enabled)<n)input.checked=true;else input.checked=false;});$('#channelCountHint').textContent=`${n} active channel slots`;};
    $$('[data-mode]',ui.modal).forEach(select=>select.onchange=()=>{$(`[data-data-bitrate="${select.dataset.mode}"]`,ui.modal).disabled=select.value==='CAN'});
    $('[data-save]',ui.modal).onclick=async()=>{const count=Number($('#channelCountSelect').value),selected=state.channels.filter(c=>c.index<count&&$(`[data-enabled="${c.index}"]`,ui.modal).checked).map(c=>Number($(`[data-physical="${c.index}"]`,ui.modal).value));if(new Set(selected).size!==selected.length){toast('Each enabled CAN network needs a different Vector physical port');return;}state.v2.channelCount=count;state.channels.forEach(c=>{c.networkName=$(`[data-network="${c.index}"]`,ui.modal).value.trim()||`CAN network ${c.index+1}`;c.physical=Number($(`[data-physical="${c.index}"]`,ui.modal).value);c.bitrate=Number($(`[data-bitrate="${c.index}"]`,ui.modal).value);c.mode=$(`[data-mode="${c.index}"]`,ui.modal).value;c.dataBitrate=Number($(`[data-data-bitrate="${c.index}"]`,ui.modal).value);c.enabled=c.index<count&&$(`[data-enabled="${c.index}"]`,ui.modal).checked});try{localStorage.setItem('vdaSettingsV25',JSON.stringify({channelCount:count,limits:state.v2.limits,profile:state.v2.profile}));}catch{}state.v2.selectedChannel=Math.min(state.v2.selectedChannel,count-1);closeModal();resetAnalysisDisplay(`${count} CAN channels configured · load DBCs and trace`,true);$('#channelCountMeta').textContent=`${count} configured channel${count===1?'':'s'} · no data`;$('#busStatsSubtitle').textContent=`No analyzed capture · ${count} channel${count===1?'':'s'}`;$('#canStatusValue').textContent='Not connected';await pushBridgeConfig();toast(`${count} CAN channel assignments saved`)};
  }
  async function request(path,body,method=body?'POST':'GET') {
    const rawHost=state.v2.bridge.host.trim().replace(/\/$/,''),base=/^https?:\/\//i.test(rawHost)?rawHost:`http://${rawHost}`;const headers={'Content-Type':'application/json'};if(state.v2.bridge.token)headers.Authorization=`Bearer ${state.v2.bridge.token}`;
    const send=()=>fetch(`${base}${path}`,{method,headers,body:body?JSON.stringify(body):undefined,mode:'cors'});
    let response=await send(),result=await response.json().catch(()=>({}));
    if(response.status===401&&path!=='/api/local-token'&&isLocalBridgeHost()){
      const tokenResponse=await fetch(`${base}/api/local-token`,{method:'GET',headers:{'Content-Type':'application/json'},mode:'cors'}),tokenBody=await tokenResponse.json().catch(()=>({}));
      if(tokenResponse.ok&&tokenBody.token){state.v2.bridge.token=tokenBody.token;headers.Authorization=`Bearer ${tokenBody.token}`;try{localStorage.setItem('vdaBridge',JSON.stringify(state.v2.bridge));}catch{}response=await send();result=await response.json().catch(()=>({}));}
    }
    if(!response.ok)throw Error(result.error||`${response.status} ${response.statusText}`);return result;
  }
  async function pushBridgeConfig() {
    if(!state.v2.bridge.host)return;
    try{await request('/api/config',{vector_app_name:state.v2.bridge.vectorApp,timeout_ms:state.v2.timeoutMs,channels:state.channels.map(c=>({index:c.index,name:c.name,network_name:c.networkName,physical:c.physical,bitrate:c.bitrate,data_bitrate:c.dataBitrate,fd:c.mode==='CAN FD',enabled:c.enabled,dbc_name:c.dbcName,dbc_text:c.dbcText,voltage_signal:c.voltageSignal}))})}catch{}
  }
  function showHardwareBridge() {
    const b=state.v2.bridge;
    const body=`<div class="bridge-form"><label>Windows CANoe host URL<input id="bridgeHost" placeholder="http://192.168.1.20:8765" value="${esc(b.host)}" /></label><label>Pairing token<input id="bridgeToken" type="password" placeholder="Token from Windows bridge console" value="${esc(b.token)}" /></label><label>Vector application name<input id="vectorApp" value="${esc(b.vectorApp)}" /></label><label>Fluke 289 serial port<input id="flukePort" placeholder="COM6 (Windows)" /><button class="outline-btn" id="listPorts" type="button">Find serial ports</button></label><label class="wide-field">CANoe configuration path (optional)<input id="canoeConfig" placeholder="C:\\Program Files\\...\\vehicle.cfg" /></label></div><div class="bridge-state" id="bridgeState"><strong>Offline BLF/ASC/MF4 decode:</strong> requires the bridge software but not Vector/CANoe live hardware. On Windows, run <b>StartBridge.cmd</b> and open <b>http://127.0.0.1:8765</b> so the dashboard and decoder use the same host. For a Mac client, use the Windows PC’s LAN address and its current pairing token.</div><div class="bridge-state bridge-controls"><button class="outline-btn" id="canoeStart">Start CANoe measurement</button><button class="outline-btn" id="canoeStop">Stop CANoe measurement</button><span>Measurement control is separate from the passive, listen-only CAN receiver.</span></div><div class="modal-footer"><span class="modal-hint">CAN RX is listen-only · CANoe control is separate</span><div class="modal-actions"><button class="outline-btn" data-close>Cancel</button><button class="outline-btn" id="probeBridge">Check host</button><button class="primary-btn" id="connectHardware">Connect hardware</button></div></div>`;
    openModal('Hardware bridge','Vector VN1630/VN1640 + CANoe COM + Fluke 289 USB interface.',body);
    $('[data-close]',ui.modal).onclick=closeModal;
    $('#listPorts').onclick=async()=>{try{const r=await request('/api/ports');const ports=r.ports||[];$('#bridgeState').innerHTML=`<strong>Windows serial ports:</strong> ${ports.length?ports.map(p=>`${esc(p.device)} · ${esc(p.description||'')}`).join('<br>'):'No serial ports found'}<br>Enter the Fluke IR-USB COM port above.`}catch(err){$('#bridgeState').innerHTML=`<strong>Could not list ports:</strong> ${esc(err.message)}`}};
    $('#probeBridge').onclick=async()=>{state.v2.bridge.host=$('#bridgeHost').value.trim().replace(/\/$/,'');const out=$('#bridgeState');try{const r=await request('/api/health',null,'GET');out.innerHTML=`<strong>Bridge found:</strong> ${esc(r.host_name||'Windows')} · CANoe ${esc(r.canoe_version||'not attached')} · ${Number(r.vector_channels)||0} Vector channel(s) · Fluke ${r.fluke_connected?'connected':'not connected'}.`;if(isLocalBridgeHost()||!state.v2.bridge.token){try{const t=await request('/api/local-token',null,'GET');state.v2.bridge.token=t.token;$('#bridgeToken').value=t.token;$('#bridgeToken').type='text';try{localStorage.setItem('vdaBridge',JSON.stringify(state.v2.bridge));}catch{}out.innerHTML+='<br>Current local pairing token loaded.'}catch{if(!state.v2.bridge.token)out.innerHTML+='<br>For a remote Windows host, paste the current pairing token printed by StartBridge.cmd.'}}}catch(err){out.innerHTML=`<strong>Bridge not reachable:</strong> ${esc(err.message)}. Start the Windows bridge and check the host URL and private-network firewall.`}};
    $('#connectHardware').onclick=async()=>{state.v2.bridge.host=$('#bridgeHost').value.trim().replace(/\/$/,'');state.v2.bridge.token=$('#bridgeToken').value.trim();state.v2.bridge.vectorApp=$('#vectorApp').value.trim()||'VDA_DarkCurrent';try{localStorage.setItem('vdaBridge',JSON.stringify(state.v2.bridge))}catch{}await pushBridgeConfig();const out=$('#bridgeState');out.innerHTML='<strong>Connecting…</strong> Checking CANoe, Vector channels and Fluke serial port.';try{const result=await request('/api/connect',{canoe_config:$('#canoeConfig').value.trim(),fluke_port:$('#flukePort').value.trim(),vector_app_name:state.v2.bridge.vectorApp,channels:state.channels.map(c=>({index:c.index,name:c.name,network_name:c.networkName,physical:c.physical,bitrate:c.bitrate,data_bitrate:c.dataBitrate,fd:c.mode==='CAN FD',enabled:c.enabled,dbc_name:c.dbcName,dbc_text:c.dbcText,voltage_signal:c.voltageSignal}))});out.innerHTML=`<strong>Connection results:</strong> CANoe ${esc(result.canoe_version||'not attached')}, Vector ${result.vector_connected?'receiver active':'not active'}, Fluke ${result.fluke_connected?'289 connected':'not connected'}.${result.errors?.length?`<br>${result.errors.map(esc).join('<br>')}`:''}`;state.v2.hardwareReady=!!result.vector_connected;if(state.v2.hardwareReady){$('.live-pill').innerHTML='<span class="pulse"></span>HARDWARE READY';$('.live-pill').classList.remove('disconnected');$('.live-pill').style.background='#17362e';}else{$('.live-pill').innerHTML='<span class="pulse"></span>NOT CONNECTED';$('.live-pill').classList.add('disconnected');$('.live-pill').style.background='';}updateAnalysisControls();await pollBridge();toast('Hardware bridge checked · Start Analysis when ready');}catch(err){state.v2.hardwareReady=false;out.innerHTML=`<strong>Connection incomplete:</strong> ${esc(err.message)}. Check the Windows host status and device mappings.`;updateAnalysisControls()}};
    $('#canoeStart').onclick=async()=>{try{await request('/api/start',{});toast('CANoe measurement started');await pollBridge()}catch(err){toast(`CANoe start failed: ${err.message}`)}};
    $('#canoeStop').onclick=async()=>{try{await request('/api/stop',{});toast('CANoe measurement stopped');await pollBridge()}catch(err){toast(`CANoe stop failed: ${err.message}`)}};
  }
  async function pollBridge() {
    if(!state.v2.bridge.host||!state.v2.bridge.token||state.v2.polling)return;
    state.v2.polling=true;
    try {
      const s=await request('/api/state');
      state.v2.hardwareReady=!!s.vector?.connected;
      if(state.v2.mode==='offline'){updateAnalysisControls();return;}
      if(!state.v2.analysisStarted){
        if(state.v2.hardwareReady){$('.live-pill').innerHTML='<span class="pulse"></span>HARDWARE READY';$('.live-pill').classList.remove('disconnected');$('.live-pill').style.background='#17362e';$('#canStatusValue').textContent=`${s.online_channels??0} / ${state.channels.filter(c=>c.enabled).length} ready`;$('#canStatusSubline').textContent=s.canoe?.connected?`CANoe ${s.canoe.version||'connected'} · Start Analysis to inspect frames`:'Bridge ready · Start Analysis to inspect frames';}
        else{$('.live-pill').innerHTML='<span class="pulse"></span>NOT CONNECTED';$('.live-pill').classList.add('disconnected');$('.live-pill').style.background='';$('#canStatusValue').textContent='Not connected';$('#canStatusSubline').textContent='No CANoe bridge or live device';}
        updateAnalysisControls();return;
      }
      if(state.v2.mode!=='live')return;
      if(s.channels){
        s.channels.forEach(x=>{const c=state.channels[x.index];if(!c)return;if(Number.isFinite(x.load_pct))c.loadPct=x.load_pct;if(Number.isFinite(x.frames_per_second))c.fps=x.frames_per_second;if(Number.isFinite(x.rx_total))c.rxTotal=x.rx_total;if(x.nm_state)c.nmState=x.nm_state;if(Array.isArray(x.active_controllers))c.activeControllers=x.active_controllers;if(Number.isFinite(x.voltage_v))c.voltageV=x.voltage_v;if(Array.isArray(x.current_signals))c.currentSignals=x.current_signals.map(q=>({channel:x.index,...q}));});
        state.v2.currentSignals=s.channels.flatMap(x=>(x.current_signals||[]).map(q=>({channel:x.index,...q}))).filter(q=>Number.isFinite(Number(q.value)));
        const volts=s.channels.filter(c=>Number.isFinite(c.voltage_v)).sort((a,b)=>(a.last_rx_age_s??Infinity)-(b.last_rx_age_s??Infinity));
        if(volts.length){$('#voltageValue').textContent=volts[0].voltage_v.toFixed(2);$('#voltageUnit').textContent='V';$('#voltageSource').textContent=`Live CAN signal · ${volts[0].network_name||volts[0].name}`;const l=state.v2.limits,v=volts[0].voltage_v,ok=v>=l.voltageMin&&v<=l.voltageMax;$('#voltageRange').textContent=ok?'Within configured range':`Outside ${l.voltageMin}–${l.voltageMax} V`;$('#voltageRange').className=ok?'change':'change warn';}else{$('#voltageValue').textContent='Not connected';$('#voltageUnit').textContent='';$('#voltageSource').textContent='No mapped CAN voltage signal';}
        if(Number.isFinite(s.current_ma)){$('#currentValue').textContent=s.current_ma.toFixed(1);$('#currentUnit').textContent='mA';$('#currentSource').textContent='Live Fluke 289 · IR-USB';}
        else{const reading=[...state.v2.currentSignals].reverse().find(q=>['a','amp','amps','ampere','amperes','ma','milliamp','milliamps','milliamperes'].includes(String(q.unit||'').trim().toLowerCase()))||[...state.v2.currentSignals].reverse()[0];if(reading){const unit=String(reading.unit||'').trim().toLowerCase(),hasAmpUnit=['a','amp','amps','ampere','amperes','ma','milliamp','milliamps','milliamperes'].includes(unit),ma=['a','amp','amps','ampere','amperes'].includes(unit)?Number(reading.value)*1000:Number(reading.value);$('#currentValue').textContent=hasAmpUnit?ma.toFixed(1):Number(reading.value).toFixed(1);$('#currentUnit').textContent=hasAmpUnit?'mA':(reading.unit||'raw');$('#currentSource').textContent=`CAN signal · ${state.channels[reading.channel]?.name||''} / ${reading.name}`;}else{$('#currentValue').textContent='Not connected';$('#currentUnit').textContent='';$('#currentSource').textContent=s.fluke?.error||'No Fluke or CAN current signal';}}
        $('#canStatusValue').textContent=`${s.online_channels??0} / ${state.channels.filter(c=>c.enabled).length} online`;
        $('#canStatusSubline').textContent=s.canoe?.connected?`CANoe ${s.canoe.version||'connected'} · Vector RX ${s.vector?.connected?'active':'idle'}`:'Hardware bridge disconnected';
        if(s.vector?.connected){const loads=state.channels.filter(c=>c.enabled&&Number.isFinite(c.loadPct)).map(c=>c.loadPct);$('#totalLoad').textContent=loads.length?(loads.reduce((a,b)=>a+b,0)/loads.length).toFixed(1):'—';$('.metric .metric-foot span', $('#totalLoad').closest('.metric')).textContent=loads.length?'Estimated · passive CAN RX':'Bus load unavailable';}
        if(s.vector?.connected||s.fluke?.connected)updateMeasurementNotes('live',state.v2.rows);
        renderSleepAnalysis();renderBusStats();
      }
    }
    catch(err){state.v2.hardwareReady=false;if(state.v2.analysisStarted&&state.v2.mode==='live'){resetAnalysisDisplay('Hardware bridge disconnected · reconnect and start analysis');$('.live-pill').innerHTML='<span class="pulse"></span>NOT CONNECTED';$('.live-pill').classList.add('disconnected');$('.live-pill').style.background='';}else updateAnalysisControls();}
    finally{state.v2.polling=false;}
  }
  async function importLog(file) {
    if(!file)return;
    const ext=file.name.split('.').pop().toLowerCase();
    if(ext==='csv') { try{const rows=parseCsvV2(await file.text());if(!rows.length){toast('CSV needs a channel and CAN ID column');return;}stageOfflineRows(rows,file.name);}catch(err){toast(`Could not read CSV: ${err.message}`)}return; }
    if(['blf','asc','mf4'].includes(ext)){stageOfflineFile(file);return;}
    toast('Choose a CANoe CSV, ASC, BLF or MF4 log file');
  }
  function showTimeoutSetting() {
    openModal('NM sleep timeout','A node is marked awake when its DBC-mapped NM message appears within this window.',`<div class="settings-row"><span>NM timeout</span><select id="nmTimeout" class="form-select"><option value="2000">2 seconds</option><option value="5000">5 seconds</option><option value="10000">10 seconds</option><option value="30000">30 seconds</option></select></div><div class="bridge-state">The timeout uses CANoe timestamps for live reception and the capture timestamps for offline logs. Nodes without an NM-named message in their channel DBC are reported as “NM not mapped.”</div><div class="modal-footer"><span class="modal-hint">Default: 5 seconds</span><div class="modal-actions"><button class="outline-btn" data-close>Cancel</button><button class="primary-btn" data-save>Apply</button></div></div>`);
    $('#nmTimeout').value=String(state.v2.timeoutMs);$('[data-close]',ui.modal).onclick=closeModal;$('[data-save]',ui.modal).onclick=()=>{state.v2.timeoutMs=Number($('#nmTimeout').value);$('#viewAllControllers').textContent=`NM timeout · ${state.v2.timeoutMs/1000}s`;closeModal();analyzeRows(state.v2.rows,state.v2.mode);toast(`NM timeout set to ${state.v2.timeoutMs/1000} s`)};
  }
  function showMeasurementLimits() {
    const l=state.v2.limits;
    const row=(id,label,value,step,min)=>`<label class="limit-field"><span>${label}</span><input id="${id}" type="number" step="${step}" min="${min}" value="${value}" /></label>`;
    const body=`<div class="limits-grid">${row('limitCurrent','Sleep current target (mA)',l.sleepCurrentMa,'0.1','0')}${row('limitVmin','Supply voltage minimum (V)',l.voltageMin,'0.1','0')}${row('limitVmax','Supply voltage maximum (V)',l.voltageMax,'0.1','0')}${row('limitQuiet','Quiet window (minutes)',l.quietWindowMin,'1','1')}${row('limitNm','NM timeout (seconds)',state.v2.timeoutMs/1000,'1','1')}</div><div class="bridge-state">These thresholds drive the current and voltage assessment labels. NM timeout controls whether recent NM frames are treated as awake.</div><div class="modal-footer"><span class="modal-hint">Editable for this vehicle profile</span><div class="modal-actions"><button class="outline-btn" data-close>Cancel</button><button class="primary-btn" data-save>Save limits</button></div></div>`;
    openModal('Measurement limits','Set the thresholds used by the analysis and report.',body);
    $('[data-close]',ui.modal).onclick=closeModal;
    $('[data-save]',ui.modal).onclick=()=>{const next={sleepCurrentMa:Number($('#limitCurrent').value),voltageMin:Number($('#limitVmin').value),voltageMax:Number($('#limitVmax').value),quietWindowMin:Number($('#limitQuiet').value)},timeout=Number($('#limitNm').value);if(Object.values(next).some(v=>!Number.isFinite(v)||v<0)||next.voltageMin>=next.voltageMax||next.quietWindowMin<1||!Number.isFinite(timeout)||timeout<1){toast('Enter valid limits; voltage minimum must be below maximum');return;}state.v2.limits=next;state.v2.timeoutMs=timeout*1000;$('#viewAllControllers').textContent=`NM timeout · ${timeout}s`;$('#currentTarget').textContent=`Sleep target < ${next.sleepCurrentMa} mA`;$('#voltageRange').textContent=`Range ${next.voltageMin}–${next.voltageMax} V`;$('#voltageRange').className='change';try{localStorage.setItem('vdaSettingsV25',JSON.stringify({channelCount:state.v2.channelCount,limits:next,profile:state.v2.profile}));}catch{}closeModal();if(state.v2.analysisStarted){if(state.v2.mode==='offline')analyzeRows(state.v2.rows,'offline');updateMeasurementNotes(state.v2.mode,state.v2.rows);}toast('Measurement limits saved');};
  }
  function showVehicleProfile() {
    const p=state.v2.profile;
    const body=`<div class="profile-form"><label>Profile name<input id="profileEditName" value="${esc(p.name)}" /></label><label>Vehicle / platform<input id="profileEditPlatform" value="${esc(p.platform)}" /></label><label>Network architecture<input id="profileEditArchitecture" value="${esc(p.architecture)}" /></label><label>Battery type<input id="profileEditBattery" value="${esc(p.batteryType)}" /></label></div><div class="modal-footer"><span class="modal-hint">Profile fields can be edited at any time</span><div class="modal-actions"><button class="outline-btn" data-close>Cancel</button><button class="primary-btn" data-save>Save profile</button></div></div>`;
    openModal('Vehicle profile','Edit the vehicle context shown in dashboards and reports.',body);
    $('[data-close]',ui.modal).onclick=closeModal;
    $('[data-save]',ui.modal).onclick=()=>{const name=$('#profileEditName').value.trim(),platform=$('#profileEditPlatform').value.trim(),architecture=$('#profileEditArchitecture').value.trim(),batteryType=$('#profileEditBattery').value.trim();if(!name){toast('Profile name is required');return;}state.v2.profile={name,platform,architecture,batteryType};state.vehicle=name;$('#vehicleBtn span:nth-child(2)').textContent=name;$('#vehicleCrumb').textContent=name;$('#profileName').textContent=name;try{localStorage.setItem('vdaSettingsV25',JSON.stringify({channelCount:state.v2.channelCount,limits:state.v2.limits,profile:state.v2.profile}));}catch{}closeModal();updateSessionLabel();toast('Vehicle profile saved');};
  }
  function actionV2(name) {
    if(name==='Save session'){saveSessionLocal();return true;}
    if(name==='Save session as…'){downloadSession();return true;}
    if(name==='Open session…'){closeMenu();ui.session.click();return true;}
    if(name==='Recent sessions'){openRecentSession();return true;}
    if(name==='Export summary…'){window.exportExcel();return true;}
    if(name==='DBC file assignment'){showDbcAssignments();return true;}
    if(name==='Channel assignment'){showChannelConfig();return true;}
    if(name==='Import trace / data…'||name==='Logging'){closeMenu();$('#logInputV2').click();return true;}
    if(name==='Measurement limits'){showMeasurementLimits();return true;}
    if(name==='Dark current analysis'){$('#sleepNetworkList').scrollIntoView({behavior:'smooth',block:'center'});return true;}
    if(name==='Live current & voltage'){showHardwareBridge();return true;}
    if(name==='CAN bus statistics'){$('#busList').scrollIntoView({behavior:'smooth',block:'center'});return true;}
    if(name==='Export report as Excel'){window.exportExcel();return true;}
    if(name==='Export report as PowerPoint'){window.exportPpt();return true;}
    return false;
  }
  // Replace the V1 single-network interactions with V2 channel-aware controls.
  $('#vehicleBtn').onclick=showVehicleProfile;
  $('#sessionBtn').onclick=showSessionDetails;
  $('#startAnalysisBtn').onclick=startAnalysis;
  $('#analysisModeSelect').onchange=e=>changeAnalysisMode(e.target.value);
  $('#connectBtn').onclick=showHardwareBridge;
  $('#viewAllControllers').onclick=showTimeoutSetting;
  $('#controllerChannelSelect').onchange=e=>selectChannel(Number(e.target.value));
  $('#busViewBtn').onclick=()=>{state.v2.busView=state.v2.busView==='frames'?'load':'frames';renderBusStats();$('#busViewBtn').textContent=state.v2.busView==='frames'?'Bus load⌄':'Frames/s⌄';};
  $('#logInputV2').onchange=e=>{const f=e.target.files[0];if(f)importLog(f);e.target.value='';};
  $('#exportQuick').onclick=()=>window.exportExcel();
  $('#vehicleBtn span:nth-child(2)').textContent=state.v2.profile.name;$('#vehicleCrumb').textContent=state.v2.profile.name;$('#profileName').textContent=state.v2.profile.name;
  $('#currentTarget').textContent=`Sleep target < ${state.v2.limits.sleepCurrentMa} mA`;
  $('#viewAllControllers').textContent=`NM timeout · ${state.v2.timeoutMs/1000}s`;
  $('#channelCountMeta').textContent=`${state.v2.channelCount} channel slots · no data`;
  $('#busStatsSubtitle').textContent=`No analyzed capture · ${state.v2.channelCount} channel${state.v2.channelCount===1?'':'s'}`;
  $('#channelRangeTag').textContent=`01–${String(state.v2.channelCount).padStart(2,'0')}`;
  function sessionPayload(){
    return {version:'2.5',savedAt:new Date().toISOString(),vehicle:state.vehicle||'Vehicle session',profile:state.v2.profile,channelCount:state.v2.channelCount,limits:state.v2.limits,traceName:state.traceName||'',timeoutMs:state.v2.timeoutMs,channels:state.channels.map(c=>({index:c.index,name:c.name,networkName:c.networkName,physical:c.physical,bitrate:c.bitrate,dataBitrate:c.dataBitrate,mode:c.mode,enabled:c.enabled,dbcName:c.dbcName,dbcText:c.dbcText,voltageSignal:c.voltageSignal})),currentSignals:state.v2.currentSignals};
  }
  function restoreSession(s){
    if(!s||!Array.isArray(s.channels))throw Error('This is not a Vehicle Dark Current Analysis session');
    state.vehicle=s.vehicle||state.vehicle;
    state.v2.profile=Object.assign(state.v2.profile,s.profile||{name:state.vehicle});
    if(s.limits)Object.assign(state.v2.limits,s.limits);
    state.v2.channelCount=Math.max(1,Math.min(8,Number(s.channelCount)||s.channels.filter(c=>c.enabled!==false).length||8));
    state.v2.timeoutMs=Number(s.timeoutMs)||5000;state.v2.mode='idle';state.v2.modeChoice='offline';$('#analysisModeSelect').value='offline';state.v2.analysisStarted=false;state.v2.rows=[];state.v2.stagedRows=null;state.v2.stagedLogFile=null;state.v2.stagedLogName='';state.v2.currentSignals=[];
    for(const c of state.channels){c.enabled=c.index<state.v2.channelCount;c.nmState='unknown';c.activeControllers=[];c.loadPct=null;c.fps=0;c.rxTotal=0;}
    for(const saved of s.channels){const c=state.channels[Number(saved.index)];if(!c)continue;Object.assign(c,{name:saved.name||c.name,networkName:saved.networkName||c.networkName,physical:Number(saved.physical??c.physical),bitrate:Number(saved.bitrate)||c.bitrate,dataBitrate:Number(saved.dataBitrate)||c.dataBitrate,mode:saved.mode||c.mode,enabled:saved.enabled!==false&&c.index<state.v2.channelCount,dbcName:saved.dbcName||'',dbcText:saved.dbcText||'',voltageSignal:saved.voltageSignal||'',nodes:[],messages:{},signals:[],nmConfigured:false,nmState:'unknown',activeControllers:[],loadPct:null,fps:0,rxTotal:0});if(c.dbcText){const parsed=parseDbcV2(c.dbcText);c.nodes=parsed.nodes;c.messages=parsed.messages;c.signals=parsed.signals;c.nmConfigured=Object.values(c.messages).some(m=>m.nm);}}
    state.traceName='';$('#totalLoad').textContent='—';$('#voltageValue').textContent='Not connected';$('#voltageUnit').textContent='';$('#currentValue').textContent='Not connected';$('#currentUnit').textContent='';$('#canStatusValue').textContent='Not connected';$('#vehicleBtn span:nth-child(2)').textContent=state.v2.profile.name;$('#vehicleCrumb').textContent=state.v2.profile.name;$('#profileName').textContent=state.v2.profile.name;$('#channelCountMeta').textContent=`${state.v2.channelCount} channel slots · no data`;$('#channelRangeTag').textContent=`01–${String(state.v2.channelCount).padStart(2,'0')}`;$('#busStatsSubtitle').textContent=`No analyzed capture · ${state.v2.channelCount} channels`;$('#viewAllControllers').textContent=`NM timeout · ${state.v2.timeoutMs/1000}s`;renderSleepAnalysis();renderBusStats();updateAnalysisControls();toast('V2.5 session opened · analysis required');
  }
  function downloadSession(){const blob=new Blob([JSON.stringify(sessionPayload(),null,2)],{type:'application/json'}),a=document.createElement('a'),url=URL.createObjectURL(blob);a.href=url;a.download='vehicle-dark-current-session-v2.5.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1200);}
  function saveSessionLocal(){try{const s=sessionPayload();localStorage.setItem('vdaSessionV2',JSON.stringify(s));toast('V2.5 session saved on this device');}catch{downloadSession();toast('Local save unavailable · session downloaded as JSON');}}
  function openRecentSession(){try{const s=JSON.parse(localStorage.getItem('vdaSessionV2')||'null');if(!s){toast('No recent V2.5 session saved on this device');return;}restoreSession(s);}catch{toast('Could not open the recent V2 session');}}
  ui.session.addEventListener('change',async e=>{const f=e.target.files?.[0];if(!f)return;try{restoreSession(JSON.parse(await f.text()));}catch(err){toast(err.message||'Could not read V2 session');}e.target.value='';});
  function reportData(){
    const activeChannels=state.channels.filter(c=>c.enabled), voltage=$('#voltageValue').textContent, current=$('#currentValue').textContent, load=$('#totalLoad').textContent;
    const awake=activeChannels.flatMap(c=>c.activeControllers.map(n=>`${c.name} · ${n.name} · ${n.message} (ID 0x${Number(n.id).toString(16).toUpperCase()})`));
    const sleepStateConfirmed=activeChannels.length>0&&activeChannels.every(c=>c.nmConfigured&&c.nmState!=='unknown');
    return {vehicle:state.vehicle,platform:state.v2.profile.platform,architecture:state.v2.profile.architecture,batteryType:state.v2.profile.batteryType,trace:state.traceName||'Live acquisition',timestamp:new Date().toLocaleString(),load:load==='—'?'Not available':`${load}%`,loadSource:state.v2.mode==='live'?'Estimated · passive RX':state.v2.mode==='offline'?'Offline trace · frames/s':'No analyzed capture',voltage:voltage==='Not connected'?'Not connected':`${voltage} ${$('#voltageUnit').textContent}`,voltageSource:$('#voltageSource').textContent,current:current==='Not connected'?'Not connected':`${current} ${$('#currentUnit').textContent}`,currentSource:$('#currentSource').textContent,status:$('#canStatusValue').textContent,awakeCount:sleepStateConfirmed?awake.length:'Not confirmed',channelCount:activeChannels.length,sleepTarget:state.v2.limits.sleepCurrentMa,voltageLimits:`${state.v2.limits.voltageMin}–${state.v2.limits.voltageMax} V`,nmTimeout:state.v2.timeoutMs/1000,awake,channels:activeChannels.map(c=>({name:c.name,network:c.networkName,status:c.nmState,dbc:c.dbcName,controllerCount:c.nodes.length,fps:c.fps,loadPct:c.loadPct,loadLabel:Number.isFinite(c.loadPct)?`${c.loadPct.toFixed(1)}%`:state.v2.mode==='offline'?`${c.fps.toFixed(1)} /s`:'—',activeControllers:c.activeControllers.map(n=>`${n.name} · ${n.message} · 0x${Number(n.id).toString(16).toUpperCase()}`),controllerSummary:c.nmState==='sleep'?`${c.nodes.length} DBC controller(s) quiet`:c.nmState==='awake'?`${c.activeControllers.length} NM sender(s) active`:'No confirmed NM state'})),currentSignals:state.v2.currentSignals.map(s=>({channel:state.channels[s.channel]?.name||`CAN ${s.channel+1}`,name:s.name,value:Number(s.value),unit:s.unit||'unit not set'}))};
  }
  function requireAnalyzedReport(){if(!state.v2.analysisStarted){toast('Start the analysis before exporting a report');return false;}return true;}
  window.exportExcel=()=>{if(requireAnalyzedReport())window.ExcelExport.download(reportData());};
  window.exportPpt=()=>{if(requireAnalyzedReport())window.PptxExport.download(reportData());};
  ui.menu.addEventListener('click',e=>{const b=e.target.closest('[data-action]');if(!b)return;if(actionV2(b.dataset.action)){e.stopImmediatePropagation();e.preventDefault();closeMenu()}},true);
  renderSleepAnalysis(); renderBusStats(); updateAnalysisControls();
  window.setInterval(pollBridge,1000);
})();
