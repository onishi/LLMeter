#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
node -e 'if(+process.versions.node.split(".")[0]<22)process.exit(1)'
app=.llmeter/LLMeter.app
mkdir -p "$app/Contents/"{MacOS,Resources}
xcrun swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macosx13.0" -O mac/QuotaRows.swift mac/ServerHealth.swift mac/LLMeter.swift -o "$app/Contents/MacOS/LLMeter"
cp -R web src "$app/Contents/Resources/"
{
  echo '#!/bin/bash'
  printf 'export PATH=%q\n' "$PATH"
  echo 'exec node web/server.mjs'
} > "$app/Contents/Resources/run"
chmod 755 "$app/Contents/Resources/run"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.llmeter.dashboard</string>
<key>CFBundleName</key><string>LLMeter</string>
<key>CFBundleExecutable</key><string>LLMeter</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
codesign --force --sign - "$app"
echo "open $app"
