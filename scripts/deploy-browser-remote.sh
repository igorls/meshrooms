#!/usr/bin/env bash
# Host side of scripts/deploy-browser.sh. The client copies it next to the tarball as
# /opt/meshrooms/incoming/deploy-browser-remote-<sha>.sh and runs it as root:
#
#   prepare  <sha> <tar-sha256>  take the deploy lease, verify and unpack the release, nginx -t, candidate
#   activate <sha>               verified backup, rollback record, symlink swap, restart, local checks
#   rollback <sha>               restore the targets recorded before <sha> was activated
#   prune    <sha>               after a verified deploy: keep the newest releases, never live or rollback targets
#   finish   <sha>               release the deploy lease
#
# activate and rollback change what is live, so they re-run themselves as a transient systemd unit
# that writes to a log under /var/log/meshrooms-deploy while this session follows the log. A dropped
# SSH session or a Ctrl-C on the client cannot stop them halfway.
#
# Settings come from the caller's environment: MESHROOMS_PUBLIC_ORIGIN, MESHROOMS_CANDIDATE_PORT,
# MESHROOMS_ALLOW_NO_ROLLBACK and MESHROOMS_KEEP_RELEASES. The admission database is only ever read,
# by the pre-swap backup.
set -Eeuo pipefail
umask 022

