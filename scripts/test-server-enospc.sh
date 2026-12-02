#!/usr/bin/env bash
# Execute an already-built Linux server unit-test binary on a fresh bounded tmpfs.
set -euo pipefail
if [[ $(id -u) != 0 || $# != 1 ]]; then
  echo 'Usage: sudo scripts/test-server-enospc.sh /absolute/path/to/server-unit-test-binary' >&2
  exit 2
fi
binary=$(realpath -- "$1")
[[ -f "$binary" && -x "$binary" ]] || { echo 'Missing executable test binary' >&2; exit 2; }
# Normalize numerically before mounting: strings such as "00" must not bypass this guard.
read -r uid gid < <(python3 - "${SUDO_UID:-65534}" "${SUDO_GID:-65534}" <<'PY'
import sys
ids = [int(value) for value in sys.argv[1:]]
if len(ids) != 2 or any(value <= 0 or value >= 2**32 - 1 for value in ids):
    raise SystemExit('Tests must run with a non-root user and group')
print(*ids)
PY
)
root=$(mktemp -d /tmp/aether-enospc.XXXXXX)
volume="$root/volume"
mkdir -- "$volume"
chmod 755 -- "$root"
printf 'aether-enospc-lab-v1\n' > "$root/runner.marker"
chmod 444 -- "$root/runner.marker"
mounted=0
cleanup() {
  if [[ $mounted == 1 ]]; then
    if ! umount -- "$volume"; then
      echo "Test mount retained for inspection: $volume" >&2
      return 1
    fi
  fi
  [[ $root == /tmp/aether-enospc.* && $volume == "$root/volume" ]] || return 1
  rm -- "$root/runner.marker"
  rmdir -- "$volume" "$root"
}
trap cleanup EXIT
mount -t tmpfs -o "size=32m,mode=0700,uid=$uid,gid=$gid,nosuid,nodev" tmpfs "$volume"
mounted=1
# Privilege changes affect this child only, without modifying system users/groups.
python3 - "$binary" "$volume" "$uid" "$gid" <<'PY'
import ctypes, os, signal, subprocess, sys
binary, volume, uid, gid = sys.argv[1:]
uid, gid = int(uid), int(gid)
if uid <= 0 or gid <= 0:
    raise SystemExit('Refusing privileged tests')
os.setgroups([])
os.setgid(gid)
os.setuid(uid)
assert os.getuid() == os.geteuid() == uid and os.getgid() == os.getegid() == gid
# Keep execution unprivileged even if the supplied executable has setuid/capabilities.
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
    raise OSError(ctypes.get_errno(), 'cannot prevent privilege escalation')
name = 'acceptance::enospc::real_enospc_before_file_replacement_and_metadata_commit_is_recoverable'
listing = subprocess.run([binary, '--exact', name, '--ignored', '--list'], capture_output=True, text=True, timeout=15, check=True)
if listing.stdout.splitlines().count(name + ': test') != 1:
    raise SystemExit('Expected exactly one ENOSPC acceptance test in this binary')
os.environ['AETHER_ENOSPC_ROOT'] = volume
process = subprocess.Popen([binary, '--exact', name, '--ignored', '--nocapture'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
try:
    output, _ = process.communicate(timeout=120)
except subprocess.TimeoutExpired:
    os.killpg(process.pid, signal.SIGKILL)
    process.communicate()
    raise SystemExit('ENOSPC acceptance test timed out; its process group was stopped')
print(output, end='')
if process.returncode != 0 or 'AETHER_ENOSPC_VERIFIED=2' not in output.splitlines():
    raise SystemExit('ENOSPC acceptance test did not verify both storage boundaries')
PY
