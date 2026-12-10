#!/usr/bin/env bash
set -euo pipefail
umask 077

repository=patrickchin/puptime
base=1680135d0f42e6c209e21beb33e2c085a5a5d364
oldTree=01a505afe8d49e1e533f8f93af0afada97b4c93c
newTree=93356c98304f3dc6615bd1d246e00d5b4aa58407
driver=$(pwd -P)
scriptDir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/puptime-build35.XXXXXXXX")
scratch=$(cd "$scratch" && pwd -P)
stage=source-reconstruction
device=
cleanup() {
  local status=$?
  if [[ -n "$device" ]]; then
    xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
    if ! xcrun simctl delete "$device" >/dev/null 2>&1; then
      echo 'Task simulator cleanup failed.'
      status=1
    fi
  fi
  printf 'Stage %s, exit %s\n' "$stage" "$status"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Reconstruct both full release trees using already-public Git objects. Each
# altered blob and each completed tree must match the recorded release cut.
index_blob() {
  local blob=$1 path=$2 actual
  if ! git cat-file -e "$blob^{blob}" 2>/dev/null; then
    actual=$(gh api "repos/$repository/git/blobs/$blob" --jq .content | base64 -d | git hash-object -w --stdin)
    test "$actual" = "$blob"
  fi
  git update-index --add --cacheinfo "100644,$blob,$path"
}
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$base" >"$scratch/source-fetch.log" 2>&1
fi
export GIT_INDEX_FILE="$scratch/source-index"
git read-tree "$base"
git apply --cached --unidiff-zero "$scriptDir/fixtures/ios-build35-launcher.patch"
index_blob 5d345578dadd767cf767da48f9ab576ce3d3bcf7 assets/launcher-icon.png
test "$(git write-tree)" = "$oldTree"
index_blob d7de141df571774a532f43d350b9d054affefde7 assets/launcher-icon.png
test "$(git write-tree)" = "$newTree"
unset GIT_INDEX_FILE GH_TOKEN GITHUB_TOKEN
test "$(git diff --name-only "$oldTree" "$newTree")" = assets/launcher-icon.png
printf 'Exact source trees verified, 34 %s and 35 %s\n' "$oldTree" "$newTree"
if [[ "${1:-}" = --inspect-trees ]]; then exit 0; fi
test "${GITHUB_REPOSITORY:-}" = "$repository"

storeDir="$(cd "$RUNNER_TEMP" && pwd -P)/puptime-build35-runtime-apps"
mkdir -p "$scratch/runtime"
git archive "$oldTree" | tar -xf - -C "$scratch/runtime"
cd "$scratch/runtime"
export CI=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1
export EXPO_PUBLIC_CLOUD_API_URL=https://127.0.0.1:48821
export EXPO_PUBLIC_APP_POSTHOG_KEY='' EXPO_PUBLIC_POSTHOG_KEY=''
export PUPTIME_ACCOUNT_PORT=48821 PUPTIME_BUILD35_ARTIFACTS="$storeDir"
stage=install-locked-dependencies
npm ci --no-audit --no-fund >"$scratch/npm.log" 2>&1

pod_failure_category() {
  local log=$1
  if grep -Eqi 'checksum mismatch|[Ss][Hh][Aa][0-9]* mismatch|certificate verify failed|SSL certificate problem' "$log"; then
    printf 'integrity-or-trust'
  elif grep -Eqi 'could not find compatible versions|unable to find a specification|lockfile would change|deployment mode' "$log"; then
    printf 'dependency-resolution'
  elif grep -Eqi 'could not resolve host|could not resolve hostname|failed to connect|unable to connect|operation timed out|connection timed out|connection reset by peer|TLS handshake timeout|HTTP([ /][0-9.]+)?[ :]+(408|429|500|502|503|504)|curl: \((6|7|18|28|52|55|56|92)\)' "$log"; then
    printf 'dependency-download'
  elif grep -Eqi 'invalid .Podfile|invalid .podspec' "$log"; then
    printf 'native-configuration'
  else
    printf 'unclassified'
  fi
}

install_pods() {
  local attempt status category log
  local args=(install --project-directory=ios)
  stage=pods
  for attempt in 1 2; do
    log="$scratch/pods-$attempt.log"
    if COCOAPODS_DISABLE_STATS=true pod "${args[@]}" >"$log" 2>&1; then
      printf 'CocoaPods install completed on attempt %s.\n' "$attempt"
      return
    else
      status=$?
    fi
    category=$(pod_failure_category "$log")
    printf 'CocoaPods failure category %s, exit %s, attempt %s.\n' "$category" "$status" "$attempt"
    if [[ "$category" != dependency-download || "$attempt" = 2 ]]; then
      return "$status"
    fi
    # Keep partial downloads and any resolved lockfile. Changing dependency
    # versions or refreshing spec indexes cannot fix a failed transfer.
    if [[ -s ios/Podfile.lock ]]; then args+=(--deployment); fi
    sleep 12
  done
}

product="$scratch/derived/Build/Products/Release-iphonesimulator/Puptime.app"
compile() {
  local build=$1 plist status category log
  stage="native-version-$build"
  for plist in ios/Puptime/Info.plist ios/ExpoWidgetsTarget/Info.plist ios/PuptimeQuickLogNotification/Info.plist; do
    plutil -replace CFBundleVersion -string "$build" "$plist"
  done
  if [[ "$build" = 34 ]]; then install_pods; fi
  stage="compile-$build"
  log="$scratch/xcode-$build.log"
  if xcodebuild -workspace ios/Puptime.xcworkspace -scheme Puptime \
    -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath "$scratch/derived" -jobs 2 \
    CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- build >"$log" 2>&1; then
    printf 'Xcode finished compiling Simulator %s.\n' "$build"
  else
    status=$?
    category=unclassified
    if grep -qi 'unable to find a destination' "$log"; then
      category=destination-unavailable
    elif grep -Eqi 'does not exist|does not contain a scheme' "$log"; then
      category=project-input-unavailable
    elif grep -Eqi 'signing requires|provisioning profile' "$log"; then
      category=signing
    elif grep -Eqi '(^error:|fatal error:)' "$log"; then
      category=compiler-error
    fi
    printf 'Xcode failure category %s.\n' "$category"
    return "$status"
  fi
  test "$(plutil -extract CFBundleVersion raw -o - "$product/Info.plist")" = "$build"
  ditto "$product" "$storeDir/$build/Puptime.app"
  codesign --verify --deep --strict "$storeDir/$build/Puptime.app" >>"$scratch/xcode-$build.log" 2>&1
  printf 'Compiled Simulator %s and verified its signature.\n' "$build"
}

if [[ "${PUPTIME_BUILD35_CACHE_HIT:-}" != true ]]; then
  if [[ -e "$storeDir" ]]; then mv "$storeDir" "$scratch/nonexact-cache"; fi
  mkdir -p "$storeDir"/{34,35}
  stage=native-config-34
  npx expo prebuild --platform ios --no-install >"$scratch/prebuild-34.log" 2>&1
  compile 34

  # Expo prebuild regenerates internal extension target IDs. Render the candidate
  # icon separately so the CocoaPods project and DerivedData can be reused.
  stage=native-config-35
  mkdir "$scratch/candidate"
  git -C "$driver" archive "$newTree" | tar -xf - -C "$scratch/candidate"
  ln -s "$scratch/runtime/node_modules" "$scratch/candidate/node_modules"
  (cd "$scratch/candidate" && npx expo prebuild --platform ios --no-install) >"$scratch/prebuild-35.log" 2>&1
  cp "$scratch/candidate/assets/launcher-icon.png" assets/launcher-icon.png
  test "$(git hash-object --stdin < assets/launcher-icon.png)" = d7de141df571774a532f43d350b9d054affefde7
  icon=ios/Puptime/Images.xcassets/AppIcon.appiconset/App-Icon-1024x1024@1x.png
  if cmp -s "$icon" "$scratch/candidate/$icon"; then
    echo "The generated candidate icon unexpectedly matches build 34."
    exit 1
  fi
  cp "$scratch/candidate/$icon" "$icon"
  compile 35
fi

# Verify both app bundles before using or storing them. Cache only these
# pre-install, loopback-configured binaries, never Simulator storage or logs.
cp "$driver/scripts/"{verify-native-guest-account,verify-ios-build35-inputs}.mjs scripts/
stage=validate-simulator-apps
node --input-type=module - "$storeDir" <<'JS' >"$scratch/validate-apps.log" 2>&1
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {inspectBuild35SimulatorInputs} from './scripts/verify-ios-build35-inputs.mjs';
inspectBuild35SimulatorInputs(process.argv[2],process.env.EXPO_PUBLIC_CLOUD_API_URL,
  path=>createHash('sha256').update(readFileSync(path)).digest('hex'));
JS
echo 'Both Simulator apps passed fixture input validation.'
echo 'PUPTIME_BUILD35_CACHE_VERIFIED=true' >>"$GITHUB_ENV"
# Apply only the earlier verified test-driver adjustments after compilation.
git apply --unidiff-zero "$scriptDir/fixtures/ios-build35-verified-flows.patch"
runtime=$(xcrun simctl list runtimes -j | jq -er '[.runtimes[] | select(.isAvailable and (.identifier | contains("iOS-26")))][-1].identifier')
failed=0
for scenario in signed-in signed-out; do
  stage="simulator-$scenario"
  device=$(xcrun simctl create "Puptime Account Build 35 QA $scenario $GITHUB_RUN_ID" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro "$runtime")
  xcrun simctl boot "$device" >"$scratch/boot-$scenario.log" 2>&1
  xcrun simctl bootstatus "$device" -b >>"$scratch/boot-$scenario.log" 2>&1
  xcrun simctl install "$device" "$storeDir/34/Puptime.app" >>"$scratch/boot-$scenario.log" 2>&1
  stage="case-$scenario"
  output="$scratch/$scenario"
  if PUPTIME_BUILD35_CASE="$scenario" node scripts/verify-ios-guest-account.mjs \
      "$device" "$storeDir/34/Puptime.app" --replace-synthetic "$output" --simulator-build35-upgrade \
      2>&1 | tee "$scratch/case-$scenario.log" | awk '/^(PASS native account phase: [a-z-]+|Verified direct launch on the fresh Simulator fixture[.]|Build 35 assertion phase: (read-baseline-backups|replace-app|verify-installed-app|verify-tables-before-reopen|verify-container-state|verify-update-checkpoint|resume-cloud-sync|verify-signed-out-baseline|reconnect-same-account))$/ {print}'; then
    jq -e '.status == "passed" and .upgradeExecuted and ([.runtimes[].installedVerified] == [true,true])' \
      "$output/verification.json" >/dev/null
    printf '%s: synthetic iOS Simulator 34 to 35 passed.\n' "$scenario"
  else
    failed=1
    printf '%s: synthetic iOS Simulator case failed.\n' "$scenario"
    if [[ -f "$output/sdk-startup-stage.json" ]]; then
      jq -c '{stage,status,failure}' "$output/sdk-startup-stage.json"
    fi
    if [[ -f "$output/fixture-native-reach.json" ]]; then
      jq -c '{phase,configReached,sessionReached,accountReached}' "$output/fixture-native-reach.json"
    fi
    if [[ -f "$output/fixture-build35-command.json" ]]; then
      jq -c '{phase,status,kind,targetId,sequence}' "$output/fixture-build35-command.json"
    fi
  fi
  xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
  xcrun simctl delete "$device" >/dev/null 2>&1
  device=
done
stage=complete
exit "$failed"
