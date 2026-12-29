#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
xcrun swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macosx13.0" mac/QuotaRows.swift mac/QuotaRowsTest.swift -o "$temp/test"
"$temp/test"
xcrun swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macosx13.0" mac/ServerHealth.swift mac/ServerHealthTest.swift -o "$temp/health-test"
"$temp/health-test"
