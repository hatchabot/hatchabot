#!/bin/sh
# One connection in the throwaway browser container. Only these fixture URLs exist.
read -r method target protocol || exit 1
cr=$(printf '\r')
while IFS= read -r header && [ "$header" != "$cr" ] && [ -n "$header" ]; do :; done
status='200 OK'
cache='no-store'
case "$target" in
  /check.html) body=$(cat /w/console-cache/check.html) ;;
  /upgrade) touch /tmp/fixture-console-upgraded; body='Upgrade complete' ;;
  /v1/agents/a1/ui/chat\?*|/v1/agents/a1/console-ui/chat\?*)
    if [ -f /tmp/fixture-console-upgraded ]; then body='Verified console fixture'
    else body='Previous plugin page'; cache='private, max-age=3600'; fi ;;
  *) status='404 Not Found'; body='Unknown fixture path' ;;
esac
printf 'HTTP/1.1 %s\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: %s\r\nConnection: close\r\n\r\n%s' "$status" "$cache" "$body"
