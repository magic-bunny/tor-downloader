#!/usr/bin/env node
const { spawn } = require('child_process');
const path = require('path');

const optionSpecs = {
  '--host': { env: 'HOST', value: 'host', description: 'HTTP listen host, default 127.0.0.1.' },
  '--port': { env: 'PORT', value: 'port', description: 'HTTP listen port, default 18765.' },
  '--proxy': { env: 'TOR_PROXY', value: 'url|direct', description: 'Tor SOCKS proxy, default socks5h://127.0.0.1:9150.' },
  '--control-host': { env: 'TOR_CONTROL_HOST', value: 'host', description: 'Tor control host, default 127.0.0.1.' },
  '--control-port': { env: 'TOR_CONTROL_PORT', value: 'port', description: 'Tor control port, default 9151.' },
  '--onion': { env: 'TOR_ONION', value: 'auto|0|false', description: 'Create temporary onion UI unless set to 0/false.' },
  '--download-dir': { env: 'DOWNLOAD_DIR', value: 'path', description: 'Directory for downloads and .part files.' },
  '--history-path': { env: 'HISTORY_PATH', value: 'path', description: 'Completed history JSON path.' },
  '--workers': { env: 'MAX_WORKERS', value: 'n', description: 'Max segment workers, default 4.' },
  '--min-segment-mb': { env: 'MIN_SEGMENT_SIZE', value: 'mb', transform: (v) => String(Number(v) * 1024 * 1024), description: 'Minimum segment size in MB, default 2.' },
  '--socks-timeout': { env: 'SOCKS_TIMEOUT_MS', value: 'ms', description: 'SOCKS connect timeout in milliseconds.' },
  '--request-timeout': { env: 'REQUEST_TIMEOUT_MS', value: 'ms', description: 'HTTP request timeout in milliseconds.' },
  '--retry-max': { env: 'AUTO_RETRY_MAX', value: 'n', description: 'Auto retry attempts for transient errors, default 5.' },
  '--retry-base': { env: 'AUTO_RETRY_BASE_MS', value: 'ms', description: 'Initial auto retry delay, default 15000.' },
  '--retry-max-delay': { env: 'AUTO_RETRY_MAX_DELAY_MS', value: 'ms', description: 'Maximum auto retry delay, default 300000.' },
  '--imessage-to': { env: 'IMESSAGE_TO', value: 'phone|apple-id', description: 'Send progress to iMessage recipient.' },
  '--imessage-interval': { env: 'IMESSAGE_NOTIFY_INTERVAL_MS', value: 'ms', description: 'Minimum iMessage progress interval, default 600000.' },
  '--imessage-percent-step': { env: 'IMESSAGE_NOTIFY_PERCENT_STEP', value: 'n', description: 'Minimum percent step for iMessage progress, default 10.' }
};

const booleanFlags = {
  '--direct': { env: 'TOR_PROXY', value: 'direct', description: 'Bypass Tor; useful for local testing.' },
  '--no-onion': { env: 'TOR_ONION', value: '0', description: 'Disable temporary onion UI creation.' },
  '--keep-completed-meta': { env: 'KEEP_COMPLETED_META', value: '1', description: 'Keep per-file .torresume.json after completion.' },
  '--no-retry': { env: 'AUTO_RETRY_MAX', value: '0', description: 'Disable automatic retry.' }
};

function printHelp() {
  console.log(`Tor Resume Downloader CLI

Usage:
  ./td [options]
  node bin/tor-downloader.js [options]
  npm start -- [options]

Common examples:
  ./td --workers 4 --socks-timeout 600000 --request-timeout 600000
  ./td --workers 6 --retry-max 8 --retry-base 30000
  ./td --imessage-to +15551234567 --workers 4
  ./td --proxy socks5h://127.0.0.1:9050 --control-port 9051
  ./td --direct --no-onion --port 18766
  ./td --download-dir /path/to/downloads --history-path /path/to/history.json

Options:`);

  const rows = [];
  for (const [name, spec] of Object.entries(optionSpecs)) {
    rows.push([`${name} <${spec.value}>`, spec.description, spec.env]);
  }
  for (const [name, spec] of Object.entries(booleanFlags)) {
    rows.push([name, spec.description, spec.env]);
  }
  rows.push(['--help, -h', 'Show this help.', '']);

  const width = Math.max(...rows.map((row) => row[0].length));
  for (const [flag, description, envName] of rows) {
    const envText = envName ? ` (${envName})` : '';
    console.log(`  ${flag.padEnd(width)}  ${description}${envText}`);
  }

  console.log(`
Notes:
  - Preferred local wrapper: ./td --workers 4
  - If using npm, keep the -- separator: npm start -- --workers 4
  - Timeouts are milliseconds: 600000 = 10 minutes.
  - For token-limited onion downloads, try --workers 4 or 6 with long timeouts.
  - iMessage requires macOS Messages signed in and may ask for automation permission.
`);
}

function parseArgs(argv) {
  const env = { ...process.env };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    if (booleanFlags[arg]) {
      env[booleanFlags[arg].env] = booleanFlags[arg].value;
      continue;
    }
    const [nameFromEquals, valueFromEquals] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, null];
    const spec = optionSpecs[nameFromEquals];
    if (!spec) {
      console.error(`Unknown option: ${arg}\nRun: npm start -- --help`);
      process.exit(2);
    }
    const rawValue = valueFromEquals !== null ? valueFromEquals : argv[index + 1];
    if (!rawValue || rawValue.startsWith('--')) {
      console.error(`Missing value for ${nameFromEquals}\nRun: npm start -- --help`);
      process.exit(2);
    }
    if (valueFromEquals === null) index += 1;
    env[spec.env] = spec.transform ? spec.transform(rawValue) : rawValue;
  }
  return env;
}

const env = parseArgs(process.argv.slice(2));
const serverPath = path.resolve(__dirname, '..', 'src', 'server.js');
const child = spawn(process.execPath, [serverPath], {
  stdio: 'inherit',
  env
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code || 0);
});
