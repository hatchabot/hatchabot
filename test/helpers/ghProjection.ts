// The gh shims pipe raw responses here. gh run list and pr view expose only
// the requested --json fields, then evaluate the caller's jq expression.
// gh api applies jq directly to the REST response.
export const ghProjection = `project() {
  local command="$1" fields="" filter="."
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --json) fields="$2"; shift ;;
      -q|--jq) filter="$2"; shift ;;
    esac
    shift
  done
  if [ -n "$fields" ]; then
    jq -c --arg fields "$fields" '
      def selected: with_entries(select(.key as $key | $fields | split(",") | index($key)));
      if type == "array" then map(selected) else selected end' | jq -r "$filter"
  else
    [ "$command" = api ] || return 1
    jq -r "$filter"
  fi
}`;
