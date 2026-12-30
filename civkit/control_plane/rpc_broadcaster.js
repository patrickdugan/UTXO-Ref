const http = require('http');
const https = require('https');
const { URL } = require('url');

const DEFAULT_RPC_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;

function createNodeRpcClient({
  rpcUrl,
  rpcUser,
  rpcPass,
  wallet = null,
  requestIdPrefix = 'civkit-control',
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RPC_RESPONSE_BYTES
}) {
  if (typeof rpcUrl !== 'string' || rpcUrl.length === 0) {
    throw new Error('rpcUrl is required');
  }
  if (typeof rpcUser !== 'string' || typeof rpcPass !== 'string') {
    throw new Error('rpcUser and rpcPass must be strings');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300000) {
    throw new Error('timeoutMs must be an integer between 100 and 300000');
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1024 || maxResponseBytes > 64 * 1024 * 1024) {
    throw new Error('maxResponseBytes must be an integer between 1024 and 67108864');
  }

  const endpoint = new URL(rpcUrl);
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error(`Unsupported RPC URL protocol: ${endpoint.protocol}`);
  }
  const transport = endpoint.protocol === 'https:' ? https : http;

  return async function rpc(method, params = [], walletOverride = wallet) {
    const walletPath = walletOverride ? `/wallet/${encodeURIComponent(walletOverride)}` : '';
    const pathname = endpoint.pathname && endpoint.pathname !== '/' ? endpoint.pathname : '';
    const targetPath = `${walletPath}${pathname || ''}` || '/';
    const payload = JSON.stringify({
      jsonrpc: '1.0',
      id: `${requestIdPrefix}-${method}`,
      method,
      params
    });

    const options = {
      hostname: endpoint.hostname,
      port: endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80),
      path: targetPath,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Authorization: `Basic ${Buffer.from(`${rpcUser}:${rpcPass}`).toString('base64')}`
      }
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      const succeed = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };

      const req = transport.request(options, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            req.destroy();
            fail(new Error(`RPC ${method} response exceeded ${maxResponseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) {
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch (error) {
            fail(new Error(`Invalid RPC response for ${method}`));
            return;
          }

          if (parsed && parsed.error) {
            fail(new Error(`RPC ${method} failed: ${parsed.error.message}`));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            fail(new Error(`RPC ${method} failed with HTTP status ${res.statusCode}`));
            return;
          }

          succeed(parsed.result);
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      });
      req.on('error', fail);
      req.write(payload);
      req.end();
    });
  };
}

function extractRejectReason(entry) {
  if (entry == null || typeof entry !== 'object') {
    return 'unknown_rejection';
  }
  return entry['reject-reason'] || entry.rejectReason || entry.packageError || 'unknown_rejection';
}

function createRpcBroadcaster({ rpc }) {
  if (typeof rpc !== 'function') {
    throw new Error('rpc function is required');
  }

  return {
    async broadcastSignedSettlement({ txHex }) {
      if (typeof txHex !== 'string' || txHex.length === 0) {
        throw new Error('txHex is required');
      }

      const mempoolAccept = await rpc('testmempoolaccept', [[txHex]], null);
      const firstEntry = Array.isArray(mempoolAccept) ? mempoolAccept[0] : null;
      if (firstEntry == null || firstEntry.allowed !== true) {
        throw new Error(`Settlement tx rejected by testmempoolaccept: ${extractRejectReason(firstEntry)}`);
      }

      const txId = await rpc('sendrawtransaction', [txHex], null);
      return {
        mode: 'rpc',
        txId,
        mempoolAccept: firstEntry
      };
    }
  };
}

module.exports = {
  createNodeRpcClient,
  createRpcBroadcaster
};
