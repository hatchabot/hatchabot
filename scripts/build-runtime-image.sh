#!/usr/bin/env bash
# Builds the per-agent runtime image, tagged with its OpenClaw version AND
# (unless NO_LATEST=1) retagged as :latest — which is what new provisions and
# Rebuild use. The upgrade flow is:
#
#   OPENCLAW_VERSION=X NO_LATEST=1 ./scripts/build-runtime-image.sh  # candidate
#   HATCHABOT_IMAGE=hatchabot-runtime:X npm run e2e:docker           # smoke it
#   docker tag hatchabot-runtime:X hatchabot-runtime:latest          # promote
#   → app shows "update available" per agent; Rebuild upgrades it, memory kept.
set -euo pipefail
[ -x "$(dirname "$0")/../.node/bin/node" ] && PATH="$(cd "$(dirname "$0")/.." && pwd)/.node/bin:$PATH" && export PATH  # a bundle install's own Node (install.sh)
cd "$(dirname "$0")/.."

# Default = the version the fleet is proven on (candidate/promote flow above
# is how this moves forward).
PINS="scripts/runtime-pins.mjs"
DEFAULT_OPENCLAW="$(sed -n 's/^ARG OPENCLAW_VERSION=//p' docker/Dockerfile.runtime | sed -n 1p)"
DEFAULT_OPENCLAW="$(node "$PINS" build-release "$DEFAULT_OPENCLAW")"
OPENCLAW_VERSION="$(node "$PINS" build-release "${OPENCLAW_VERSION:-}" "$DEFAULT_OPENCLAW")"
# Where the built image lands. Follows HATCHABOT_IMAGE when that is set, so a
# server pointed at another repo builds into the repo it actually reads
# (HATCHABOT_IMAGE_REPO still wins if someone sets it explicitly). Its digest
# goes first: a default pinned by digest was read as the repository
# "<name>@sha256", which no image can be tagged in (review of HB-1182;
# imageRepository, src/domain/imageRepository.ts).
REPO="${HATCHABOT_IMAGE_REPO:-$(printf '%s' "${HATCHABOT_IMAGE:-hatchabot-runtime:latest}" | sed -e 's/@[^/]*$//' -e 's/:[^:/]*$//')}"

# The image TAG is normally the OpenClaw version, but the image can change
# WITHOUT an OpenClaw bump — e.g. baking in the embedding provider, or new base
# packages. Those need their own tag so they don't clobber the proven
# :OPENCLAW_VERSION image and so an agent can pin one for a candidate run. Set
# IMAGE_TAG=2026.7.1-2-emb1 (etc.) for a content revision; it defaults to the
# OpenClaw version for the normal upgrade flow.
TAG_GIVEN="${IMAGE_TAG:-}"
IMAGE_TAG="${IMAGE_TAG:-${OPENCLAW_VERSION}}"

