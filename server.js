const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3456;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/**
 * Deterministic hardware log pre-analyzer.
 * Extracts anomalies, voltage dips, bus errors, and telemetry statistics.
 */
function analyzeHardwareLogs(logsText) {
  const lines = (logsText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const anomalies = [];
  const temps = [];
  const volts = [];
  const latencies = [];

  const errorPatterns = [
    { regex: /I2C.*(timeout|nack|err|fail)/i, type: 'I2C 通信异常', severity: 'HIGH', hint: '检查 SDA/SCL 上拉电阻（建议 4.7kΩ）、总线死锁或从机供电稳定性' },
    { regex: /SPI.*(timeout|err|fail|crc)/i, type: 'SPI 通信异常', severity: 'HIGH', hint: '检查片选 CS 时序、时钟极性 (CPOL/CPHA) 及高频走线串扰' },
    { regex: /UART.*(frame|overrun|parity|err)/i, type: 'UART 帧/波特率异常', severity: 'MEDIUM', hint: '核对双方波特率偏差、晶振精度及 RX/TX 接触稳定性' },
    { regex: /(brownout|undervoltage|vcc\s*drop|low\s*bat)/i, type: '电源欠压/跌落告警', severity: 'HIGH', hint: '使用示波器抓取上电与大负载切换瞬间的电源纹波，检查 LDO/DCDC 带载能力与去耦电容' },
    { regex: /(watchdog|wdt|reset|hardfault|panic)/i, type: 'MCU 异常复位/看门狗触发', severity: 'CRITICAL', hint: '排查堆栈溢出、指针越界、中断阻塞或电源瞬间跌落导致的复位' },
    { regex: /(checksum|crc|packet\s*loss|drop)/i, type: '数据校验/丢包异常', severity: 'MEDIUM', hint: '检查通信链路干扰、缓冲区溢出或 DMA 接收配置' },
  ];

  lines.forEach((line, idx) => {
    for (const pat of errorPatterns) {
      if (pat.regex.test(line)) {
        anomalies.push({
          line: idx + 1,
          type: pat.type,
          severity: pat.severity,
          raw: line.trim(),
          hint: pat.hint,
        });
      }
    }

    const tempMatch = line.match(/temp[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
    if (tempMatch) {
      const val = parseFloat(tempMatch[1]);
      temps.push(val);
      if (val > 65 || val < -10) {
        anomalies.push({
          line: idx + 1,
          type: '温度超限告警',
          severity: 'MEDIUM',
          raw: line.trim(),
          hint: `检测到异常温度 ${val}°C，请核查散热条件或传感器校准参数`,
        });
      }
    }

    const voltMatch = line.match(/(?:vcc|volt|vbat)[:=]\s*([-+]?\d+(?:\.\d+)?)/i);
    if (voltMatch) {
      const val = parseFloat(voltMatch[1]);
      volts.push(val);
      if (val < 3.0 || val > 3.65) {
        anomalies.push({
          line: idx + 1,
          type: '供电电压越界',
          severity: 'HIGH',
          raw: line.trim(),
          hint: `供电电压 ${val}V 偏离 3.3V 正常窗口，请检查电源稳压芯片及负载电流尖峰`,
        });
      }
    }

    const latMatch = line.match(/(?:lat|delay|ms)[:=]\s*(\d+(?:\.\d+)?)/i);
    if (latMatch) {
      latencies.push(parseFloat(latMatch[1]));
    }
  });

  const calcStats = (arr) => {
    if (!arr.length) return null;
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
    return { count: arr.length, min: +min.toFixed(2), max: +max.toFixed(2), avg: +avg.toFixed(2) };
  };

  return {
    totalLines: lines.length,
    anomalyCount: anomalies.length,
    anomalies: anomalies.slice(0, 30),
    stats: {
      temperature: calcStats(temps),
      voltage: calcStats(volts),
      latency: calcStats(latencies),
    },
  };
}

function buildLocalReport(preAnalysis, deviceInfo) {
  const name = deviceInfo?.name || 'STM32/ESP32 硬件测试样机';
  const baud = deviceInfo?.baudRate || '115200';
  const duration = deviceInfo?.duration || '实时采样';
  const passed = preAnalysis.anomalyCount === 0;

  const lines = [
    `# 硬件整机串口调试与测试报告`,
    ``,
    `- **被测设备**：${name}`,
    `- **串口波特率**：${baud} bps`,
    `- **测试周期/样本**：${duration}（共分析 ${preAnalysis.totalLines} 条日志）`,
    `- **测试结论**：${passed ? '✅ 通过（未发现明显异常）' : `⚠️ 存在异常（共检测到 ${preAnalysis.anomalyCount} 处告警）`}`,
    ``,
    `## 1. 关键遥测数据统计`,
  ];

  if (preAnalysis.stats.temperature) {
    const t = preAnalysis.stats.temperature;
    lines.push(`- **温度 (°C)**：最小 \`${t.min}\` / 最大 \`${t.max}\` / 平均 \`${t.avg}\`（样本数 ${t.count}）`);
  }
  if (preAnalysis.stats.voltage) {
    const v = preAnalysis.stats.voltage;
    lines.push(`- **供电电压 (V)**：最小 \`${v.min}\` / 最大 \`${v.max}\` / 平均 \`${v.avg}\`（样本数 ${v.count}）`);
  }
  if (!preAnalysis.stats.temperature && !preAnalysis.stats.voltage) {
    lines.push(`- 暂未解析到标准 \`temp=\` / \`vcc=\` 数值字段，建议按 \`temp:25.4 vcc:3.30\` 格式输出串口日志。`);
  }

  lines.push(``, `## 2. 异常事件与根因排查建议`);
  if (preAnalysis.anomalies.length === 0) {
    lines.push(`本次采样未检测到总线超时、电源跌落或复位告警，硬件通信链路稳定。`);
  } else {
    preAnalysis.anomalies.forEach((a, idx) => {
      lines.push(
        `### ${idx + 1}. [${a.severity}] ${a.type}（第 ${a.line} 行）`,
        `- **原始日志**：\`${a.raw}\``,
        `- **排查建议**：${a.hint}`,
        ``
      );
    });
  }

  lines.push(
    `## 3. 下一步测试建议`,
    `- 建议在 72 小时老化测试中持续记录电源纹波与总线重传率。`,
    `- 如需更深度的 AI 根因推理，可在右上角填入任意兼容 OpenAI 接口的 API Key（如 DeepSeek / 通义千问 / SiliconFlow）。`
  );

  return {
    mode: 'local-rule-engine',
    reportMarkdown: lines.join('\n'),
  };
}

async function callAiModel({ logs, preAnalysis, deviceInfo, apiKey, baseUrl, model }) {
  const endpoint = `${(baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const systemPrompt = [
    '你是一位资深的嵌入式硬件测试工程师与故障诊断专家。',
    '请根据提供的串口日志片段和本地预分析统计，输出一份专业、结构清晰的 Markdown《硬件整机测试与故障诊断报告》。',
    '要求包含：1) 测试概览与结论；2) 关键指标统计分析；3) 异常根因定位（结合电路/电源/I2C/SPI/UART/MCU复位等硬件常识）；4) 具体可执行的示波器/万用表/代码排查步骤。',
  ].join('\n');

  const userPrompt = [
    `被测设备：${deviceInfo?.name || 'STM32/ESP32 样机'}，波特率：${deviceInfo?.baudRate || 115200}`,
    `本地预分析统计：${JSON.stringify(preAnalysis, null, 2)}`,
    `最新串口日志（最多截取最后 120 行）：`,
    '```log',
    logs.split(/\r?\n/).slice(-120).join('\n'),
    '```',
  ].join('\n\n');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'deepseek-chat',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`AI API 返回错误 (${response.status}): ${errText.slice(0, 300)}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('AI API 返回内容为空');
  }
  return {
    mode: 'ai-llm',
    reportMarkdown: content,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const SAMPLE_LOGS = `[18:01:01.102] [INFO] SYS_INIT: STM32F407 + SHT30 + MPU6050 ready, baud=115200
[18:01:02.105] [DATA] temp:26.4 hum:51.2 vcc:3.31 lat:12
[18:01:03.108] [DATA] temp:26.5 hum:51.0 vcc:3.30 lat:11
[18:01:04.110] [DATA] temp:26.6 hum:50.8 vcc:3.29 lat:13
[18:01:05.115] [WARN] I2C1: SHT30 read timeout (NACK on addr 0x44), retrying...
[18:01:05.320] [DATA] temp:26.5 hum:51.1 vcc:3.28 lat:45
[18:01:06.118] [DATA] temp:28.1 hum:49.9 vcc:3.18 lat:15
[18:01:07.120] [ERR] POWER: vcc:2.84 brownout warning detected during servo peak!
[18:01:07.450] [ERR] SYS: WDT reset triggered, cause=0x04
[18:01:08.500] [INFO] SYS_INIT: Reboot complete, resuming telemetry
[18:01:09.505] [DATA] temp:27.2 hum:50.4 vcc:3.30 lat:12
[18:01:10.508] [DATA] temp:27.0 hum:50.6 vcc:3.31 lat:11`;

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/api/sample-logs') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ logs: SAMPLE_LOGS }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/analyze') {
    try {
      const body = await readJsonBody(req);
      const logs = body.logs || '';
      const preAnalysis = analyzeHardwareLogs(logs);

      let result;
      if (body.apiKey && body.apiKey.trim()) {
        result = await callAiModel({
          logs,
          preAnalysis,
          deviceInfo: body.deviceInfo,
          apiKey: body.apiKey.trim(),
          baseUrl: body.baseUrl,
          model: body.model,
        });
      } else {
        result = buildLocalReport(preAnalysis, body.deviceInfo);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ preAnalysis, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  const targetPath = urlPath === '/' ? '/index.html' : urlPath;
  const safePath = path.normalize(targetPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(fullPath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`AI Serial Debugger running at http://localhost:${PORT}`);
});
