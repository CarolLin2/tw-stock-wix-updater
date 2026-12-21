import fs from 'node:fs/promises';

const WIX_SITE_ID = process.env.WIX_SITE_ID || '54ca04a7-51bf-462b-98f7-cd35482cff4a';
const DATA_PATH = process.env.DATA_JSON_PATH || 'data/data.json';
const STATUS_PATH = process.env.STATUS_OUT_PATH || 'outputs/run-status.json';
const SOURCE_DOC_URL =
  'https://dev.wix.com/docs/api-reference/account-level/sites/skills/upload-a-website-or-html-files';

/**
 * 透過 Wix 官方遠端 MCP 伺服器 (https://mcp.wix.com/mcp) 或直接 REST API 執行 wix.headless.files.patch
 * 只更新 data.json，絕不替換網站其他檔案。
 */
async function callWixHeadlessFilesPatch(apiKey, accountId, dataContent) {
  const headers = {
    Authorization: apiKey,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (accountId) {
    headers['wix-account-id'] = accountId;
  }

  // 1. 初始化 Wix MCP Session
  const initRes = await fetch('https://mcp.wix.com/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'tw-stock-wix-updater', version: '1.0.0' },
      },
    }),
  });

  const sessionId = initRes.headers.get('mcp-session-id');
  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }

  // 2. 呼叫 Wix MCP 工具 ExecuteWixAPI / CallWixSiteAPI 執行 wix.headless.files.patch
  const patchBody = {
    files: [
      {
        path: 'data.json',
        content: dataContent,
        contentType: 'application/json',
      },
    ],
  };

  const rpcRes = await fetch('https://mcp.wix.com/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'ExecuteWixAPI',
        arguments: {
          apiId: 'wix.headless.files.patch',
          siteId: WIX_SITE_ID,
          path: `/headless-files/v1/sites/${WIX_SITE_ID}/files`,
          method: 'PATCH',
          body: patchBody,
          sourceDocUrls: [SOURCE_DOC_URL],
        },
      },
    }),
  });

  const rpcText = await rpcRes.text();
  if (rpcRes.ok && !rpcText.includes('"isError":true')) {
    return { via: 'wix-mcp', detail: rpcText.slice(0, 300) };
  }

  // 備援：直接呼叫 Wix REST 端點 PATCH
  const restHeaders = {
    Authorization: apiKey,
    'wix-site-id': WIX_SITE_ID,
    'Content-Type': 'application/json',
  };
  if (accountId) restHeaders['wix-account-id'] = accountId;

  const restUrl =
    process.env.WIX_DIRECT_PATCH_URL ||
    `https://www.wixapis.com/headless-files/v1/sites/${WIX_SITE_ID}/files`;
  const restRes = await fetch(restUrl, {
    method: 'PATCH',
    headers: restHeaders,
    body: JSON.stringify(patchBody),
  });

  const restText = await restRes.text();
  if (!restRes.ok) {
    throw new Error(
      `Wix MCP 與 REST 發布皆失敗 (MCP=${rpcRes.status}: ${rpcText.slice(0, 200)} | REST=${restRes.status}: ${restText.slice(0, 200)})`
    );
  }
  return { via: 'wix-rest', detail: restText.slice(0, 300) };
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
  const res = await callWixHeadlessFilesPatch(apiKey, accountId, dataContent);
  console.log(`[OK_PUBLISH] date=${status.date} channel=${res.via} data.json 已成功發布至 Wix 網站 ${WIX_SITE_ID}`);
}

main();