# Extra system packages ("the base image, plus tcpdump"). Space-separated apt
# names. An image with extras is never the plain version tag: it gets its own
# name, so a candidate with packages can never be mistaken for the standard one.
EXTRA_ARG=()
PLUS=""   # the tag's -plus-… part, when the packages named it
if [ -n "${EXTRA_PACKAGES:-}" ]; then
  # Never a "-" at the end of a name: that is apt's remove operator ("curl-"
  # removes curl). The app's rule (imageRecipe.ts APT_PACKAGE_NAME), HB-0972.
  # Each name judged, by bash's own match: grep judged the value a line at a
  # time and passed it when any line did, so a good first line let any second
  # one through ("jq", then "curl-"), and it was a printf piped to grep -q
  # under pipefail (HB-2020). Names on lines of their own are names still, as
  # an install's EXTRA_PACKAGES may hold them (they built, with an IMAGE_TAG
  # given): spaces, tabs and newlines all part names, and the list goes on
  # as one line, a space between names, as the app writes it. The app's
  # baseBuildTag reads the list the same way.
  APT_NAME='^[a-z0-9]([a-z0-9+.-]*[a-z0-9+])?$'
  PKGS=()
  while IFS=$' \t\n' read -r -a WORDS; do PKGS+=(${WORDS[@]+"${WORDS[@]}"}); done <<<"${EXTRA_PACKAGES}"
  [ "${#PKGS[@]}" -gt 0 ] || PKGS=("")
  for NAME in "${PKGS[@]}"; do
    if ! [[ "$NAME" =~ $APT_NAME ]]; then
      echo "EXTRA_PACKAGES must be space-separated apt package names (none ending in -, which removes a package)." >&2; exit 1
    fi
  done
  EXTRA_PACKAGES="${PKGS[*]}"
  EXTRA_ARG=(--build-arg "EXTRA_PACKAGES=${EXTRA_PACKAGES}")
  if [ "${IMAGE_TAG}" = "${OPENCLAW_VERSION}" ]; then
    # A + is no character of a tag (g++, libstdc++6): written p. The tag
    # docker refused, and the app's image name check after it (review of
    # HB-1346).
    NAMES="$(printf '%s' "${EXTRA_PACKAGES}" | tr ' +' '-p')"
    PLUS="-plus-$(printf '%s' "$NAMES" | cut -c1-40)"
    # A list longer than the tag shows ends in a checksum of all of it: two
    # lists alike for forty characters got one tag, and building the second
    # replaced the image agents had pinned for the first (audit, 2026-10-29).
    # So does one with a name that holds a character other than a-z, 0-9
    # and . (the names above hold only those, - and +): its names cannot be
    # read back from the tag, and "python3 pip" and "python3-pip" both
    # built -plus-python3-pip (HB-1346). Names of those alone keep their tag.
    case "${EXTRA_PACKAGES}" in *[-+]*) ODD=1 ;; *) ODD=0 ;; esac
    if [ "${#NAMES}" -gt 40 ] || [ "$ODD" = 1 ]; then
      PLUS="${PLUS}-$(printf '%s' "${EXTRA_PACKAGES}" | cksum | cut -d' ' -f1)"
    fi
    IMAGE_TAG="${OPENCLAW_VERSION}${PLUS}"
  fi
  BUILD_LOCAL=1   # a published image never carries someone's extra packages
fi
case "$IMAGE_TAG" in latest|derived-*) echo "IMAGE_TAG=$IMAGE_TAG is reserved (:latest moves only via promote; derived-* via image derive)." >&2; exit 1;; esac

# The memory search engine (docs/embedder-and-openclaw-port-design.md, step 4):
# baked into the image, or none — every agent on the image uses the machine's
# shared memory search service. From OpenClaw 2026.8 the plugin has no engine
# to bake, so those versions build `none` on their own. Leaving the engine out
# of a version that could bake it gives the image its own tag (-lite), so it
# is tried on one agent like any other candidate and never mistaken for the
# standard one. With packages too, -lite goes before them
# (<version>-lite-plus-<names>): left to the version tag alone, the packages
# had already renamed it, and the build with its engine and the one without
# wrote one tag, the second replacing the first (HB-1120). Before, not after:
# after, the names "jq" and "jq-lite" would meet again.
ENGINE_RULE="$(node "$PINS" embed-engine "${OPENCLAW_VERSION}")"
EMBED_ENGINE="${EMBED_ENGINE:-$ENGINE_RULE}"
case "$EMBED_ENGINE" in baked|none) ;; *) echo "EMBED_ENGINE must be baked or none." >&2; exit 1;; esac
if [ "$EMBED_ENGINE" = baked ] && [ "$ENGINE_RULE" = none ]; then
  echo "OpenClaw ${OPENCLAW_VERSION} has no embedding engine to bake (its plugin downloads one later)." >&2
  echo "Build it with EMBED_ENGINE=none: its agents use the shared memory search service." >&2
  exit 1
fi
if [ "$EMBED_ENGINE" = none ] && [ "$ENGINE_RULE" = baked ] && [ "$IMAGE_TAG" = "${OPENCLAW_VERSION}${PLUS}" ]; then
  IMAGE_TAG="${OPENCLAW_VERSION}-lite${PLUS}"
fi
# Another Node, plugin pins or plugins for the OpenClaw this release publishes
# make another image than the standard one: like extra packages and -lite, it
# gets its own tag, so it never takes the version tag agents pin (or pass for
# the standard image). For another OpenClaw these settings are how its image
# is made to build (the messages below say to set them): its tag stays.
CUSTOM=""
for v in LLAMA_CPP_PROVIDER_VERSION NODE_IMAGE CHANNEL_PLUGIN_VERSION BAKED_PLUGINS PLUGIN_INSTALL; do
  [ -z "${!v:-}" ] || CUSTOM="${CUSTOM}${v}=${!v} "
