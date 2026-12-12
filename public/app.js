const MAX_LOG_BUFFER = 500;

const state = {
  logs: [],
  totalSeenLogs: 0,
  tempSeries: [],
  voltSeries: [],
  hrSeries: [],
  anomalies: [],
  simTimer: null,
  simTick: 0,
  serialPort: null,
  serialReader: null,
  lastReportMd: '',
  lastRegression: null,
  pendingWaiter: null,
};

const els = {
  connDot: document.getElementById('connDot'),
  baudRate: document.getElementById('baudRate'),
  btnConnectSerial: document.getElementById('btnConnectSerial'),
  btnToggleSim: document.getElementById('btnToggleSim'),
  btnLoadSample: document.getElementById('btnLoadSample'),
  fileInput: document.getElementById('fileInput'),
  btnSettings: document.getElementById('btnSettings'),
  chkSimFault: document.getElementById('chkSimFault'),
  btnRunRegression: document.getElementById('btnRunRegression'),
  regPassRate: document.getElementById('regPassRate'),
  regP95: document.getElementById('regP95'),
  regStatus: document.getElementById('regStatus'),
  regList: document.getElementById('regList'),
  btnInjectFault: document.getElementById('btnInjectFault'),
  btnClearLog: document.getElementById('btnClearLog'),
  cmdInput: document.getElementById('cmdInput'),
  btnSendCmd: document.getElementById('btnSendCmd'),
  logViewer: document.getElementById('logViewer'),
  waveCanvas: document.getElementById('waveCanvas'),
  kpiLines: document.getElementById('kpiLines'),
  kpiAnomalies: document.getElementById('kpiAnomalies'),
  kpiTemp: document.getElementById('kpiTemp'),
  kpiVolt: document.getElementById('kpiVolt'),
  kpiHr: document.getElementById('kpiHr'),
  preStatusPill: document.getElementById('preStatusPill'),
  anomalyList: document.getElementById('anomalyList'),
  deviceName: document.getElementById('deviceName'),
  reportModeTag: document.getElementById('reportModeTag'),
  btnAnalyze: document.getElementById('btnAnalyze'),
  btnCopyReport: document.getElementById('btnCopyReport'),
  btnExportMd: document.getElementById('btnExportMd'),
  reportOutput: document.getElementById('reportOutput'),
  settingsModal: document.getElementById('settingsModal'),
  cfgBaseUrl: document.getElementById('cfgBaseUrl'),
  cfgModel: document.getElementById('cfgModel'),
  cfgApiKey: document.getElementById('cfgApiKey'),
  btnCancelCfg: document.getElementById('btnCancelCfg'),
  btnSaveCfg: document.getElementById('btnSaveCfg'),
};

