#!/usr/bin/env bash
# Install a pinned Playwright MCP, patch out the Runtime.enable leak, make file
# uploads work in extension mode, and write a config that loads the console mask.
# See README.md for what and why.
set -euo pipefail

PREFIX="${PREFIX:-$HOME/.playwright-mcp-undetected}"
MCP_VERSION="${MCP_VERSION:-0.0.79}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

command -v node >/dev/null || { echo "node is required" >&2; exit 1; }
command -v npm  >/dev/null || { echo "npm is required" >&2; exit 1; }

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "node 20 or newer is required, found $(node -v)" >&2
  exit 1
fi

EXT_ID="mmlmfjhmonkocbjadbfplnigmagldckm"
if ! ls "$HOME/Library/Application Support/Google/Chrome"/*/Extensions/"$EXT_ID" >/dev/null 2>&1 \
  && ! ls "$HOME/.config/google-chrome"/*/Extensions/"$EXT_ID" >/dev/null 2>&1; then
  echo
  echo "! The Playwright Extension was not found in a Chrome profile."
  echo "  Install it first, the server will not start without it:"
  echo "  https://chromewebstore.google.com/detail/playwright-extension/$EXT_ID"
  echo "  Continuing anyway, in case your Chrome data lives somewhere non-standard."
  echo
fi

echo "==> installing into $PREFIX"
mkdir -p "$PREFIX"
cp "$HERE/src/cdp-mask.js" "$PREFIX/cdp-mask.js"
cp "$HERE/src/patch-runtime-toggle.mjs" "$PREFIX/patch-runtime-toggle.mjs"
cp "$HERE/src/patch-extension-upload.mjs" "$PREFIX/patch-extension-upload.mjs"

cd "$PREFIX"
[ -f package.json ] || npm init -y >/dev/null
echo "==> npm i @playwright/mcp@$MCP_VERSION"
npm i "@playwright/mcp@$MCP_VERSION" >/dev/null

BUNDLE="$PREFIX/node_modules/playwright-core/lib/coreBundle.js"
[ -f "$BUNDLE" ] || { echo "coreBundle.js not found, this Playwright build has a different layout" >&2; exit 1; }

echo "==> patching $BUNDLE"
# Order matters: the toggle rewrites the bundle from the pristine copy, the upload
# patch edits it in place afterwards.
node "$PREFIX/patch-runtime-toggle.mjs" "$BUNDLE"
node "$PREFIX/patch-extension-upload.mjs" "$BUNDLE"

cat > "$PREFIX/mcp-config.json" <<JSON
{
  "browser": {
    "initScript": [
      "$PREFIX/cdp-mask.js"
    ]
  }
}
JSON

CLI="$PREFIX/node_modules/@playwright/mcp/cli.js"
echo
echo "==> done"
echo
echo "Register it with Claude Code (drop the -e line if you have no pairing token):"
echo
echo "  claude mcp add --scope user playwright-ext \\"
echo "    -e PLAYWRIGHT_MCP_EXTENSION_TOKEN=<token from the extension's connect dialog> \\"
echo "    -- node \"$CLI\" \\"
echo "       --extension --browser chrome \\"
echo "       --config \"$PREFIX/mcp-config.json\""
echo
echo "Then restart your MCP client, the tools appear only after a restart."
echo
echo "Verify with:"
echo "  node \"$HERE/verify/smoke.mjs\"     # nothing broke"
echo "  node \"$HERE/verify/verify.mjs\"    # nothing leaks"