done
if [ -n "$CUSTOM" ] && [ -z "$TAG_GIVEN" ] && [ "${OPENCLAW_VERSION}" = "${DEFAULT_OPENCLAW}" ]; then
  IMAGE_TAG="${IMAGE_TAG}-custom-$(printf '%s' "$CUSTOM" | cksum | cut -d' ' -f1)"
fi
# The same settings, by their names in the image's build-inputs label (HB-0986):
# with IMAGE_TAG or without, the image says it was built with them, so another
# machine never takes it for the standard image of its OpenClaw.
SET_BY_HAND=""
for pair in NODE_IMAGE:node CHANNEL_PLUGIN_VERSION:channel-plugins BAKED_PLUGINS:plugins PLUGIN_INSTALL:plugin-install LLAMA_CPP_PROVIDER_VERSION:embed-plugin; do
  v="${pair%%:*}"
  [ -z "${!v:-}" ] || SET_BY_HAND="${SET_BY_HAND:+${SET_BY_HAND},}${pair#*:}"
done
if [ "${DRYRUN:-0}" = 1 ]; then
  echo "dry run: would build ${REPO}:${IMAGE_TAG} (OpenClaw ${OPENCLAW_VERSION}, engine ${EMBED_ENGINE})${SET_BY_HAND:+, set by hand: ${SET_BY_HAND}}"
  exit 0
fi

