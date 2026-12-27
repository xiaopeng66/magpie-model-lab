#!/bin/sh
set -eu

install_bun() (
  case "$(uname -m)" in
    x86_64)
      target=x64-baseline
      checksum=22a29a3bcb18c942c7267a9f902edf77c531b540fdd96d3c5236d05c39a875ef1bd6fbb728e2f414aa37362b428bbe0db9ad7e44448c741048c9cd5f3c04c2bc ;;
    aarch64)
      target=aarch64
      checksum=db0b82978bb30d1c8471c7bdd5870eff39f380224f1cd438b56a7cb40db886b7855b48d594ec28721359e2290f43bacb16e875dd9a675a3efaea6dc972b55885 ;;
    *) echo 'Unsupported architecture for Bun' >&2; exit 1 ;;
  esac
  echo "Preparing Bun 1.5.0 (linux-$target) for Model Lab. For offline setup use tools/compose.bun.yaml."
  mkdir -p /config/model-lab-runtime
  archive=$(mktemp /config/model-lab-runtime/download.XXXXXX)
  staged=$archive.bun
  trap 'rm -f "$archive" "$staged"' EXIT
  for attempt in 1 2 3; do
    if curl --proto '=https' -fsSL --connect-timeout 20 --speed-limit 1024 --speed-time 90 --max-time 3600 --continue-at - \
      "https://registry.npmjs.org/@oven/bun-linux-$target/-/bun-linux-$target-1.5.0.tgz" -o "$archive"; then
      break
    fi
    if [ "$attempt" = 3 ]; then exit 1; fi
    echo 'Retrying Bun download from the last received byte...' >&2
    sleep 2
  done
  printf '%s  %s\n' "$checksum" "$archive" | sha512sum -c -
  tar -xOzf "$archive" package/bin/bun > "$staged"
  chmod 755 "$staged"
  mv "$staged" "$MAGPIE_BUN"
)

if [ -d /config/model-lab-runtime ]; then
  find /config/model-lab-runtime -maxdepth 1 -type f -name 'download.*' -mtime +7 -exec rm -f -- {} +
fi
if [ "$MAGPIE_BUN" = /config/model-lab-runtime/bun-1.5.0 ] && [ ! -e "$MAGPIE_BUN" ]; then
  install_bun
fi
if [ -z "${MAGPIE_WEB_KEY:-}" ]; then
  web_key_file=/config/model-lab-runtime/web-key
  mkdir -p /config/model-lab-runtime
  if [ -L "$web_key_file" ]; then
    echo 'Refusing a symlinked MAGPIE_WEB_KEY file' >&2
    exit 1
  fi
  if [ ! -s "$web_key_file" ]; then
    umask 077
    generated_key=$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')
    if [ "${#generated_key}" -ne 32 ]; then
      echo 'Unable to generate a valid MAGPIE_WEB_KEY' >&2
      exit 1
    fi
    if ! (set -C; printf '%s\n' "$generated_key" > "$web_key_file") 2>/dev/null; then
      if [ ! -s "$web_key_file" ]; then
        echo 'Unable to persist MAGPIE_WEB_KEY' >&2
        exit 1
      fi
    fi
  fi
  MAGPIE_WEB_KEY=$(cat "$web_key_file")
  if [ -z "$MAGPIE_WEB_KEY" ]; then
    echo 'Persisted MAGPIE_WEB_KEY is empty' >&2
    exit 1
  fi
  export MAGPIE_WEB_KEY
fi
"$MAGPIE_BUN" --version
plugin_config=/config/magpie/plugins.json
if [ -L "$plugin_config" ]; then
  echo 'Refusing a symlinked Magpie plugin configuration' >&2
  exit 1
fi
if [ -e "$plugin_config" ]; then
  if "$MAGPIE_BUN" /opt/magpie-model-lab/lib/docker-registration.mjs "$plugin_config" /opt/magpie-model-lab; then
    registration_status=0
  else
    registration_status=$?
  fi
  case "$registration_status" in
    0) ;;
    1) /magpie plugin add /opt/magpie-model-lab ;;
    *)
      echo 'Existing plugin configuration is invalid or Model Lab is disabled; inspect /config/magpie/plugins.json before restarting.' >&2
      exit 1 ;;
  esac
else
  /magpie plugin add /opt/magpie-model-lab
fi
if ! "$MAGPIE_BUN" /opt/magpie-model-lab/lib/docker-registration.mjs "$plugin_config" /opt/magpie-model-lab >/dev/null 2>&1; then
  echo 'Model Lab registration did not persist as an enabled plugin; inspect /config/magpie/plugins.json before restarting.' >&2
  exit 1
fi
exec /magpie "$@"
