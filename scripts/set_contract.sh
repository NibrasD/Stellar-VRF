#!/usr/bin/env bash
#
# set_contract.sh — put a deployed V2 contract address into the web pages.
#
#   scripts/set_contract.sh mainnet C...      # after the Mainnet deployment
#   scripts/set_contract.sh testnet C...      # optional public Testnet deployment
#   scripts/set_contract.sh mainnet ""        # clear it again
#
# The three pages (dashboard, playground, example-dapp) each hold the address
# in one line marked @@MAINNET_V2_CONTRACT@@ / @@TESTNET_V2_CONTRACT@@. An
# empty address means "not deployed on that network yet": the pages say so and
# the "Deploy to GitHub Pages" workflow refuses to publish without a Mainnet
# address. With a Mainnet address the script also replaces the placeholder
# CONTRACT_ID_AFTER_MAINNET_DEPLOYMENT in README.md and the SDK READMEs.
# Commit the result and run that workflow to publish.
set -euo pipefail

NET="${1:-}"; ADDR="${2-}"
case "$NET" in
  mainnet) MARK="MAINNET_V2_CONTRACT"; VAR="MAINNET_CONTRACT" ;;
  testnet) MARK="TESTNET_V2_CONTRACT"; VAR="TESTNET_CONTRACT" ;;
  *) echo "usage: $0 mainnet|testnet <contract address or \"\">" >&2; exit 1 ;;
esac
if [ -n "$ADDR" ] && ! [[ "$ADDR" =~ ^C[A-Z2-7]{55}$ ]]; then
  echo "error: '$ADDR' is not a contract address (C + 55 base32 characters)" >&2; exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for page in dashboard playground example-dapp; do
  f="$ROOT/$page/index.html"
  if [ "$(grep -c "@@${MARK}@@" "$f")" != "1" ]; then
    echo "error: $f does not contain exactly one @@${MARK}@@ line" >&2; exit 1
  fi
  sed -i -E "s|const ${VAR} = \"[A-Z0-9]*\"; // @@${MARK}@@|const ${VAR} = \"${ADDR}\"; // @@${MARK}@@|" "$f"
  grep -q "const ${VAR} = \"${ADDR}\"; // @@${MARK}@@" "$f" || { echo "error: could not update $f" >&2; exit 1; }
  echo "updated $page/index.html"
done
# The READMEs carry a placeholder until the Mainnet deployment.
if [ "$NET" = "mainnet" ] && [ -n "$ADDR" ]; then
  for f in README.md sdk/js/README.md sdk/rust/README.md; do
    if grep -q "CONTRACT_ID_AFTER_MAINNET_DEPLOYMENT" "$ROOT/$f"; then
      sed -i "s|CONTRACT_ID_AFTER_MAINNET_DEPLOYMENT|${ADDR}|g" "$ROOT/$f"
      echo "updated $f"
    fi
  done
  echo "Now edit the Deployments table in README.md (status, explorer link)."
fi
echo "${NET} contract set to '${ADDR}'."