# The embedding plugin declares openclaw as a peerDependency, so its pin must
# move with OPENCLAW_VERSION (Dockerfile ARG LLAMA_CPP_PROVIDER_VERSION). The
# sanctioned upgrade flow only sets OPENCLAW_VERSION — pass the plugin pin
# through when given, and warn when an OpenClaw bump leaves it implicit so the
# stale-peer case is at least loud (audit 2026-09-02).
# Prefer the published multi-arch image (built by the release workflow) over a
# 20-minute local build: same Dockerfile, same pins. A version that isn't
# published (a fresh candidate) — or BUILD_LOCAL=1 — falls through to the
# local build below.
PUBLISHED="${HATCHABOT_IMAGE_REGISTRY:-ghcr.io/hatchabot/runtime}"
# The fleet default, as the app reads it (withTag, runtimeImages.ts): an image
# named with no tag or digest is its :latest.
FLEET="${HATCHABOT_IMAGE:-hatchabot-runtime:latest}"
case "$FLEET" in *@*) ;; *) case "${FLEET##*/}" in *:*) ;; *) FLEET="${FLEET}:latest" ;; esac ;; esac
# Its repository, as REPO's default above is read.
FLEET_REPO="$(printf '%s' "$FLEET" | sed -e 's/@[^/]*$//' -e 's/:[^:/]*$//')"
# A build that moves :latest moves the fleet default only while HATCHABOT_IMAGE
# names that :latest: one that pins another tag or a digest stays, and the
# words said "promoted" of a build its agents never follow (HB-1355).
moved_latest() {
  if [ "$FLEET" = "${REPO}:latest" ]; then echo "$1 ${REPO}:${IMAGE_TAG} (promoted to :latest)"; return; fi
  echo "$1 ${REPO}:${IMAGE_TAG} (moved ${REPO}:latest; the fleet default stays ${HATCHABOT_IMAGE:-hatchabot-runtime:latest})"
  # Built outside the fleet's repository (HATCHABOT_IMAGE_REPO set by hand),
  # it is tagged into it to be used, as hatchabot upgrade-image says: a line
  # here with another way made one run say three (review of HB-1386).
  [ "$REPO" != "$FLEET_REPO" ] || echo "  To make it the fleet default, set HATCHABOT_IMAGE in .env to ${REPO}:${IMAGE_TAG} and restart Hatchabot."
}
# A pulled image, under this script's names. Checked first as an image built
# here is (below, HB-1326): it runs as node and says what it was built from
# (its build-inputs label), or it takes no tag (HB-1511). The image a release
# manifest names is built by that release from this Dockerfile, which sets
# both (the label from v2.191.0 on); the legacy path below is for a release
# before manifests, which a v2.159.0-or-later release such as this one never
# reaches (release-manifest.sh refuses one without a manifest).
use_pulled() {
  local facts runs_as inputs
  facts="$(docker image inspect --format '{{.Config.User}}|{{ index .Config.Labels "org.hatchabot.build-inputs" }}' "$1" 2>/dev/null || true)"
  runs_as="${facts%%|*}"; inputs="${facts#*|}"
  if [ "$runs_as" != node ]; then
    echo "✗ The published image $1 would run as '${runs_as:-root}', not node, which the agents' volumes and Claude Code need. Not using it." >&2
    echo "  Build it from source instead: BUILD_LOCAL=1 ./scripts/build-runtime-image.sh" >&2
    exit 1
  fi
  case "$inputs" in
    v1\;openclaw=*) ;;
    *)
      echo "✗ The published image $1 carries no build-inputs label (org.hatchabot.build-inputs), so no machine could tell what it was built from. Not using it." >&2
      echo "  Build it from source instead: BUILD_LOCAL=1 ./scripts/build-runtime-image.sh" >&2
      exit 1 ;;
  esac
  docker tag "$1" "${REPO}:${IMAGE_TAG}"
  if [ "${NO_LATEST:-0}" != "1" ]; then docker tag "${REPO}:${IMAGE_TAG}" "${REPO}:latest"; moved_latest Pulled; else echo "Pulled ${REPO}:${IMAGE_TAG} (candidate — :latest untouched)"; fi
  exit 0
}
# Legacy: a release made before release manifests (before v2.159.0). Its
# images are found by tag, and accepted when their version label says the
# OpenClaw asked for.
legacy_published() {
  # The per-release tag (vX.Y.Z) is never rewritten; the version tag moves with every release.
  RELEASE_TAG="$(git describe --tags --exact-match 2>/dev/null || true)"
  # The per-release image bakes the Dockerfile's DEFAULT OpenClaw. It is only
  # the right image when that is the version asked for: a candidate for a
  # newer OpenClaw once pulled it, got the old version, and was tagged as the
  # new one (2026-09-18). So: release tag only on a version match, and every
  # pulled image must prove its version by its label before it is accepted.
  [ "${OPENCLAW_VERSION}" = "${DEFAULT_OPENCLAW}" ] || RELEASE_TAG=""
  PULLED=""
  for cand in ${RELEASE_TAG:+"${PUBLISHED}:${RELEASE_TAG}"} "${PUBLISHED}:${OPENCLAW_VERSION}"; do
    # Ask before pulling. Not every release publishes its own image, and a
    # plain `docker pull` on a missing tag prints a red "Error response from
    # daemon: … not found" — which, on a first install, is the first thing a
    # new user ever sees from Hatchabot, right before it works perfectly.
    if ! docker manifest inspect "$cand" >/dev/null 2>&1; then
      echo "No image published as ${cand} — trying the next one."
      continue
    fi
    echo "Trying the published image ${cand}…"
    if docker pull "$cand"; then
      HAS="$(docker inspect "$cand" --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' 2>/dev/null || true)"
      if [ "$HAS" = "${OPENCLAW_VERSION}" ]; then PULLED="$cand"; break; fi
      echo "  …that image carries OpenClaw ${HAS:-unknown}, not ${OPENCLAW_VERSION}; not using it."
    fi
  done
  if [ -n "$PULLED" ]; then use_pulled "$PULLED"; fi
  echo "Not published (or offline) — building locally instead."
}
# A build asked to differ from the release's image (another Node, plugin
# pins or plugins) is made here: the published image carries none of it, and
# was pulled in its place while the build said it was done (audit, 2026-10-29).
for v in LLAMA_CPP_PROVIDER_VERSION NODE_IMAGE CHANNEL_PLUGIN_VERSION BAKED_PLUGINS PLUGIN_INSTALL; do
  if [ -n "${!v:-}" ] && [ "${BUILD_LOCAL:-0}" != "1" ]; then
    echo "${v} is set, and the published image is built without it — building locally."
    BUILD_LOCAL=1
  fi
