// Generate only our LaunchAgent; do not inherit shell credentials or environment.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const node = realpathSync(process.execPath);
const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const string = (value) => '<string>' + escape(value) + '</string>';
// launchd does not run a login shell; record the invoking shell's absolute PATH
// entries for the official provider CLIs, with Node's directory first.
const path = [...new Set([dirname(node), ...(process.env.PATH || '').split(':').filter(p => p.startsWith('/')), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');

console.log(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.llmeter.dashboard.server</string>
  <key>ProgramArguments</key><array>${string(node)}${string(resolve(root, 'web/server.mjs'))}</array>
  <key>WorkingDirectory</key>${string(root)}
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key>${string(path)}
    <key>HOME</key>${string(homedir())}
    <key>LLMETER_PORT</key><string>49321</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
</dict></plist>`);