ROOT=/opt/meshrooms
RELEASES=$ROOT/releases
ASSET_POOL=$ROOT/asset-pool
INCOMING=$ROOT/incoming
APP_LINK=$ROOT/current
BUN=$ROOT/bin/bun
SITE_LINK=/var/www/meshrooms/current
SITE_RELEASES=/var/www/meshrooms/releases
ENV_FILE=/etc/meshrooms/browser.env
DATA_DB=/var/lib/meshrooms-browser/admission.sqlite
SERVICE=meshrooms-browser
ADMIN_SERVICE=meshrooms-admin
LIVE_PORT=4320
NGINX_SITE=/etc/nginx/sites-available/meshrooms
NGINX_SNIPPET=/etc/nginx/snippets/meshrooms-browser.conf
NGINX_LIMITS=/etc/nginx/conf.d/meshrooms-limits.conf
UNIT_FILE=/etc/systemd/system/meshrooms-browser.service
ADMIN_UNIT_FILE=/etc/systemd/system/meshrooms-admin.service
BACKUP_UNIT_FILE=/etc/systemd/system/meshrooms-backup.service
BACKUP_TIMER_FILE=/etc/systemd/system/meshrooms-backup.timer
BACKUP_SERVICE=meshrooms-backup.service
BACKUP_HOME=$ROOT/backup
BACKUP_SCRIPT=$BACKUP_HOME/backup-admission.ts
TURN_UNIT_FILE=/etc/systemd/system/meshrooms-turn.service
STATE_DIR=/var/lib/meshrooms-deploy
LEASE=$STATE_DIR/lease
LEASE_MAX_AGE=7200
LOG_DIR=/var/log/meshrooms-deploy
MARKER=.meshrooms-release
ORIGIN=${MESHROOMS_PUBLIC_ORIGIN:-https://meshrooms.ai}
HOST_HEADER=${ORIGIN#https://}
CANDIDATE_PORT=${MESHROOMS_CANDIDATE_PORT:-4329}
KEEP_RELEASES=${MESHROOMS_KEEP_RELEASES:-10}
ASSET_POOL_DAYS=${MESHROOMS_ASSET_POOL_DAYS:-14}
SELF=$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)

log() { printf '[host %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2 || true; }
die() { log "ERROR: $*"; exit 1; }

[[ $(id -u) -eq 0 ]] || die "run as root"
[[ $ORIGIN =~ ^https://[a-z0-9.-]+$ ]] || die "unexpected origin $ORIGIN"
[[ $CANDIDATE_PORT =~ ^[0-9]+$ && $CANDIDATE_PORT -ne $LIVE_PORT ]] || die "bad candidate port $CANDIDATE_PORT"
[[ $KEEP_RELEASES =~ ^[0-9]+$ && $KEEP_RELEASES -ge 2 ]] || die "MESHROOMS_KEEP_RELEASES must be at least 2"
[[ $ASSET_POOL_DAYS =~ ^[0-9]+$ && $ASSET_POOL_DAYS -ge 1 ]] || die "MESHROOMS_ASSET_POOL_DAYS must be at least 1"
[[ -n $SELF && -f $SELF ]] || die "run this script from a file (it re-executes itself), not from standard input"

command=${1:-}
sha=${2:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || die "expected a full 40-character commit sha, got '$sha'"
release=$RELEASES/$sha
site_release=$SITE_RELEASES/$sha
tarball=$INCOMING/meshrooms-browser-$sha.tar.gz

# Steps never overlap on this host; the lease (below) keeps one deploy's steps together.
lock() {
  exec 9>/run/lock/meshrooms-deploy.lock
  flock -w 60 9 || die "another deploy step has held /run/lock/meshrooms-deploy.lock for a minute"
}

# The lease names the revision being deployed, from prepare until finish, so a second deploy
# (from any machine) cannot interleave with this one or roll it back. A lease older than two hours
# is from a client that died; it is taken over with a warning.
take_lease() {
  mkdir -p "$STATE_DIR"; chmod 0700 "$STATE_DIR"
  if [[ -f $LEASE ]]; then
    local holder since age
    holder=$(sed -n 's/^sha=//p' "$LEASE"); since=$(sed -n 's/^since=//p' "$LEASE")
    age=$(( $(date +%s) - ${since:-0} ))
    if [[ $holder != "$sha" ]]; then
      ((age > LEASE_MAX_AGE)) || die "a deploy of $holder holds the lease (${age}s old); wait for it, or run 'finish $holder' if it was abandoned"
      log "WARNING: taking over a stale lease from $holder (${age}s old)"
    fi
  fi
  printf 'sha=%s\nsince=%s\n' "$sha" "$(date +%s)" > "$LEASE.new" && mv -f "$LEASE.new" "$LEASE"
}
require_lease() {
  [[ -f $LEASE && $(sed -n 's/^sha=//p' "$LEASE") == "$sha" ]] || die "no deploy lease for $sha; run prepare first (or take it with 'lease $sha')"
}

# GET a coordinator path on loopback with the public Host header (the coordinator rejects any other host).
# Prints "<status> <body>".
local_get() {
  local port=$1 path=$2 host=${3:-$HOST_HEADER} body status
  body=$(mktemp)
  status=$(curl -sS -m 5 -o "$body" -w '%{http_code}' -H "Host: $host" "http://127.0.0.1:$port$path" 2>/dev/null) || status=000
  printf '%s %s' "$status" "$(head -c 400 "$body")"
  rm -f "$body"
}

# Wait until the coordinator on <port> is healthy and reports <revision>.
wait_health() {
  local port=$1 revision=$2 tries=${3:-40} reply
  for ((i = 0; i < tries; i++)); do
    reply=$(local_get "$port" /api/lobby/health)
    if [[ $reply == "200 "* && $reply == *'"ok":true'* && $reply == *"\"revision\":\"$revision\""* ]]; then
      log "health on :$port ok, revision $revision"
      return 0
    fi
    sleep 0.5
  done
  log "health on :$port never reported ok with revision $revision; last reply: $reply"
  return 1
}

expect_status() {
  local port=$1 path=$2 want=$3 host=${4:-$HOST_HEADER} reply
  reply=$(local_get "$port" "$path" "$host")
  if [[ ${reply%% *} != "$want" ]]; then log "GET $path (Host: $host) on :$port returned ${reply%% *}, expected $want"; return 1; fi
  log "GET $path (Host: $host) on :$port -> $want"
}

# The page <port> serves for /rooms must be this release's app: the Angular root, loading the main script named in
# <release>/dist/index.html, and that script must be the release's file byte for byte. A healthy coordinator can still
# serve a stale or wrong page (on 2026-11-29 a deploy went live with the previous UI), and a 200 doesn't show it.
expect_ui() {
  local port=$1 release=$2 main page served want
  main=$(grep -oE 'src="/assets/main-[A-Za-z0-9_-]+\.js"' "$release/dist/index.html" | head -n 1 | cut -d'"' -f2 || true)
  [[ -n $main && -f $release/dist$main ]] || { log "$release/dist/index.html names no main script under dist/assets"; return 1; }
  page=$(curl -sS -m 10 -H "Host: $HOST_HEADER" "http://127.0.0.1:$port/rooms" 2>/dev/null || true)
  [[ $page == *'<mr-root'* ]] || { log "/rooms on :$port is not the Angular app (no <mr-root>)"; return 1; }
  [[ $page == *"src=\"$main\""* ]] || { log "/rooms on :$port does not load this release's $main"; return 1; }
  served=$({ curl -sS -m 10 -H "Host: $HOST_HEADER" "http://127.0.0.1:$port$main" 2>/dev/null || true; } | sha256sum | cut -d' ' -f1)
  want=$(sha256sum "$release/dist$main" | cut -d' ' -f1)
  [[ $served == "$want" ]] || { log "$main on :$port differs from the release's file"; return 1; }
  log "/rooms on :$port is this release's app ($main)"
}

live_revision() { sed -n 's/.*"revision":"\([^"]*\)".*/\1/p' <<<"$(local_get "$LIVE_PORT" /api/lobby/health)"; }

unpack_release() {
  local want=$1
  if [[ -d $release ]]; then
    if [[ -f $release/$MARKER ]] && grep -qx "tarball_sha256=$want" "$release/$MARKER"; then
      log "release $release already unpacked from this tarball; reusing it"
      return 0
    fi
    if [[ $(readlink "$APP_LINK" || true) == "$release" && -f $release/$MARKER ]]; then
      # Same revision, already live and verified when it was deployed: keep it rather than refuse a retry.
      log "release $release is live (unpacked from an earlier build of $sha); keeping it"
      return 0
    fi
    log "removing incomplete or different $release"
    rm -rf "$release"
  fi
  local tmp=$release.partial.$$
  rm -rf "$tmp"; mkdir -p "$tmp"
  tar -xzf "$tarball" -C "$tmp" --no-same-owner --no-same-permissions
  (cd "$tmp" && sha256sum --quiet -c SHA256SUMS) || die "file hashes inside the release do not match SHA256SUMS"
  grep -qx "MESHROOMS_REVISION=$sha" "$tmp/release.env" || die "release.env does not carry MESHROOMS_REVISION=$sha"
  local f
  for f in server/browser/main.ts dist/index.html dist/agent/meshrooms-agent.js dist/agent/meshrooms-agent.js.sha256 website/index.html .bun-version; do
    [[ -f $tmp/$f ]] || die "release is missing $f"
  done
  chown -R root:root "$tmp"
  chmod -R u=rwX,go=rX "$tmp"
  printf 'revision=%s\ntarball_sha256=%s\nunpacked_at=%s\n' "$sha" "$want" "$(date -u +%FT%TZ)" > "$tmp/$MARKER"
  mv -T "$tmp" "$release"
  log "unpacked $release"
}

copy_site() {
  [[ -d $site_release ]] && { log "site release $site_release exists; reusing it"; return 0; }
  mkdir -p "$SITE_RELEASES"
  local tmp=$site_release.partial.$$
  rm -rf "$tmp"
  cp -R "$release/website" "$tmp"
  find "$tmp" -type d -exec chmod 0755 {} +
  find "$tmp" -type f -exec chmod 0644 {} +
  mv -T "$tmp" "$site_release"
  log "copied static site to $site_release"
}

candidate_unit=meshrooms-candidate-${sha:0:12}
stop_candidate() {
  systemctl stop "$candidate_unit" 2>/dev/null || true
  systemctl reset-failed "$candidate_unit" 2>/dev/null || true
}

run_candidate() {
  stop_candidate
  if ss -Hltn "sport = :$CANDIDATE_PORT" | grep -q .; then die "candidate port $CANDIDATE_PORT is already in use"; fi
  trap stop_candidate EXIT
  log "starting candidate $candidate_unit on 127.0.0.1:$CANDIDATE_PORT with a throwaway data directory"
  # EnvironmentFile= values override Environment=, so the port, data directory and origin are
  # forced on the command line: the candidate can never open the production admission database.
  systemd-run --quiet --collect --unit="$candidate_unit" \
    -p User=meshrooms -p Group=meshrooms -p WorkingDirectory="$release" \
    -p EnvironmentFile="$ENV_FILE" -p EnvironmentFile="$release/release.env" \
    -p RuntimeDirectory="$candidate_unit" -p RuntimeDirectoryMode=0700 -p UMask=0077 \
    -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes -p MemoryMax=256M \
    /usr/bin/env MESHROOMS_BROWSER_PORT="$CANDIDATE_PORT" MESHROOMS_BROWSER_DATA="/run/$candidate_unit/data" \
    MESHROOMS_BROWSER_ORIGIN="$ORIGIN" "$BUN" run server/browser/main.ts
  local ok=1 asset agent_hash
  wait_health "$CANDIDATE_PORT" "$sha" || ok=0
  if ((ok)); then
    expect_status "$CANDIDATE_PORT" /rooms 200 || ok=0
    expect_ui "$CANDIDATE_PORT" "$release" || ok=0
    expect_status "$CANDIDATE_PORT" /devices 200 || ok=0
    expect_status "$CANDIDATE_PORT" /r/00000000-0000-4000-8000-000000000000 200 || ok=0
    asset=$(find "$release/dist/assets" -maxdepth 1 -type f -name '*.js' -printf '%f\n' | head -n 1)
    [[ -n $asset ]] && { expect_status "$CANDIDATE_PORT" "/assets/$asset" 200 || ok=0; }
    expect_status "$CANDIDATE_PORT" /agent/meshrooms-agent.js 200 || ok=0
    agent_hash=$(local_get "$CANDIDATE_PORT" /agent/meshrooms-agent.js.sha256)
    [[ $agent_hash == "200 $(sha256sum "$release/dist/agent/meshrooms-agent.js" | cut -d' ' -f1)"* ]] || { log "agent bundle hash served by the candidate does not match the file"; ok=0; }
    expect_status "$CANDIDATE_PORT" /api/lobby/health 403 evil.example || ok=0
  fi
  if ((!ok)); then
    journalctl -u "$candidate_unit" -n 40 --no-pager >&2 || true
    die "candidate for $sha failed its checks"
  fi
  stop_candidate
  trap - EXIT
  log "candidate passed and was stopped"
}

cmd_prepare() {
  local want=${3:-}
  [[ $want =~ ^[0-9a-f]{64}$ ]] || die "expected the tarball sha256"
  lock
  take_lease
  [[ -f $tarball ]] || die "missing $tarball"
  local got
  got=$(sha256sum "$tarball" | cut -d' ' -f1)
  [[ $got == "$want" ]] || die "tarball sha256 mismatch after transfer: expected $want, got $got"
  log "tarball sha256 verified: $got"
  mkdir -p "$RELEASES"
  unpack_release "$want"
  local want_bun have_bun
  want_bun=$(tr -d '[:space:]' < "$release/.bun-version")
  have_bun=$("$BUN" --version)
  [[ $have_bun == "$want_bun" ]] || die "$BUN is $have_bun but the release pins $want_bun; install the pinned Bun first"
  log "bun $have_bun matches the release pin"
  # The swap changes no nginx configuration, so nginx is validated now, before anything is live.
  local nginx_out
  nginx_out=$(nginx -t 2>&1) || { log "$nginx_out"; die "nginx -t fails on this host; fix the configuration before deploying"; }
  log "nginx -t ok"
  copy_site
  if [[ $(readlink "$APP_LINK" || true) == "$release" && $(live_revision) == "$sha" ]]; then
    log "$sha is already live and healthy; skipping the candidate"
  else
    run_candidate
  fi
  df -h "$RELEASES" | tail -n 1 | awk '{print "[host] disk: " $4 " free on " $6}' >&2 || true
}

warn_drift() {
  local live=$1 shipped=$2 optional=${3:-0}
  if [[ ! -f $shipped ]]; then return 0; fi
  if [[ ! -f $live ]]; then
    if [[ $optional != 1 ]]; then log "WARNING: $live does not exist (compare with $shipped)"; fi
    return 0
  fi
  if ! diff -q "$live" "$shipped" >/dev/null; then
    log "WARNING: $live differs from the release's $(basename "$shipped"); it was NOT changed:"
    diff -u "$live" "$shipped" >&2 || true
  fi
}

# Atomically point <link> at <target> and prove it.
point() {
  local link=$1 target=$2
  ln -sfn "$target" "$link.new"
  mv -Tf "$link.new" "$link"
  [[ $(readlink "$link") == "$target" ]] || { log "$link does not point at $target after the swap"; return 1; }
}

# Restore the given targets and restart the coordinator. Loud, best effort.
restore() {
  local app=$1 site=$2 revision=${3:-}
  log "ROLLING BACK: app -> ${app:-<none>}, site -> ${site:-<none>}"
  if [[ -n $app ]]; then point "$APP_LINK" "$app" || log "could not restore $APP_LINK"; fi
  if [[ -n $site ]]; then point "$SITE_LINK" "$site" || log "could not restore $SITE_LINK"; fi
  systemctl restart "$SERVICE" || log "restart of $SERVICE failed"
  if systemctl is-active --quiet "$ADMIN_SERVICE" || systemctl is-failed --quiet "$ADMIN_SERVICE"; then
    log "restarting $ADMIN_SERVICE"
    systemctl restart "$ADMIN_SERVICE" || log "restart of $ADMIN_SERVICE failed"
  fi
  if [[ -n $revision ]]; then
    wait_health "$LIVE_PORT" "$revision" || { log "ROLLBACK DID NOT RESTORE A HEALTHY $revision; intervene by hand"; return 1; }
  fi
  log "rollback complete"
}

# Re-run this command as a transient unit that outlives this session, and follow its log.
detach() {
  local unit=meshrooms-deploy-$command-${sha:0:12} logfile status=0 tailer
  install -d -m 0700 "$LOG_DIR"
  logfile=$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$command-$sha.log
  install -m 0600 /dev/null "$logfile"
  systemctl reset-failed "$unit" 2>/dev/null || true
  log "running $command as $unit; it continues if this session drops (log: $logfile)"
  tail -n +1 -F "$logfile" >&2 2>/dev/null &
  tailer=$!
  systemd-run --quiet --wait --collect --unit="$unit" -p StandardOutput="append:$logfile" -p StandardError="append:$logfile" \
    --setenv=MESHROOMS_DEPLOY_DETACHED=1 --setenv=MESHROOMS_PUBLIC_ORIGIN="$ORIGIN" \
    --setenv=MESHROOMS_CANDIDATE_PORT="$CANDIDATE_PORT" --setenv=MESHROOMS_KEEP_RELEASES="$KEEP_RELEASES" \
    --setenv=MESHROOMS_ASSET_POOL_DAYS="$ASSET_POOL_DAYS" \
    --setenv=MESHROOMS_ALLOW_NO_ROLLBACK="${MESHROOMS_ALLOW_NO_ROLLBACK:-0}" \
    /bin/bash "$SELF" "$command" "$sha" || status=$?
  sleep 1
  kill "$tailer" 2>/dev/null || true
  return "$status"
}

# Copy hashed assets from the previous and incoming releases into a shared fallback pool (Decision D5)
# so in-flight tabs survive deploy skew without mutating any SHA256SUMS-verified release directory.
sync_asset_pool() {
  local prev=${1:-} dir f base synced=0
  install -d -m 0755 "$ASSET_POOL"
  for dir in "$prev" "$release"; do
    [[ -n $dir && -d $dir/dist/assets ]] || continue
    while IFS= read -r -d '' f; do
      base=$(basename "$f")
      [[ $base =~ ^[A-Za-z0-9_.-]+$ ]] || continue
      cp -f "$f" "$ASSET_POOL/$base.tmp.$$"
      chmod 0644 "$ASSET_POOL/$base.tmp.$$"
      mv -f "$ASSET_POOL/$base.tmp.$$" "$ASSET_POOL/$base"
      synced=$((synced + 1))
    done < <(find "$dir/dist/assets" -maxdepth 1 -type f -print0)
  done
  log "synced $synced hashed asset(s) into $ASSET_POOL"
}

prune_asset_pool() {
  [[ -d $ASSET_POOL ]] || return 0
  local removed
  removed=$(find "$ASSET_POOL" -maxdepth 1 -type f -mtime +"$ASSET_POOL_DAYS" -print -delete | wc -l | tr -d ' ')
  if ((removed > 0)); then
    log "pruned $removed expired asset(s) older than ${ASSET_POOL_DAYS}d from $ASSET_POOL"
  fi
}

ensure_asset_fallback_env() {
  [[ -f $ENV_FILE ]] || { log "WARNING: $ENV_FILE does not exist; cannot configure MESHROOMS_ASSET_FALLBACK_DIR"; return 0; }
  if grep -q '^MESHROOMS_ASSET_FALLBACK_DIR=' "$ENV_FILE"; then
    if ! grep -qx "MESHROOMS_ASSET_FALLBACK_DIR=$ASSET_POOL" "$ENV_FILE"; then
      local tmp
      tmp=$(mktemp "$(dirname "$ENV_FILE")/.browser.env.XXXXXX")
      sed "s|^MESHROOMS_ASSET_FALLBACK_DIR=.*|MESHROOMS_ASSET_FALLBACK_DIR=$ASSET_POOL|" "$ENV_FILE" > "$tmp"
      chmod --reference="$ENV_FILE" "$tmp" 2>/dev/null || chmod 0600 "$tmp"
      mv -f "$tmp" "$ENV_FILE"
      log "updated MESHROOMS_ASSET_FALLBACK_DIR=$ASSET_POOL in $ENV_FILE"
    fi
  else
    printf '\nMESHROOMS_ASSET_FALLBACK_DIR=%s\n' "$ASSET_POOL" >> "$ENV_FILE"
    log "added MESHROOMS_ASSET_FALLBACK_DIR=$ASSET_POOL to $ENV_FILE"
  fi
}

# The nightly backup is a pair the deploy installs together from the release it activates: the unit and timer, and the
# copy of backup-admission.ts the unit runs ($BACKUP_SCRIPT, never the one under $APP_LINK). Switching or rolling back
# the release then never leaves the unit running a script it does not match, in either direction.
BACKUP_PAIR=("$BACKUP_UNIT_FILE" "$BACKUP_TIMER_FILE" "$BACKUP_SCRIPT")
backup_pair_source() {
  case $1 in
    "$BACKUP_UNIT_FILE") echo "$release/deploy/systemd/meshrooms-backup.service" ;;
    "$BACKUP_TIMER_FILE") echo "$release/deploy/systemd/meshrooms-backup.timer" ;;
    "$BACKUP_SCRIPT") echo "$release/deploy/backup/backup-admission.ts" ;;
  esac
}

# Save the installed pair in $1 before anything replaces it: a copy of each file there, and a manifest of which paths
# existed. "complete" is written last; restore_backup_pair refuses a snapshot without it, so a failed snapshot never
# turns into removing live files.
snapshot_backup_pair() {
  local saved=$1 target
  : > "$saved/manifest" || return 1
  for target in "${BACKUP_PAIR[@]}"; do
    if [[ -L $target || ( -e $target && ! -f $target ) ]]; then
      log "$target is not a regular file; look at it by hand"; return 1
    elif [[ -f $target ]]; then
      cp -p "$target" "$saved/$(basename "$target")" && printf 'existed %s\n' "$target" >> "$saved/manifest" || return 1
    else
      printf 'absent %s\n' "$target" >> "$saved/manifest" || return 1
    fi
  done
  : > "$saved/complete"
}

# Install this release's pair. Each file goes in under a temporary name and is renamed into place.
install_backup_pair() {
  local target
  install -d -m 0755 -o root -g root "$BACKUP_HOME" || return 1
  for target in "${BACKUP_PAIR[@]}"; do
    if ! install -m 0644 -o root -g root "$(backup_pair_source "$target")" "$target.new" ||
       ! mv -f "$target.new" "$target"; then
      rm -f -- "$target.new"
      return 1
    fi
  done
  systemctl daemon-reload
}

# Put back exactly what a complete snapshot in $1 recorded: the saved copy of each path that existed, and no file at
# a path that did not. Without a complete snapshot it changes nothing and fails.
restore_backup_pair() {
  local saved=$1 state target failed=0
  [[ -f $saved/complete ]] || { log "no complete snapshot of the nightly backup files in $saved; leaving them as they are"; return 1; }
  while read -r state target; do
    case $state in
      existed) { cp -p "$saved/$(basename "$target")" "$target.restore" && mv -f "$target.restore" "$target"; } \
        || { log "could not restore $target from $saved"; failed=1; } ;;
      absent) rm -f -- "$target" "$target.new" || { log "could not remove $target"; failed=1; } ;;
    esac
  done < "$saved/manifest"
  systemctl daemon-reload || { log "systemctl daemon-reload failed"; failed=1; }
  return $failed
}

