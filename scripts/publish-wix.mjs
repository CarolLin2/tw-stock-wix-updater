import fs from 'node:fs/promises';

const WIX_SITE_ID = process.env.WIX_SITE_ID || '54ca04a7-51bf-462b-98f7-cd35482cff4a';
const DATA_PATH = process.env.DATA_JSON_PATH || 'data/data.json';
const STATUS_PATH = process.env.STATUS_OUT_PATH || 'outputs/run-status.json';
const SOURCE_DOC_URL =
  'https://dev.wix.com/docs/api-reference/account-level/sites/skills/upload-a-website-or-html-files';

function normalizeAuthHeader(apiKey) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) return '';
  if (/^(Bearer|Basic)\s+/i.test(trimmed)) return trimmed;
  return `Bearer ${trimmed}`;
}

async function parseJsonRpcResponse(res) {
  const text = await res.text();
  if (!text) return { rawText: '', parsed: null };

  // 支援 SSE 格式（event: message\ndata: {...}）或純 JSON
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.replace(/^data:\s*/, '').trim())
    .filter(Boolean);

  const candidate = dataLines.length > 0 ? dataLines[dataLines.length - 1] : text.trim();
  try {
    return { rawText: text, parsed: JSON.parse(candidate) };
  } catch {
    return { rawText: text, parsed: null };
  }
}

async function callWixMcpPatch(apiKey, accountId, dataContent) {
  const baseHeaders = {
    Authorization: normalizeAuthHeader(apiKey),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (accountId) {
    baseHeaders['wix-account-id'] = accountId;
  }

  const initRes = await fetch('https://mcp.wix.com/mcp', {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'tw-stock-wix-updater', version: '1.1.0' },
      },
    }),
  });

  const sessionId = initRes.headers.get('mcp-session-id');
  const sessionHeaders = { ...baseHeaders };
  if (sessionId) {
    sessionHeaders['mcp-session-id'] = sessionId;
  }

  // 發送 MCP initialized 通知（忽略非 2xx 以相容不同伺服器實作）
  await fetch('https://mcp.wix.com/mcp', {
    method: 'POST',
    headers: sessionHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  }).catch(() => {});

  const patchBody = {
    files: [
      {
        path: 'data.json',
        content: dataContent,
        contentType: 'application/json',
      },
    ],
  };

  const argCandidates = [
    {
      apiId: 'wix.headless.files.patch',
      siteId: WIX_SITE_ID,
      path: `/headless-files/v1/sites/${WIX_SITE_ID}/files`,
      method: 'PATCH',
      body: patchBody,
      sourceDocUrls: [SOURCE_DOC_URL],
    },
    {
      apiId: 'wix.headless.files.patch',
      params: {
        siteId: WIX_SITE_ID,
        files: patchBody.files,
      },
      sourceDocUrls: [SOURCE_DOC_URL],
    },
  ];

  let lastStatus = 0;
  let lastSnippet = '';

  for (let i = 0; i < argCandidates.length; i++) {
    const rpcRes = await fetch('https://mcp.wix.com/mcp', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10 + i,
        method: 'tools/call',
        params: {
          name: 'ExecuteWixAPI',
          arguments: argCandidates[i],
        },
      }),
    });

    const { rawText, parsed } = await parseJsonRpcResponse(rpcRes);
    lastStatus = rpcRes.status;
    lastSnippet = rawText.slice(0, 300);

    const isRpcError =
      !rpcRes.ok ||
      Boolean(parsed?.error) ||
      Boolean(parsed?.result?.isError) ||
      rawText.includes('"isError":true');

    if (!isRpcError) {
      return { ok: true, via: `wix-mcp-v${i + 1}`, detail: lastSnippet };
    }
  }

  return { ok: false, status: lastStatus, detail: lastSnippet };
}

async function callWixRestFallback(apiKey, accountId, dataContent) {
  const restHeaders = {
    Authorization: normalizeAuthHeader(apiKey),
    'wix-site-id': WIX_SITE_ID,
    'Content-Type': 'application/json',
  };
  if (accountId) restHeaders['wix-account-id'] = accountId;

  const candidateUrls = [
    process.env.WIX_DIRECT_PATCH_URL,
    `https://www.wixapis.com/headless-files/v1/sites/${WIX_SITE_ID}/files`,
    `https://www.wixapis.com/sites/v1/sites/${WIX_SITE_ID}/files`,
  ].filter(Boolean);

  const payload = {
    files: [
      {
        path: 'data.json',
        content: dataContent,
        contentType: 'application/json',
      },
    ],
  };

  let lastStatus = 0;
  let lastSnippet = '';

  for (const url of candidateUrls) {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: restHeaders,
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    lastStatus = res.status;
    lastSnippet = text.slice(0, 300);
    if (res.ok) {
      return { ok: true, via: 'wix-rest', detail: `${url} -> ${lastSnippet}` };
    }
  }

  return { ok: false, status: lastStatus, detail: lastSnippet };
}

async function callWebhookFallback(statusDate, dataContent) {
  const webhookUrl = process.env.WIX_PUBLISH_WEBHOOK_URL;
  if (!webhookUrl) return { ok: false, detail: '未設定 WIX_PUBLISH_WEBHOOK_URL' };

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      siteId: WIX_SITE_ID,
      date: statusDate,
      path: 'data.json',
      data: JSON.parse(dataContent),
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, status: res.status, detail: text.slice(0, 300) };
  }
  return { ok: true, via: 'webhook', detail: text.slice(0, 300) };
}

async function main() {
  const status = JSON.parse(await fs.readFile(STATUS_PATH, 'utf8'));
  if (!status.ok) {
    console.error(`[ABORT] ${status.date} 前置核實未通過，取消發布 Wix。`);
    process.exit(1);
  }
  if (status.skipped) {
    console.log(`[SKIP] ${status.date} 非交易日，無須發布 Wix。`);
    return;
  }

  const apiKey = process.env.WIX_API_KEY;
  const accountId = process.env.WIX_ACCOUNT_ID || '';

  if (!apiKey) {
    console.error(`[FAIL] date=${status.date} fields=WIX_API_KEY reason=未設定 GitHub Secret WIX_API_KEY`);
    process.exit(1);
  }

  const dataContent = await fs.readFile(DATA_PATH, 'utf8');

  const mcpRes = await callWixMcpPatch(apiKey, accountId, dataContent);
  if (mcpRes.ok) {
    console.log(`[OK_PUBLISH] date=${status.date} channel=${mcpRes.via} data.json 已成功發布至 Wix 網站 ${WIX_SITE_ID}`);
    return;
  }

  const restRes = await callWixRestFallback(apiKey, accountId, dataContent);
  if (restRes.ok) {
    console.log(`[OK_PUBLISH] date=${status.date} channel=${restRes.via} data.json 已成功發布至 Wix 網站 ${WIX_SITE_ID}`);
    return;
  }

  const hookRes = await callWebhookFallback(status.date, dataContent);
  if (hookRes.ok) {
    console.log(`[OK_PUBLISH] date=${status.date} channel=${hookRes.via} data.json 已成功發布至 Wix 網站 ${WIX_SITE_ID}`);
    return;
  }

  const msg = `Wix MCP、REST 與 Webhook 皆失敗 (MCP=${mcpRes.status}: ${mcpRes.detail} | REST=${restRes.status}: ${restRes.detail} | HOOK=${hookRes.detail})`;
  if (process.env.WIX_PUBLISH_STRICT === 'false') {
    console.warn(`[WARN_PUBLISH] date=${status.date} ${msg}`);
    return;
  }
  throw new Error(msg);
}

main();
