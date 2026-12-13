/**
 * Turn a failure into a one-line fix hint the model can act on.
 *
 * A tool that fails without telling the caller what to change costs an extra
 * round-trip (and often a repeat of the same wrong call). Every rule here maps
 * a stable error code, a message pattern or captured remote output to the next
 * command an operator would run.
 * @module dsh-plugin-ssh/src/suggest
 */

/** Marker so a message is only ever given one suggestion. */
const SUGGESTED = Symbol('dsh-ssh:suggested')

/**
 * Explain a likely fix for a failure.
 * @param {unknown} error - thrown value, usually an `SshError`.
 * @param {string} [context] - where it happened, e.g. `ssh_docker ps`.
 * @returns {string | undefined} one-line hint, or undefined when nothing is known.
 */
export function suggest(error, context = '') {
  if (!(error instanceof Error)) return undefined
  const raw = /** @type {{code?: unknown}} */ (error)
  const code = typeof raw.code === 'string' ? raw.code : ''
  const haystack = `${code} ${error.message} ${context}`
  const has = (pattern) => pattern.test(haystack)

  if (code === 'SSH_NO_KEY_FILE') return 'check that keyPath in hosts.yaml exists and is readable by the DSH process; alternatively set passwordEnv or passphraseEnv instead'
  if (code === 'SSH_NO_SECRET') return 'export the referenced environment variable in the DSH process environment and restart DSH; the value itself never goes into hosts.yaml'
  if (code === 'SSH_NO_CREDENTIAL') return 'add either a keyPath or a passwordEnv entry for this host in hosts.yaml'
  if (code === 'SSH_HOST_KEY_UNKNOWN') return 'the host key is not pinned yet: call ssh_host with action "trust" (or use the console trust button) after verifying the fingerprint out of band'
  if (code === 'SSH_HOST_KEY_MISMATCH') return 'the presented key differs from the pinned one: confirm the server was not reinstalled, then call ssh_host action "trust" with the new fingerprint; if it changed unexpectedly treat it as a possible MITM'
  if (code === 'SSH_TIMEOUT') return 'the command may be blocking (top/htop/tail -f/vim waits on input) or too slow: avoid interactive commands and pass a larger timeout'
  if (code === 'SSH_BUSY') return 'too many parallel channels on this host: serialize the calls or raise maxChannelsPerHost in the plugin config'
  if (code === 'SSH_CLOSED' || code === 'SSH_CONNECTION_FAILED' || code === 'ECONNREFUSED') return 'host unreachable: verify host/port in hosts.yaml, that sshd listens on that port, and that no firewall blocks this machine'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'hostname does not resolve from the DSH machine: use an IP address or fix DNS'
  if (code === 'ETIMEDOUT') return 'connection attempt timed out: check routing and provider firewall rules'
  if (code === 'SFTP_NOT_FOUND') return 'the remote path does not exist: list the parent directory first (ssh_file action "list")'
  if (code === 'SFTP_IS_DIR') return 'that path is a directory: use ssh_file action "list" instead of "read"'
  if (code === 'SFTP_BINARY') return 'the file is binary: download it with ssh_file action "transfer" instead of "read"'
  if (code === 'SFTP_PATCH_MISS') return 'the text to replace is not present: read the file first with ssh_file action "read" and copy the exact bytes'
  if (code === 'SFTP_LOCAL_MISSING') return 'the local source file does not exist on the DSH machine: check local_path (relative to the DSH working directory)'
  if (has(/command not found|: not found/) && has(/docker/)) return 'the docker CLI is not on this SSH session PATH: install docker or call it by full path (e.g. /usr/bin/docker)'
  if (has(/permission denied.*docker\.sock|permission denied while trying to connect to the docker daemon/i)) return 'this user lacks docker socket access: run "sudo usermod -aG docker <user>" then reconnect (or prefix the command with sudo)'
  if (has(/cannot connect to the docker daemon|is the docker daemon running/i)) return 'the docker daemon is not running: start it with "sudo systemctl start docker"'
  if (has(/no configuration file provided|no such file.*compose/i)) return 'compose needs the project directory: pass project_dir or the compose file explicitly'
  if (code === 'DOCKER_FAILED') return 'docker command failed: check that the docker CLI exists on the remote host, that the daemon runs, and that the SSH user can access it'

  if (has(/command not found|: not found/)) return 'the command is missing on the remote host: check it with "command -v <name>" before using it'
  if (has(/no space left on device|ENOSPC/i)) return 'the remote filesystem is full: check free space with "df -h" and clean up before writing'
  if (has(/read-only file system|EROFS/)) return 'the target filesystem is mounted read-only: write somewhere else or remount it read-write'
  if (has(/\bEACCES\b|permission denied/) && has(/sftp|ssh_file/)) return 'permission denied on the remote path: check ownership/mode with "ls -l", or write under a directory this user owns'
  if (has(/too many authentication failures/i)) return 'the server rejected the key list: use one credential for this host (IdentitiesOnly) instead of every agent key'
  return undefined
}

/**
 * Attach a suggestion to an error exactly once and return the same error.
 * @template T
 * @param {T} error - thrown value.
 * @param {string} [context] - where it happened.
 * @returns {T} the same error, message possibly extended with a hint line.
 */
export function withSuggest(error, context = '') {
  if (!(error instanceof Error)) return error
  const marked = /** @type {{[SUGGESTED]?: boolean}} */ (/** @type {unknown} */ (error))
  if (marked[SUGGESTED] === true) return error
  const hint = suggest(error, context)
  if (hint === undefined) return error
  error.message = `${error.message}\nHint: ${hint}`
  marked[SUGGESTED] = true
  return error
}
