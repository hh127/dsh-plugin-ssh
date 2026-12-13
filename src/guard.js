/**
 * Command classification and the approval gate.
 *
 * Two tiers, on purpose:
 * - **deny** — irreversible destruction (`rm -rf /`, `mkfs`, writing a raw disk
 *   device, fork bombs). No approval can unlock these; the tool refuses.
 * - **confirm** — changes that are legitimate but need a human decision
 *   (`rm`, `mv`, `chmod`, `systemctl stop`, `docker compose down`, …). These are
 *   handed to DSH's own approval service, so the prompt appears in the normal
 *   approval flow and the user's current policy decides.
 * @module dsh-plugin-ssh/src/guard
 */

/**
 * Patterns that are never allowed to run.
 * @type {{pattern: RegExp, reason: string}[]}
 */
const DENY = [
  {
    pattern: /(^|[;&|(]\s*)rm\s+(?:-{1,2}[A-Za-z-]+\s+)*(?:\/(?:\s|$|\*)|~\/?(?:\s|$))/,
    reason: 'recursive delete of the filesystem root or home directory',
  },
  {
    pattern: /(^|[;&|(]\s*)(?:sudo\s+)?mkfs(?:\.[a-z0-9]+)?\s/,
    reason: 'creating a filesystem destroys the current contents of a device',
  },
  {
    pattern: /\bdd\b[^;&|]*\bof=\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|disk)/,
    reason: 'writing to a raw block device overwrites the disk',
  },
  {
    pattern: /(?:>|>>)\s*\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk)/,
    reason: 'redirecting output onto a raw block device overwrites the disk',
  },
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'fork bomb',
  },
  {
    pattern: /(^|[;&|(]\s*)(?:chmod|chown)\s+-{1,2}[A-Za-z]*R[A-Za-z]*\s+[^\s;|&]+\s+\/(?:\s|$)/,
    reason: 'recursive permission/ownership change on the filesystem root',
  },
  {
    pattern: /\bwipefs\b|\bshred\s+-{1,2}.*\/dev\//,
    reason: 'wiping a device signature is destructive',
  },
]

/**
 * Patterns that require an explicit human approval.
 * @type {{pattern: RegExp, reason: string}[]}
 */