# Run the nightly backup service itself once and wait for it (Type=oneshot): exactly what the timer runs.
run_nightly_backup() {
  systemctl reset-failed "$BACKUP_SERVICE" 2>/dev/null || true
  if systemctl start "$BACKUP_SERVICE" && [[ $(systemctl show -p Result --value "$BACKUP_SERVICE") == success ]]; then
    log "$BACKUP_SERVICE completed a verified backup"
    return 0
  fi
  journalctl -u "$BACKUP_SERVICE" -n 20 --no-pager -o cat >&2 || true
  return 1
}

cmd_activate() {
  lock
  require_lease
  [[ -f $release/$MARKER ]] || die "$release is not a prepared release; run prepare first"
  [[ -d $site_release ]] || die "$site_release is missing; run prepare first"
  local prev_app prev_site prev_revision
  prev_app=$(readlink "$APP_LINK" || true)
  prev_site=$(readlink "$SITE_LINK" || true)
  prev_revision=$(live_revision)
  if [[ $prev_app == "$release" && $prev_site == "$site_release" && $prev_revision == "$sha" ]]; then
    log "$sha is already active and healthy; nothing to do"
    return 0
  fi
  if [[ -z $prev_app || -z $prev_site ]] && [[ ${MESHROOMS_ALLOW_NO_ROLLBACK:-0} != 1 ]]; then
    die "no previous symlink target to roll back to (app='$prev_app', site='$prev_site'); set MESHROOMS_ALLOW_NO_ROLLBACK=1 for a first deploy"
  fi
  # A verified backup before anything changes, so a release that migrates the schema can be rolled back. It is the
  # nightly backup service itself, run once with this release's pair installed, so it also proves tonight's timer
  # works with this release. If it fails, the previous pair goes back and nothing else has changed.
  local saved
  saved=$(mktemp -d "/root/meshrooms-backup-pair-before-$sha.XXXXXX")
  snapshot_backup_pair "$saved" || die "could not save the installed nightly backup files in $saved; nothing was changed"
  if ! install_backup_pair; then
    restore_backup_pair "$saved" || die "could not install this release's nightly backup files, nor put the previous ones back (they are in $saved); fix them by hand"
    die "could not install this release's nightly backup files; the previous ones are back and nothing else was changed"
  fi
  if [[ -f $DATA_DB ]]; then
    if ! run_nightly_backup; then
      restore_backup_pair "$saved" || die "the pre-deploy backup ($BACKUP_SERVICE with this release's script) failed, and the previous backup files could not be put back (they are in $saved); fix them by hand"
      die "the pre-deploy backup ($BACKUP_SERVICE with this release's script) failed; the previous backup files are back and nothing else was changed"
    fi
  else
    log "no admission database at $DATA_DB yet; no pre-deploy backup"
  fi
  rm -rf -- "$saved"
  if ! systemctl is-enabled --quiet meshrooms-backup.timer; then
    log "WARNING: meshrooms-backup.timer is not enabled, so nothing backs up nightly; enable it once with: systemctl enable --now meshrooms-backup.timer"
  fi
  local record=/root/meshrooms-rollback-before-$sha.txt stamp
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  [[ -e $record ]] && record=/root/meshrooms-rollback-before-$sha.$stamp.txt
  local nginx_backup=/root/meshrooms-nginx-before-$sha.$stamp.conf
  [[ -f $NGINX_SITE ]] && cp -p "$NGINX_SITE" "$nginx_backup"
  {
    echo "# Meshrooms rollback record written by scripts/deploy-browser-remote.sh"
    echo "deployed_revision=$sha"
    echo "recorded_at=$(date -u +%FT%TZ)"
    echo "previous_revision=$prev_revision"
    echo "previous_app_target=$prev_app"
    echo "previous_site_target=$prev_site"
    echo "nginx_config_backup=$([[ -f $nginx_backup ]] && echo "$nginx_backup")"
  } > "$record"
  chmod 0600 "$record"
  log "recorded rollback targets in $record"
  cat "$record" >&2

  warn_drift "$NGINX_SITE" "$release/deploy/nginx/meshrooms.conf"
  warn_drift "$NGINX_SNIPPET" "$release/deploy/nginx/meshrooms-browser.conf"
  warn_drift "$NGINX_LIMITS" "$release/deploy/nginx/meshrooms-limits.conf"
  warn_drift "$UNIT_FILE" "$release/deploy/systemd/meshrooms-browser.service"
  warn_drift "$ADMIN_UNIT_FILE" "$release/deploy/systemd/meshrooms-admin.service" 1
  warn_drift "$TURN_UNIT_FILE" "$release/deploy/systemd/meshrooms-turn.service" 1

  sync_asset_pool "$prev_app"
  prune_asset_pool
  ensure_asset_fallback_env

  # From the first change on, any error or stop request restores the previous release.
  trap 'trap - ERR INT TERM; log "activation failed"; restore "$prev_app" "$prev_site" "$prev_revision"; exit 1' ERR
  trap 'trap - ERR INT TERM; log "activation interrupted"; restore "$prev_app" "$prev_site" "$prev_revision"; exit 1' INT TERM
  point "$APP_LINK" "$release"
  mkdir -p "$(dirname "$SITE_LINK")"
  point "$SITE_LINK" "$site_release"
  log "symlinks now: $APP_LINK -> $(readlink "$APP_LINK"), $SITE_LINK -> $(readlink "$SITE_LINK")"
  systemctl restart "$SERVICE"
  wait_health "$LIVE_PORT" "$sha"
  expect_status "$LIVE_PORT" /rooms 200
  expect_ui "$LIVE_PORT" "$release"
  expect_status "$LIVE_PORT" /devices 200
  if systemctl is-active --quiet "$ADMIN_SERVICE"; then
    log "restarting $ADMIN_SERVICE"
    # The public service is already live and healthy: a failing admin panel is reported, never a reason to roll it back.
    systemctl restart "$ADMIN_SERVICE" || log "WARNING: restart of $ADMIN_SERVICE failed; the public service stays on this release"
  fi
  trap - ERR INT TERM
  log "activated $sha (previous: ${prev_revision:-unknown})"
}