function nowStamp() {
  const d = new Date();
  return d.toTimeString().split(' ')[0] + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function classifyLine(line) {
  if (/\[ERR\]|brownout|reset|hardfault|fail|nack/i.test(line)) return 'err';
  if (/\[WARN\]|timeout|retry/i.test(line)) return 'warn';
  if (/\[TX\]/i.test(line)) return 'tx';
  if (/\[INFO\]/i.test(line)) return 'info';
  return 'data';
}

function appendLog(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  state.totalSeenLogs += 1;
  state.logs.push(trimmed);
  if (state.logs.length > MAX_LOG_BUFFER) {
    state.logs.shift();
  }

  const div = document.createElement('div');
  div.className = `log-line ${classifyLine(trimmed)}`;
  div.textContent = trimmed;
  els.logViewer.appendChild(div);
  if (els.logViewer.children.length > MAX_LOG_BUFFER) {
    els.logViewer.removeChild(els.logViewer.firstChild);
  }
  els.logViewer.scrollTop = els.logViewer.scrollHeight;

  parseTelemetry(trimmed);
  detectLiveAnomaly(trimmed, state.totalSeenLogs);
  updateKpis();
  drawWaveforms();

  if (state.pendingWaiter) {
    state.pendingWaiter(trimmed);
  }
}

function parseTelemetry(line) {
  const tMatch = line.match(/temp[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
  const vMatch = line.match(/(?:vcc|volt|vbat)[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
  const hMatch = line.match(/hr[:=]\s*(\d+(?:\.\d+)?)/i);
  const sMatch = line.match(/spo2[:=]\s*(\d+(?:\.\d+)?)/i);
  if (tMatch) {
    const val = parseFloat(tMatch[1]);
    state.tempSeries.push(val);
    if (state.tempSeries.length > 60) state.tempSeries.shift();
    els.kpiTemp.textContent = `${val.toFixed(1)} °C`;
  }
  if (vMatch) {
    const val = parseFloat(vMatch[1]);
    state.voltSeries.push(val);
    if (state.voltSeries.length > 60) state.voltSeries.shift();
    els.kpiVolt.textContent = `${val.toFixed(2)} V`;
    els.kpiVolt.classList.toggle('danger', val < 3.0);
  }
  if (hMatch || sMatch) {
    if (hMatch) {
      const hr = parseFloat(hMatch[1]);
      state.hrSeries.push(hr);
      if (state.hrSeries.length > 60) state.hrSeries.shift();
    }
    const hrTxt = hMatch ? `${Math.round(parseFloat(hMatch[1]))}` : '--';
    const spTxt = sMatch ? `${Math.round(parseFloat(sMatch[1]))}%` : '--%';
    els.kpiHr.textContent = `${hrTxt} / ${spTxt}`;
  }
}

function detectLiveAnomaly(line, lineNo) {
  const rules = [
    { re: /I2C.*(timeout|nack|err|fail)/i, title: 'I2C 通信超时/NACK', high: true, tip: '建议检查 SDA/SCL 上拉电阻及多外设地址冲突' },
    { re: /UART.*(frame|overrun|err)|[\uFFFD]{3,}/i, title: '疑似波特率选错/帧错误', high: true, tip: '请核对单片机与串口工具波特率是否一致（9600/115200）' },
    { re: /(brownout|undervoltage|vcc\s*drop|chg.*(err|off|fail))/i, title: '电源/充放电模块异常', high: true, tip: '检查充放电模块引脚接线，并用万用表蜂鸣档测电容电阻是否短路' },
    { re: /(wdt|watchdog|reset|hardfault)/i, title: 'MCU 看门狗/异常复位', high: true, tip: '排查电源瞬间跌落或固件阻塞' },
  ];
  for (const r of rules) {
    if (r.re.test(line)) {
      state.anomalies.unshift({ lineNo, title: r.title, high: r.high, tip: r.tip, raw: line });
      renderAnomalies();
      return;
    }
  }
  const latMatch = line.match(/(?:lat|delay|cost_ms|ms)[:=]\s*(\d+(?:\.\d+)?)/i);
  if (latMatch && parseFloat(latMatch[1]) > 1500) {
    state.anomalies.unshift({
      lineNo,
      title: `心率/血氧检测耗时过长 (${latMatch[1]}ms)`,
      high: false,
      tip: '建议优化传感器非阻塞采样或检查 I2C 速率',
      raw: line,
    });
    renderAnomalies();
    return;
  }
  const vMatch = line.match(/(?:vcc|volt)[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
  if (vMatch && parseFloat(vMatch[1]) < 3.0) {
    state.anomalies.unshift({
      lineNo,
      title: `供电电压过低 (${vMatch[1]}V)`,
      high: true,
      tip: '电压低于 3.0V 阈值，可能触发 Brownout 复位',
      raw: line,
    });
    renderAnomalies();
  }
}

function renderAnomalies() {
  if (state.anomalies.length === 0) {
    els.anomalyList.innerHTML = '<p class="empty-hint">暂无异常告警。</p>';
    els.preStatusPill.textContent = state.logs.length ? '运行正常' : '等待数据';
    els.preStatusPill.className = state.logs.length ? 'pill ok' : 'pill';
    return;
  }
  els.preStatusPill.textContent = `${state.anomalies.length} 处告警`;
  els.preStatusPill.className = 'pill alert';
  els.anomalyList.innerHTML = state.anomalies
    .slice(0, 15)
    .map(
      (a) => `
      <div class="anomaly-item ${a.high ? 'high' : ''}">
        <strong>#${a.lineNo} ${a.title}</strong>
        <div class="anomaly-raw">${a.raw.replace(/</g, '&lt;')}</div>
        <small>${a.tip}</small>
      </div>`
    )
    .join('');
}

function updateKpis() {
  els.kpiLines.textContent = `${state.logs.length} / ${state.totalSeenLogs}`;
  els.kpiAnomalies.textContent = state.anomalies.length;
  if (state.logs.length > 0 && state.anomalies.length === 0) {
    els.preStatusPill.textContent = '运行正常';
    els.preStatusPill.className = 'pill ok';
  }
}

function drawWaveforms() {
  const canvas = els.waveCanvas;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = '#162038';
  ctx.lineWidth = 1;
  for (let y = 25; y < h; y += 38) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const plotSeries = (arr, minVal, maxVal, color) => {
    if (arr.length < 2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    arr.forEach((val, idx) => {
      const x = (idx / Math.max(arr.length - 1, 1)) * (w - 24) + 12;
      const norm = Math.min(1, Math.max(0, (val - minVal) / (maxVal - minVal)));
      const y = h - 18 - norm * (h - 36);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };

  plotSeries(state.tempSeries, 15, 55, '#38bdf8');
  plotSeries(state.voltSeries, 2.5, 3.6, '#34d399');
  plotSeries(state.hrSeries, 45, 130, '#f472b6');
}

function clearAll() {
  state.logs = [];
  state.totalSeenLogs = 0;
  state.tempSeries = [];
  state.voltSeries = [];
  state.hrSeries = [];
  state.anomalies = [];
  els.logViewer.innerHTML = '';
  els.kpiTemp.textContent = '-- °C';
  els.kpiVolt.textContent = '-- V';
  els.kpiHr.textContent = '-- / --%';
  els.kpiVolt.classList.remove('danger');
  updateKpis();
  renderAnomalies();
  drawWaveforms();
}

function toggleSimulator() {
  if (state.simTimer) {
    clearInterval(state.simTimer);
    state.simTimer = null;
    els.btnToggleSim.textContent = '▶ 启动硬件模拟';
    els.connDot.classList.remove('online');
    return;
  }
  els.connDot.classList.add('online');
  els.btnToggleSim.textContent = '⏹ 停止硬件模拟';
  appendLog(`[${nowStamp()}] [INFO] SIM_READY: STM32F407 + SHT30 虚拟串口已连接 (${els.baudRate.value} bps)`);

  state.simTimer = setInterval(() => {
    state.simTick += 1;
    const temp = (26 + Math.sin(state.simTick * 0.25) * 1.8 + (Math.random() - 0.5) * 0.4).toFixed(1);
    const vcc = (3.30 + (Math.random() - 0.5) * 0.04).toFixed(2);
    const hr = Math.round(74 + Math.sin(state.simTick * 0.3) * 4);
    const spo2 = Math.round(98 + (Math.random() > 0.7 ? 1 : 0));
    const lat = Math.floor(110 + Math.random() * 40);
    appendLog(`[${nowStamp()}] [DATA] temp:${temp} hr:${hr} spo2:${spo2} vcc:${vcc} lat:${lat}`);
  }, 700);
}

function injectFault() {
  appendLog(`[${nowStamp()}] [WARN] UART:  frame error detected (check baud rate 9600 vs 115200)`);
  appendLog(`[${nowStamp()}] [WARN] MAX30102: hr:78 spo2:97 vcc:3.25 lat:1920 (sampling slow)`);
  appendLog(`[${nowStamp()}] [ERR] POWER: vcc:2.82 chg_err: charge LED off, check pin & R/C short!`);
  appendLog(`[${nowStamp()}] [ERR] SYS: WDT reset triggered, cause=0x04`);
}

async function connectWebSerial() {
  if (!('serial' in navigator)) {
    alert('当前浏览器不支持 Web Serial API，请使用 Chrome 或 Edge 浏览器（或先点击「启动硬件模拟」体验）。');
    return;
  }
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: Number(els.baudRate.value) });
    state.serialPort = port;
    els.connDot.classList.add('online');
    appendLog(`[${nowStamp()}] [INFO] SERIAL_OPEN: 已连接真实硬件串口 (${els.baudRate.value} bps)`);

    const decoder = new TextDecoderStream();
    port.readable.pipeTo(decoder.writable);
    const reader = decoder.readable.getReader();
    state.serialReader = reader;

    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      lines.forEach((l) => appendLog(l));
    }
  } catch (err) {
    appendLog(`[${nowStamp()}] [ERR] 串口连接失败: ${err.message}`);
  }
}

async function sendRawCommand(cmd) {
  appendLog(`[${nowStamp()}] [TX] ${cmd}`);
  if (state.serialPort && state.serialPort.writable) {
    const writer = state.serialPort.writable.getWriter();
    await writer.write(new TextEncoder().encode(cmd + '\r\n'));
    writer.releaseLock();
    return;
  }

  const fault = els.chkSimFault.checked;
  const delay = cmd === 'READ_HR' && fault ? 1750 : 90 + Math.floor(Math.random() * 120);
  setTimeout(() => {
    if (cmd === 'AT+STATUS') {
      appendLog(`[${nowStamp()}] [INFO] SYS_OK: STM32F407 vcc:3.31`);
    } else if (cmd === 'READ_HR') {
      const hr = 75 + Math.floor(Math.random() * 6);
      appendLog(`[${nowStamp()}] [DATA] hr:${hr} spo2:98 vcc:3.29 lat:${delay}`);
    } else if (cmd === 'CHECK_CHG') {
      if (fault) {
        appendLog(`[${nowStamp()}] [ERR] POWER: vcc:2.82 chg_err: charge LED off!`);
      } else {
        appendLog(`[${nowStamp()}] [INFO] CHG_OK: vcc:3.32 charging=normal`);
      }
    } else if (cmd === 'READ_TEMP') {
      appendLog(`[${nowStamp()}] [DATA] temp:26.8 vcc:3.30`);
    } else {
      appendLog(`[${nowStamp()}] [INFO] SIM_ACK: 已执行指令 "${cmd}" -> OK`);
    }
  }, delay);
}

async function sendCommand() {
  const cmd = els.cmdInput.value.trim();
  if (!cmd) return;
  els.cmdInput.value = '';
  await sendRawCommand(cmd);
}

const REGRESSION_SUITE = [
  {
    id: 'TC-01',
    name: '串口心跳与系统状态',
    cmd: 'AT+STATUS',
    timeoutMs: 600,
    assertFn: (line) => {
      if (!/(SYS_OK|OK)/i.test(line)) return '未收到预期 SYS_OK 响应';
      const v = line.match(/vcc[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
      if (v && parseFloat(v[1]) < 3.0) return `供电电压过低 (${v[1]}V < 3.0V)`;
      return null;
    },
  },
  {
    id: 'TC-02',
    name: '心率血氧非阻塞采样',
    cmd: 'READ_HR',
    timeoutMs: 1500,
    assertFn: (line) => {
      if (!/hr[:=]\s*\d+/i.test(line)) return '未返回心率字段 hr:';
      const l = line.match(/lat[:=]\s*(\d+)/i);
      if (l && parseInt(l[1], 10) > 1500) return `采样耗时超限 (${l[1]}ms > 1500ms)`;
      return null;
    },
  },
  {
    id: 'TC-03',
    name: '充放电与供电稳定性',
    cmd: 'CHECK_CHG',
    timeoutMs: 800,
    assertFn: (line) => {
      if (/chg_err|brownout/i.test(line)) return '检测到充放电/欠压异常';
      const v = line.match(/vcc[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
      if (v && parseFloat(v[1]) < 3.05) return `供电跌落 (${v[1]}V < 3.05V)`;
      return null;
    },
  },
  {
    id: 'TC-04',
    name: '温度传感器区间校验',
    cmd: 'READ_TEMP',
    timeoutMs: 800,
    assertFn: (line) => {
      const t = line.match(/temp[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
      if (!t) return '未返回温度字段 temp:';
      const val = parseFloat(t[1]);
      if (val < -10 || val > 65) return `温度超出合理范围 (${val}°C)`;
      return null;
    },
  },
];

function waitForMatchingLine(tc) {
  return new Promise((resolve) => {
    const start = performance.now();
    const timer = setTimeout(() => {
      state.pendingWaiter = null;
      resolve({ status: 'FAIL', elapsedMs: tc.timeoutMs, reason: `响应超时 (>${tc.timeoutMs}ms)` });
    }, tc.timeoutMs);

    state.pendingWaiter = (line) => {
      if (/\[TX\]/.test(line)) return;
      const errReason = tc.assertFn(line);
      clearTimeout(timer);
      state.pendingWaiter = null;
      const elapsedMs = Math.round(performance.now() - start);
      if (errReason) {
        resolve({ status: 'FAIL', elapsedMs, reason: errReason });
      } else {
        resolve({ status: 'PASS', elapsedMs, reason: '' });
      }
    };
  });
}

async function runRegressionSuite() {
  els.btnRunRegression.disabled = true;
  els.regStatus.textContent = '执行中...';
  els.regList.innerHTML = '';

  const results = [];
  for (const tc of REGRESSION_SUITE) {
    const waitPromise = waitForMatchingLine(tc);
    await sendRawCommand(tc.cmd);
    const res = await waitPromise;
    results.push({ id: tc.id, name: tc.name, ...res });

    const item = document.createElement('div');
    item.className = `reg-item ${res.status === 'FAIL' ? 'fail' : ''}`;
    item.innerHTML = `
      <div>
        <strong>${tc.id} ${tc.name}</strong>
        <div style="color:var(--muted)">${res.reason ? res.reason : `断言通过 · 耗时 ${res.elapsedMs}ms`}</div>
      </div>
      <span class="reg-badge">${res.status}</span>`;
    els.regList.appendChild(item);
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.length - passed;
  const passRate = Math.round((passed / results.length) * 100);
  const sortedLat = results.map((r) => r.elapsedMs).sort((a, b) => a - b);
  const p95Ms = sortedLat[Math.min(sortedLat.length - 1, Math.ceil(sortedLat.length * 0.95) - 1)] || 0;

  state.lastRegression = { total: results.length, passed, failed, passRate, p95Ms, results };
  els.regPassRate.textContent = `${passRate}% (${passed}/${results.length})`;
  els.regP95.textContent = `${p95Ms} ms`;
  els.regStatus.textContent = failed === 0 ? '✅ 全部通过' : `⚠️ ${failed} 项失败`;
  els.btnRunRegression.disabled = false;
}

async function loadSampleLogs() {
  clearAll();
  const res = await fetch('/api/sample-logs');
  const data = await res.json();
  data.logs.split(/\r?\n/).forEach((line) => appendLog(line));
}

async function runAnalysis() {
  if (state.logs.length === 0) {
    alert('请先启动硬件模拟、连接串口或导入示例日志！');
    return;
  }
  els.btnAnalyze.disabled = true;
  els.btnAnalyze.textContent = '⏳ 正在分析...';
  els.reportOutput.textContent = '正在分析硬件日志并生成整机测试报告，请稍候...';

  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        logs: state.logs.join('\n'),
        deviceInfo: {
          name: els.deviceName.value.trim(),
          baudRate: els.baudRate.value,
          duration: `缓冲 ${state.logs.length} 条 / 累计 ${state.totalSeenLogs} 条`,
        },
        regression: state.lastRegression,
        baseUrl: localStorage.getItem('ai_base_url') || '',
        model: localStorage.getItem('ai_model') || '',
        apiKey: localStorage.getItem('ai_api_key') || '',
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '分析失败');

    state.lastReportMd = data.reportMarkdown;
    els.reportOutput.textContent = data.reportMarkdown;
    els.reportModeTag.textContent = data.mode === 'ai-llm' ? '✅ AI 大模型深度诊断' : '⚡ 本地硬件规则引擎';
    els.btnCopyReport.disabled = false;
    els.btnExportMd.disabled = false;
  } catch (err) {
    els.reportOutput.textContent = `生成报告失败：${err.message}`;
  } finally {
    els.btnAnalyze.disabled = false;
    els.btnAnalyze.textContent = '✨ 一键生成报告';
  }
}

els.btnToggleSim.addEventListener('click', toggleSimulator);
els.btnConnectSerial.addEventListener('click', connectWebSerial);
els.btnLoadSample.addEventListener('click', loadSampleLogs);
els.btnInjectFault.addEventListener('click', injectFault);
els.btnClearLog.addEventListener('click', clearAll);
els.btnSendCmd.addEventListener('click', sendCommand);
els.cmdInput.addEventListener('keydown', (e) => e.key === 'Enter' && sendCommand());
els.btnAnalyze.addEventListener('click', runAnalysis);
els.btnRunRegression.addEventListener('click', runRegressionSuite);

document.querySelectorAll('.quick-cmd').forEach((btn) => {
  btn.addEventListener('click', () => {
    els.cmdInput.value = btn.dataset.cmd || '';
    sendCommand();
  });
});

els.fileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  clearAll();
  const text = await file.text();
  text.split(/\r?\n/).forEach((line) => appendLog(line));
});

els.btnCopyReport.addEventListener('click', async () => {
  if (!state.lastReportMd) return;
  await navigator.clipboard.writeText(state.lastReportMd);
  els.btnCopyReport.textContent = '已复制 ✓';
  setTimeout(() => (els.btnCopyReport.textContent = '复制'), 1500);
});

els.btnExportMd.addEventListener('click', () => {
  if (!state.lastReportMd) return;
  const blob = new Blob([state.lastReportMd], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `hardware-test-report-${Date.now()}.md`;
  a.click();
});

els.btnSettings.addEventListener('click', () => {
  els.cfgBaseUrl.value = localStorage.getItem('ai_base_url') || 'https://api.deepseek.com/v1';
  els.cfgModel.value = localStorage.getItem('ai_model') || 'deepseek-chat';
  els.cfgApiKey.value = localStorage.getItem('ai_api_key') || '';
  els.settingsModal.showModal();
});
els.btnCancelCfg.addEventListener('click', () => els.settingsModal.close());
els.btnSaveCfg.addEventListener('click', () => {
  localStorage.setItem('ai_base_url', els.cfgBaseUrl.value.trim());
  localStorage.setItem('ai_model', els.cfgModel.value.trim());
  localStorage.setItem('ai_api_key', els.cfgApiKey.value.trim());
  els.settingsModal.close();
});

drawWaveforms();