const CONFIRM = [
  { pattern: /(^|[;&|(]\s*)rm\s+/, reason: 'deletes files' },
  { pattern: /(^|[;&|(]\s*)rmdir\s+/, reason: 'deletes directories' },
  { pattern: /(^|[;&|(]\s*)mv\s+/, reason: 'moves or overwrites files' },
  { pattern: /(^|[;&|(]\s*)(?:chmod|chown|chgrp|setfacl)\s+/, reason: 'changes permissions or ownership' },
  { pattern: /(^|[;&|(]\s*)(?:reboot|shutdown|poweroff|halt|init\s+[06])\b/, reason: 'reboots or powers off the host' },
  { pattern: /(^|[;&|(]\s*)systemctl\s+(?:stop|restart|disable|mask|kill|reload)\b/, reason: 'stops or restarts a system service' },
  { pattern: /(^|[;&|(]\s*)service\s+\S+\s+(?:stop|restart)\b/, reason: 'stops or restarts a system service' },
  { pattern: /(^|[;&|(]\s*)docker\s+(?:stop|kill|rm|rmi|prune|volume\s+rm|network\s+rm|system\s+prune)\b/, reason: 'removes or stops containers/images' },
  { pattern: /(^|[;&|(]\s*)docker\s+compose\s+(?:down|rm|kill|stop)\b/, reason: 'tears down a Compose stack' },
  { pattern: /(^|[;&|(]\s*)docker-compose\s+(?:down|rm|kill|stop)\b/, reason: 'tears down a Compose stack' },
  { pattern: /(^|[;&|(]\s*)kill\s+-9\b/, reason: 'force-kills a process' },
  { pattern: /(^|[;&|(]\s*)truncate\s+-s\s*0\b/, reason: 'empties a file in place' },
  { pattern: /(^|[;&|(]\s*)(?:sed|perl)\s+-i\b/, reason: 'rewrites a file in place' },
  { pattern: /(^|[;&|(]\s*)(?:apt|apt-get|dnf|yum|apk|brew)\s+(?:remove|purge|autoremove)\b/, reason: 'removes installed packages' },
  { pattern: /(^|[;&|(]\s*)userdel\s+/, reason: 'deletes a user account' },
  { pattern: /(^|[;&|(]\s*)git\s+(?:reset\s+--hard|clean\s+-[a-z]*[fd])\b/, reason: 'discards uncommitted work' },
]

/**
 * Normalize whitespace so the pattern list is not fooled by extra spaces or
 * line continuations.
 * @param {string} command - raw command.
 * @returns {string} single-line, single-spaced command.
 */
function normalize(command) {
  return String(command).replaceAll(/\\\r?\n/g, ' ').replaceAll(/\s+/g, ' ').trim()
}

/**
 * Classify a command without any user interaction.
 * @param {string} command - shell command about to run.
 * @returns {{level: 'allow' | 'confirm' | 'deny', reason?: string}} classification.
 */
export function classify(command) {
  const text = normalize(command)
  for (const rule of DENY) {
    if (rule.pattern.test(text)) return { level: 'deny', reason: rule.reason }
  }
  for (const rule of CONFIRM) {
    if (rule.pattern.test(text)) return { level: 'confirm', reason: rule.reason }
  }
  return { level: 'allow' }
}

/**
 * Raised when a command is refused; the message is model-facing.
 */
export class GuardError extends Error {
  /**
   * @param {string} message - what was refused and why.
   * @param {string} code - `SSH_COMMAND_DENIED` or `SSH_APPROVAL_DENIED`.
   * @param {{level: string, reason?: string}} [verdict] - classifier verdict, kept for the audit trail.
   */
  constructor(message, code, verdict = /** @type {{level: string, reason?: string}} */ ({})) {
    super(message)
    this.name = 'GuardError'
    this.code = code
    this.verdict = verdict
  }
}

/**
 * Gate commands through DSH's approval service.
 */
export class CommandGuard {
  /**
   * @param {{resolveApproval?: () => {request: Function} | undefined}} [options] - lazy approval-service resolver.
   */
  constructor(options = {}) {
    this.resolveApproval = options.resolveApproval
  }

  /**
   * Decide whether one command may run.
   *
   * @param {string} command - command about to run.
   * @param {{agent?: object, toolName: string, callId?: string, signal?: AbortSignal, displayReason?: {en: string, zh?: string}}} context - tool execution context.
   * @returns {Promise<{approved: boolean, requestedApproval: boolean, verdict: {level: string, reason?: string}, reason?: string, outcome?: string}>} the decision.
   */
  async check(command, context) {
    const verdict = classify(command)
    if (verdict.level === 'allow') return { approved: true, requestedApproval: false, verdict }
    if (verdict.level === 'deny') {
      throw new GuardError(
        `refused: this command looks like ${verdict.reason}. Destructive commands of this kind are blocked by the SSH plugin; if you truly need it, ask the user to run it manually.`,
        'SSH_COMMAND_DENIED',
        verdict,
      )
    }
    const approval = this.resolveApproval?.()
    if (approval === undefined || context.agent === undefined) {
      throw new GuardError(
        `refused: this command ${verdict.reason} and needs approval, but no approval surface is available in this session (no agent context or approval service). Ask the user to run it manually.`,
        'SSH_APPROVAL_DENIED',
        verdict,
      )
    }
    const outcome = await approval.request({
      agent: context.agent,
      toolName: context.toolName,
      callId: context.callId,
      reason: `[ssh] ${verdict.reason}: ${normalize(command).slice(0, 300)}`,
      displayReason: context.displayReason ?? {
        en: `Run over SSH? This command ${verdict.reason}.`,
        zh: `是否通过 SSH 执行？该命令会${verdict.reason}。`,
      },
      signal: context.signal,
    })
    if (outcome === 'allowed-once') {
      return { approved: true, requestedApproval: true, verdict, reason: verdict.reason, outcome }
    }
    throw new GuardError(
      `refused: the user did not approve this command (${outcome}).`,
      'SSH_APPROVAL_DENIED',
      verdict,
    )
  }
}