newest_record() {
  find /root -maxdepth 1 -name "meshrooms-rollback-before-$sha*.txt" -printf '%T@ %p\n' | sort -n | tail -n 1 | cut -d' ' -f2-
}

cmd_rollback() {
  lock
  require_lease
  # Only undo this deploy: if something else is live now, rolling back to our record would be wrong.
  [[ $(readlink "$APP_LINK" || true) == "$release" ]] || die "$APP_LINK does not point at $release; refusing to roll back a release that is not live"
  local record
  record=$(newest_record)
  [[ -n $record ]] || die "no rollback record for $sha under /root"
  log "rolling back with $record"
  local app site revision
  app=$(sed -n 's/^previous_app_target=//p' "$record")
  site=$(sed -n 's/^previous_site_target=//p' "$record")
  revision=$(sed -n 's/^previous_revision=//p' "$record")
  [[ -n $app || -n $site ]] || die "$record has no previous targets"
  trap '' INT TERM
  restore "$app" "$site" "$revision"
  # The nightly backup pair is not part of a release, so it stays; check it still works with what is live now.
  if [[ -f $BACKUP_UNIT_FILE && -f $DATA_DB ]]; then
    run_nightly_backup || die "rolled back to ${revision:-the previous release}, but $BACKUP_SERVICE fails now (journalctl -u $BACKUP_SERVICE); the nightly backup needs attention"
  fi
}