done
if [ "${BUILD_LOCAL:-0}" != "1" ] && [ "${IMAGE_TAG}" = "${OPENCLAW_VERSION}" ] && [ "${EMBED_ENGINE}" = "${ENGINE_RULE}" ]; then
  # This install's release, and what it vouches for (#47, 2026-10-10): a
  # release with a manifest (v2.159.0 on) names its runtime image by digest,
  # and only that image is pulled — a tag can be moved, a digest cannot, and
  # a version label is no proof of content. Its label must still agree.
  RELEASE="v$(sed -nE 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' package.json | sed -n 1p)"
  MRC=0; PIN="$(./scripts/release-manifest.sh image "$RELEASE")" || MRC=$?
  case "$MRC" in
    0)
      PIN_REF="${PIN%% *}"; PIN_OPENCLAW="${PIN#* }"
      # A mirror serves the same digest: content-addressed, it cannot differ.
      [ -z "${HATCHABOT_IMAGE_REGISTRY:-}" ] || PIN_REF="${HATCHABOT_IMAGE_REGISTRY}@${PIN_REF#*@}"
      if [ "$PIN_OPENCLAW" != "$OPENCLAW_VERSION" ]; then
        echo "Release $RELEASE publishes the image for OpenClaw $PIN_OPENCLAW only, not $OPENCLAW_VERSION — building locally."
      else
        echo "Pulling release $RELEASE's runtime image by its digest (${PIN_REF})…"
        if docker pull "$PIN_REF"; then
          HAS="$(docker inspect "$PIN_REF" --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' 2>/dev/null || true)"
          if [ "$HAS" != "$OPENCLAW_VERSION" ]; then
            echo "✗ The image release $RELEASE's manifest names carries OpenClaw ${HAS:-unknown}, not ${OPENCLAW_VERSION} as the manifest says. Not using it." >&2
            echo "  Build it from source instead: BUILD_LOCAL=1 ./scripts/build-runtime-image.sh" >&2
            exit 1
          fi
          use_pulled "$PIN_REF"
        fi
        echo "Could not pull it (offline?) — building locally instead."
      fi ;;
    10) legacy_published ;;
    3) echo "Could not fetch the release manifest of $RELEASE (offline?) — building locally instead." ;;
    *)
      echo "✗ Not pulling a published image: the release manifest of $RELEASE is refused (above)." >&2
      echo "  Build it from source instead: BUILD_LOCAL=1 ./scripts/build-runtime-image.sh" >&2
      exit 1 ;;
  esac
fi
# The embedding plugin is published in step with OpenClaw and declares it as a
# peer, so a newer OpenClaw needs a newer plugin. Given explicitly, use that;
# for the proven default, keep the Dockerfile's pin; otherwise take the newest
# plugin release that is not newer than this OpenClaw.
PLUGIN_ARG=()
if [ "${EMBED_ENGINE}" = none ]; then
  : # nothing to pin: the plugin is not baked
elif [ -n "${LLAMA_CPP_PROVIDER_VERSION:-}" ]; then
  PLUGIN_ARG=(--build-arg "LLAMA_CPP_PROVIDER_VERSION=${LLAMA_CPP_PROVIDER_VERSION}")
elif [ "${OPENCLAW_VERSION}" != "${DEFAULT_OPENCLAW}" ]; then
  LIST="$(npm view @openclaw/llama-cpp-provider versions --json 2>/dev/null || true)"
  PICK="$(node "$PINS" plugin "${OPENCLAW_VERSION}" "${LIST:-[]}" 2>/dev/null || true)"
  if [ -n "$PICK" ]; then
    echo "Embedding plugin for OpenClaw ${OPENCLAW_VERSION}: ${PICK}"
    PLUGIN_ARG=(--build-arg "LLAMA_CPP_PROVIDER_VERSION=${PICK}")
  else
    echo "⚠ Couldn't work out the embedding plugin for OpenClaw ${OPENCLAW_VERSION};" >&2
    echo "  keeping the Dockerfile's pin. Set LLAMA_CPP_PROVIDER_VERSION if the build fails on it." >&2
  fi
fi

# Slack and Discord plugins are published in step with OpenClaw, like the
# embedding plugin. The Dockerfile's pin fits the proven default; other
# versions get the newest release not newer than that OpenClaw.
CHANNEL_ARG=()
if [ -n "${CHANNEL_PLUGIN_VERSION:-}" ]; then
  CHANNEL_ARG=(--build-arg "CHANNEL_PLUGIN_VERSION=${CHANNEL_PLUGIN_VERSION}")
