#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
interop_tmp=$(mktemp -d "${TMPDIR:-/tmp}/oc-traff-interop.XXXXXX")
trap 'rm -rf "$interop_tmp"' EXIT
mkdir -p "$interop_tmp/jars" "$interop_tmp/classes" "$interop_tmp/feeds"

# Pinned independent reader and its declared runtime dependencies; never install into the workspace.
git clone --quiet https://gitlab.com/traffxml/libtraff.git "$interop_tmp/libtraff"
git -C "$interop_tmp/libtraff" checkout --quiet ae6e2ae72c6950949864306d64dabd8091bd0f15
# Maven Central sometimes answers 429 to shared CI runners. curl waits longer
# before each retry, or as long as the server asks. A dropped or stalled
# transfer is tried again too.
download() {
  curl --fail --silent --show-error --location \
    --max-time 60 --retry 6 --retry-all-errors --retry-max-time 180 "$1" -o "$2"
}
download https://repo.maven.apache.org/maven2/org/simpleframework/simple-xml/2.7.1/simple-xml-2.7.1.jar \
  "$interop_tmp/jars/simple-xml.jar"
download https://repo.maven.apache.org/maven2/org/slf4j/slf4j-api/1.7.12/slf4j-api-1.7.12.jar \
  "$interop_tmp/jars/slf4j-api.jar"
node --input-type=module - "$interop_tmp" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
for (const [name, expected] of [
  ["simple-xml", "7a43d2d5e488e0dac57a6de0284df4413a4733365239649309c4b693f4e429f9"],
  ["slf4j-api", "0aee9a77a4940d72932b0d0d9557793f872e66a03f598e473f45e7efecdccf99"],
]) {
  const actual = createHash("sha256").update(readFileSync(`${process.argv[2]}/jars/${name}.jar`)).digest("hex");
  if (actual !== expected) throw new Error(`${name}: dependency digest mismatch`);
}
JS
find "$interop_tmp/libtraff/src" -name '*.java' -exec printf '"%s"\n' {} \; > "$interop_tmp/sources.txt"
java_bin="${JAVA_HOME:+$JAVA_HOME/bin/}"
"${java_bin}javac" -cp "$interop_tmp/jars/*" -d "$interop_tmp/classes" \
  @"$interop_tmp/sources.txt" scripts/traff-interop/CheckTraff.java

# CoMaps traffic branch and its exact pugixml submodule. Keep the upstream
# reader and timestamp parser unmodified, including their rejection paths.
# The project's GitHub mirror serves them; the checksums hold for either host.
comaps=86d1614f408456c5120a448dc26455dbeadbc8c7
pugi=caade5a28aad86b92a4b5337a9dc70c4ba73c5eb
native="$interop_tmp/comaps"
mkdir -p "$native"/{traffxml,traffic,pugi,base,geometry,indexer}
while read -r hash path; do
  case "$path" in
    pugi/*) url="https://raw.githubusercontent.com/zeux/pugixml/$pugi/src/${path#pugi/}" ;;
    *) url="https://raw.githubusercontent.com/comaps/comaps/$comaps/libs/$path" ;;
  esac
  download "$url" "$native/$path"
  (cd "$native" && printf '%s  %s\n' "$hash" "$path" | shasum -a 256 -c -)
done < scripts/traff-interop/comaps.sha256

# Stand in for app-only headers. CoMapsPlatform supplies only the platform
# types needed to compile without linking the offline map engine or UI.
touch "$native"/base/{logging,assert,exception,macros,string_utils}.hpp \
  "$native"/geometry/{latlon,rect2d}.hpp "$native"/indexer/{data_source,mwm_set}.hpp \
  "$native"/{defines.hpp,private.h,traffic/traffic_info.hpp}
boost=()
if [[ "$(uname)" == Darwin ]] && command -v brew >/dev/null; then
  prefix=$(brew --prefix boost)
  boost=(-I"$prefix/include" -L"$prefix/lib")
fi
"${CXX:-c++}" -std=c++20 -I"$native" -I"$native/pugi" "${boost[@]}" \
  -include scripts/traff-interop/CoMapsPlatform.hpp \
  "$native/traffxml/traff_model_xml.cpp" "$native/traffic/iso_time.cpp" \
  "$native/pugi/pugixml.cpp" scripts/traff-interop/CheckCoMaps.cpp \
  -lboost_regex -o "$native/check"

# Post client-generated XML to the Fastify route, then read the responses in both clients.
"$native/check" --filter > "$interop_tmp/feeds/comaps-filter.xml"
"${java_bin}java" -cp "$interop_tmp/classes:$interop_tmp/jars/*" CheckTraff "$interop_tmp/feeds" --requests
pnpm exec tsx scripts/traff-interop/fixtures.ts "$interop_tmp/feeds"
"${java_bin}java" -cp "$interop_tmp/classes:$interop_tmp/jars/*" CheckTraff "$interop_tmp/feeds"
"$native/check" "$interop_tmp/feeds"