# Keep the newest KEEP_RELEASES releases (by unpack time), plus the live and recorded rollback targets.
cmd_prune() {
  lock
  require_lease
  [[ $(readlink "$APP_LINK" || true) == "$release" && $(live_revision) == "$sha" ]] || die "$sha is not live and healthy; not pruning"
  local record keep_app=() keep_site=() dir name kept=0 removed=0
  record=$(newest_record)
  keep_app+=("$(readlink -f "$APP_LINK")")
  keep_site+=("$(readlink -f "$SITE_LINK" || true)")
  if [[ -n $record ]]; then
    keep_app+=("$(sed -n 's/^previous_app_target=//p' "$record")")
    keep_site+=("$(sed -n 's/^previous_site_target=//p' "$record")")
  fi
  protected() { local item=$1; shift; local k; for k in "$@"; do [[ -n $k && $(readlink -f "$k" 2>/dev/null || echo "$k") == "$item" ]] && return 0; done; return 1; }
  while IFS= read -r dir; do
    name=$(basename "$dir")
    if ((kept < KEEP_RELEASES)) || protected "$dir" "${keep_app[@]}"; then
      kept=$((kept + 1)); continue
    fi
    log "pruning release $dir"
    rm -rf "$dir"; removed=$((removed + 1))
    if [[ -d $SITE_RELEASES/$name ]]; then
      if protected "$SITE_RELEASES/$name" "${keep_site[@]}"; then log "keeping $SITE_RELEASES/$name (live or rollback site target)"
      else log "pruning site release $SITE_RELEASES/$name"; rm -rf "${SITE_RELEASES:?}/$name"; fi
    fi
    rm -f "$INCOMING/meshrooms-browser-$name.tar.gz" "$INCOMING/deploy-browser-remote-$name.sh"
  done < <(find "$RELEASES" -mindepth 2 -maxdepth 2 -name "$MARKER" -printf '%T@ %h\n' | sort -rn | cut -d' ' -f2- | grep -E '/[0-9a-f]{40}$')
  prune_asset_pool
  log "pruning done: kept $kept releases, removed $removed"
}

cmd_finish() {
  lock
  if [[ -f $LEASE && $(sed -n 's/^sha=//p' "$LEASE") == "$sha" ]]; then rm -f "$LEASE"; log "released the deploy lease for $sha"
  else log "no deploy lease for $sha to release"; fi
}

case $command in
  prepare) cmd_prepare "$@" ;;
  activate|rollback)
    if [[ ${MESHROOMS_DEPLOY_DETACHED:-0} == 1 ]]; then
      # Inside the transient unit: output goes to the log file, and losing any reader is harmless.
      trap '' PIPE HUP
      "cmd_$command"
    else
      lock; require_lease; flock -u 9
      detach
    fi ;;
  prune) cmd_prune ;;
  finish) cmd_finish ;;
  lease) lock; take_lease; log "took the deploy lease for $sha" ;;
  *) die "unknown command '$command'" ;;
esac