elif [ "${OPENCLAW_VERSION}" != "${DEFAULT_OPENCLAW}" ]; then
  LIST="$(npm view @openclaw/slack versions --json 2>/dev/null || true)"
  PICK="$(node "$PINS" plugin "${OPENCLAW_VERSION}" "${LIST:-[]}" 2>/dev/null || true)"
  if [ -n "$PICK" ]; then
    echo "Slack/Discord plugins for OpenClaw ${OPENCLAW_VERSION}: ${PICK}"
    CHANNEL_ARG=(--build-arg "CHANNEL_PLUGIN_VERSION=${PICK}")
  fi
fi

# From OpenClaw 2026.8 the web-search plugin (duckduckgo) is not bundled any
# more; bake it, published in step with OpenClaw like the channel plugins.
BAKED_ARG=()
if [ -n "${BAKED_PLUGINS:-}" ]; then
  BAKED_ARG=(--build-arg "BAKED_PLUGINS=${BAKED_PLUGINS}")
elif [ "$ENGINE_RULE" = none ]; then
  # brave too: OpenClaw installs it into the volume when a Brave key is set, and
  # a 2026.7 copy drifts on 2026.9 — the seed reinstalls it from the cache.
  BAKED_ARG=(--build-arg "BAKED_PLUGINS=duckduckgo=@openclaw/duckduckgo-plugin,brave=@openclaw/brave-plugin")
fi

# 2026.8+ refuses linked channel plugins anything keyed (its plugin trust
# model): those images bake an npm cache and agents install from it (offline).
INSTALL_ARG=()
if [ "$ENGINE_RULE" = none ]; then
  INSTALL_ARG=(--build-arg "PLUGIN_INSTALL=${PLUGIN_INSTALL:-npm}")
elif [ -n "${PLUGIN_INSTALL:-}" ]; then
  INSTALL_ARG=(--build-arg "PLUGIN_INSTALL=${PLUGIN_INSTALL}")
fi

# Node.js: OpenClaw raises its floor over time (2026.9 needs 24.16+). Read what
# this version asks for and take the lowest Node line that fits, so the proven
# default stays on the line it was proven on.
NODE_ARG=()
if [ -n "${NODE_IMAGE:-}" ]; then
  NODE_ARG=(--build-arg "NODE_IMAGE=${NODE_IMAGE}")
elif [ "${OPENCLAW_VERSION}" != "${DEFAULT_OPENCLAW}" ]; then
  NEEDS="$(npm view "openclaw@${OPENCLAW_VERSION}" engines.node 2>/dev/null || true)"
  if [ -n "$NEEDS" ]; then
    echo "OpenClaw ${OPENCLAW_VERSION} needs Node.js ${NEEDS}"
    for major in 22 24 26; do
      img="node:${major}-slim"
      docker pull -q "$img" >/dev/null 2>&1 || true   # the line's newest patch; offline keeps the local copy
      has="$(docker run --rm --network none "$img" node --version 2>/dev/null || true)"
      if [ -n "$has" ] && node "$PINS" node-ok "$NEEDS" "$has"; then
        echo "Building on ${img} (Node.js ${has})"
        NODE_ARG=(--build-arg "NODE_IMAGE=${img}")
        break
      fi
    done
    if [ "${#NODE_ARG[@]}" -eq 0 ]; then
      echo "✗ No Node.js line here (22, 24, 26) fits '${NEEDS}'. Set NODE_IMAGE to one that does." >&2
      exit 1
    fi
  fi
fi

# The image the tag names now, if any: a rebuild under an existing tag moves
# the tag to the new image, and a new image that failed the check below was
# removed with the tag — leaving the previous, good image with no name, and
# every agent pinned to the tag unable to rebuild (review, 2026-10-09).
PREV_ID="$(docker image inspect --format '{{.Id}}' "${REPO}:${IMAGE_TAG}" 2>/dev/null || true)"
docker build \
  --build-arg "OPENCLAW_VERSION=${OPENCLAW_VERSION}" \
  --build-arg "EMBED_ENGINE=${EMBED_ENGINE}" \
  --build-arg "SET_BY_HAND=${SET_BY_HAND}" \
  ${PLUGIN_ARG[@]+"${PLUGIN_ARG[@]}"} \
  ${NODE_ARG[@]+"${NODE_ARG[@]}"} \
  ${CHANNEL_ARG[@]+"${CHANNEL_ARG[@]}"} \
  ${BAKED_ARG[@]+"${BAKED_ARG[@]}"} \
  ${INSTALL_ARG[@]+"${INSTALL_ARG[@]}"} \
  ${EXTRA_ARG[@]+"${EXTRA_ARG[@]}"} \
  -t "${REPO}:${IMAGE_TAG}" \
  -f docker/Dockerfile.runtime \
  docker/

