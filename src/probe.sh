# Single-pass host probe for dsh-plugin-ssh.
#
# Runs as ONE exec on the remote shell and prints `@@KEY@@value` lines. Every
# read is from /proc or /etc or one `df -P`; nothing blocks, nothing needs a
# TTY, and the whole program costs a few milliseconds plus one docker/client
# round trip each for the three docker lines (they fail soft when Docker is
# absent, which is why they carry `2>/dev/null`).
#
# Scope: "full" (default) also reads df and Docker; "light" only touches
# /proc + uptime, so the UI can refresh every few seconds without spawning
# docker. A light run leaves DISK/DOCKERV/CONTAINERS/PROJECTS/COMPOSEFILES out
# and the profiler keeps the previous values for those fields.
export LANG=C LC_ALL=C
SCOPE="${SCOPE:-full}"

p() { printf '@@%s@@%s\n' "$1" "$2"; }

if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; fi
p SCOPE "$SCOPE"
p OS "${ID:-}|${VERSION_ID:-}|${PRETTY_NAME:-}"
p KERNEL "$(uname -r 2>/dev/null)"
p ARCH "$(uname -m 2>/dev/null)"
p HOST "$(hostname 2>/dev/null)"
p UP "$(cut -d. -f1 /proc/uptime 2>/dev/null)"
p CORES "$(grep -c '^processor' /proc/stat 2>/dev/null)"
p CPUMODEL "$(awk -F: '/^model name|^Hardware|^cpu model/{gsub(/^[ \t]+/, ""); print $2; exit}' /proc/cpuinfo 2>/dev/null)"
p LOAD "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
p MEM "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo 2>/dev/null)"
if [ "$SCOPE" = full ]; then
  p DISK "$(df -P -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | awk 'NR>1 { gsub(/%/, "", $5); printf "%s|%s|%s ", $6, $2, $5 }')"
  p DOCKERV "$(docker version --format '{{.Server.Version}}' 2>/dev/null)"
  p CONTAINERS "$(docker ps -q 2>/dev/null | wc -l | tr -d ' ')/$(docker ps -aq 2>/dev/null | wc -l | tr -d ' ')"
  p PROJECTS "$(docker ps -a --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | grep -v '^$' | sort -u | head -6 | tr '\n' ' ')"
  p COMPOSEFILES "$(ls -d /opt/*/docker-compose.yml /opt/*/compose.y*ml /srv/*/docker-compose.yml /root/*/docker-compose.yml 2>/dev/null | head -6 | tr '\n' ' ')"
fi
p DONE ok
