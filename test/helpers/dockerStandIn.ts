import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DockerReplies {
  commands?: string;
  stdin?: string;
  rm?: string;
  run?: string;
  ps?: string;
  inspect?: string;
}

/**
 * A docker executable that records argv and keeps each container's status,
 * volume, mount mode and one-shot label on disk (`state|vol|rw|label`). Its
 * `ps` lists as Docker does: by `--filter volume=`, by `--filter status=`
 * (repeated ones or'ed), and only running ones without `-a` or a status
 * filter (S14 review 1 #2); a format that reads the one-shot label gets it,
 * and the container's state after it when the format asks for it.
 */
export function writeDockerStandIn(dir: string, over: DockerReplies = {}) {
  const bin = join(dir, 'docker');
  const log = join(dir, 'argv.log');
  const containers = join(dir, 'containers');
  mkdirSync(containers, { recursive: true });
  writeFileSync(bin, `#!/usr/bin/env bash
[ "$1" = -H ] && shift 2 # a runner's: logged as a local call
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
C=${JSON.stringify(containers)}
name=; vol=; rw=true; vf=; st=; all=; prev=; fmt=
for a in "$@"; do
  case "$prev" in
    --name) name=$a ;; --format) fmt=$a ;;
    -v) [ -n "$vol" ] || { vol=\${a%%:*}; case "$a" in *:ro) rw=false ;; esac; } ;; # the first mount: the agent's volume
    --filter) case "$a" in volume=*) vf=\${a#volume=} ;; status=*) st="$st \${a#status=}" ;; esac ;;
  esac
  case "$a" in -a|-aq|--all) all=1 ;; esac
  prev=$a
done
field() { cut -d"|" -f"$1" "$2"; }
# Whether ps lists this container file: its volume, its status, and without -a or a status filter only a running one.
listed() {
  [ -z "$vf" ] || [ "$(field 2 "$1")" = "$vf" ] || return 1
  if [ -n "$st" ]; then case "$st " in *" $(field 1 "$1") "*) ;; *) return 1 ;; esac
  elif [ -z "$all" ]; then [ "$(field 1 "$1")" = running ] || return 1; fi
}
${over.commands ?? ''}
case "$1" in
  volume) exit 0 ;;
  ps)
    ${over.ps ?? ':'}
    for f in "$C"/*; do
      [ -f "$f" ] && listed "$f" || continue; n=\${f##*/}
      case "$fmt" in
        *'.Label "hatchabot.oneshot"'*'.State'*) echo "$n|$(field 4 "$f")|$(field 1 "$f")" ;;
        *'.Label "hatchabot.oneshot"'*) echo "$n|$(field 4 "$f")" ;;
        *) echo "$n|$(field 1 "$f")" ;;
      esac
    done ;;
  container)
    ${over.inspect ?? ':'}
    shift 4; gone=0
    for n in "$@"; do
      [ -f "$C/$n" ] || { echo "Error: No such container: $n" >&2; gone=1; continue; }
      case "$fmt" in *.Mounts*) echo "/$n|$(field 3 "$C/$n")" ;; *) echo "$(field 1 "$C/$n")|2026-11-06T08:00:00Z" ;; esac
    done
    exit $gone ;;
  rm) ${over.rm ?? 'for n in "$@"; do case "$n" in rm|-f) ;; *) rm -f "$C/$n" ;; esac; done'} ;;
  run) printf 'running|%s|%s\\n' "$vol" "$rw" > "$C/$name"; case " $* " in *" -i "*) ${over.stdin ?? 'cat >/dev/null'} ;; esac; ${over.run ?? ':'}; rm -f "$C/$name" ;;
esac
exit 0
`, { mode: 0o755 });
  return bin;
}