# A built image that is not used: removed, and the tag given back to the
# image it named before this build, if any. The same image as before the
# build is what was there: left as it was.
not_used() {
  echo "✗ $1 Removing it." >&2
  NEW_ID="$(docker image inspect --format '{{.Id}}' "${REPO}:${IMAGE_TAG}" 2>/dev/null || true)"
  if [ -z "$PREV_ID" ] || [ "$NEW_ID" != "$PREV_ID" ]; then
    docker rmi "${REPO}:${IMAGE_TAG}" >/dev/null 2>&1 || true
    if [ -n "$PREV_ID" ] && docker tag "$PREV_ID" "${REPO}:${IMAGE_TAG}" >/dev/null 2>&1; then
      echo "  ${REPO}:${IMAGE_TAG} names the image it named before this build again." >&2
    fi
  fi
  exit 1
}

# Trust, but verify: the image must actually run the version it is named for —
# one word of its version line, exactly. Found anywhere in the line, OpenClaw
# 2026.9.80 passed for 2026.9.8 (audit, 2026-10-29).
# Its own exit status kept: `| sed -n 1p || true` took the version line of a
# --version that failed for one that passed (HB-2020).
RUNS_STATUS=0
RUNS="$(docker run --rm --network none --entrypoint openclaw "${REPO}:${IMAGE_TAG}" --version 2>/dev/null)" || RUNS_STATUS=$?
RUNS="$(sed -n 1p <<<"$RUNS")" || RUNS=""
# Its words read whole, then looked in: piped to grep -q, which goes at its
# first match, the sed still writing a long line's rest died of SIGPIPE under
# pipefail, and the image read as running another version (HB-2020; HB-0502
# in the promote script).
# A read that fails is no version, as before: the image is not used (not an
# exit under set -e that left it).
RUN_WORDS="$(tr -s ' \t' '\n\n' <<<"$RUNS" | sed -e 's/^[(v]*//' -e 's/[),;:]*$//')" || RUN_WORDS=""
if [ "$RUNS_STATUS" -ne 0 ]; then
  not_used "${REPO}:${IMAGE_TAG} runs '${RUNS:-nothing}', and its openclaw --version exited ${RUNS_STATUS}: not a working OpenClaw ${OPENCLAW_VERSION}."
elif ! grep -qxF -- "${OPENCLAW_VERSION}" <<<"$RUN_WORDS"; then
  not_used "${REPO}:${IMAGE_TAG} runs '${RUNS:-nothing}', not OpenClaw ${OPENCLAW_VERSION}."
fi
# And as a derived image's and a recipe's build are checked (useBuiltImage,
# HB-1326): it runs as node, which the agents' volumes and Claude Code need,
# and says what it was built from (its build-inputs label), which another
# machine matches it by. This Dockerfile sets both; one edited so it does not
# made an image every agent on it would fail with, or one no other machine
# could tell from the standard image of its OpenClaw.
FACTS="$(docker image inspect --format '{{.Config.User}}|{{ index .Config.Labels "org.hatchabot.build-inputs" }}' "${REPO}:${IMAGE_TAG}" 2>/dev/null || true)"
RUNS_AS="${FACTS%%|*}"; INPUTS="${FACTS#*|}"
if [ "$RUNS_AS" != node ]; then
  not_used "${REPO}:${IMAGE_TAG} would run as '${RUNS_AS:-root}', not node: docker/Dockerfile.runtime must end with USER node."
fi
case "$INPUTS" in
  v1\;openclaw=*) ;;
  *) not_used "${REPO}:${IMAGE_TAG} carries no build-inputs label (org.hatchabot.build-inputs), so no machine could tell what it was built from: docker/Dockerfile.runtime must set it." ;;
esac

if [ "${NO_LATEST:-0}" != "1" ]; then
  docker tag "${REPO}:${IMAGE_TAG}" "${REPO}:latest"
  moved_latest Built
else
  echo "Built ${REPO}:${IMAGE_TAG} (candidate — :latest untouched)"
fi
