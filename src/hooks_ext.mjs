import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText, resolvePaths } from './paths.mjs';

/**
 * 16 hook events permitted by Kimi Code 1.5.1 config.toml Zod schema (jsn).
 */
export const CONFIG_HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionResult',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionStart',
  'SessionEnd',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'Notification',
];

/**
 * Additional internal/plugin events accepted at runtime in iRt.
 */
export const RUNTIME_HOOK_EVENTS = [
  ...CONFIG_HOOK_EVENTS,
  'UserPromptQueued',
  'TurnStarted',
  'SessionHeartbeat',
  'TaskStarted',
];

const CONFIG_EVENT_SET = new Set(CONFIG_HOOK_EVENTS);
const ALLOWED_HOOK_KEYS = new Set(['event', 'matcher', 'command', 'timeout']);

/**
 * Validate `[[hooks]]` array matching Kimi Code 1.5.1 ecn = z.object(...).strict().
 */
export function validateHooksConfig(hooksArray) {
  if (hooksArray === undefined) {
    return { valid: true, errors: [], count: 0 };
  }
  if (!Array.isArray(hooksArray)) {
    return { valid: false, errors: ['hooks must be an array of [[hooks]] tables'], count: 0 };
  }

  const errors = [];
  hooksArray.forEach((entry, idx) => {
    const label = `hooks[${idx}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label}: entry must be a TOML table/object`);
      return;
    }

    for (const key of Object.keys(entry)) {
      if (!ALLOWED_HOOK_KEYS.has(key)) {
        errors.push(`${label}: unrecognized key "${key}" (only event, matcher, command, timeout allowed)`);
      }
    }

    if (typeof entry.event !== 'string' || !CONFIG_EVENT_SET.has(entry.event)) {
      errors.push(`${label}: invalid event "${entry.event}"`);
    }

    if (typeof entry.command !== 'string' || entry.command.trim().length === 0) {
      errors.push(`${label}: command must be a non-empty string`);
    }

    if (entry.timeout !== undefined) {
      if (!Number.isInteger(entry.timeout) || entry.timeout < 1 || entry.timeout > 600) {
        errors.push(`${label}: timeout must be an integer between 1 and 600`);
      }
    }

    if (entry.matcher !== undefined) {
      if (typeof entry.matcher !== 'string') {
        errors.push(`${label}: matcher must be a string regex`);
      } else {
        try {
          // eslint-disable-next-line no-new
          new RegExp(entry.matcher);
        } catch (err) {
          errors.push(`${label}: invalid matcher RegExp "${entry.matcher}": ${err.message}`);
        }
      }
    }
  });

  return {
    valid: errors.length === 0,
    errors,
    count: hooksArray.length,
  };
}

function coercePrimitiveMessage(val) {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') {
    return String(val);
  }
  return undefined;
}

/**
 * Evaluate hook subprocess exitCode & stdout/stderr matching controller-*.cjs iUt/aUt/yUt/dH.
 */
export function evaluateHookOutput({
  event = 'UserPromptSubmit',
  exitCode = 0,
  stdout = '',
  stderr = '',
  timedOut = false,
  error = null,
} = {}) {
  const outText = String(stdout || '');
  const errText = String(stderr || '');

  if (error) {
    return {
      action: 'allow',
      errored: true,
      error: String(error),
      exitCode,
      stdout: outText,
      stderr: errText,
      structuredOutput: false,
      injectedContext: null,
    };
  }

  if (timedOut) {
    return {
      action: 'allow',
      timedOut: true,
      exitCode,
      stdout: outText,
      stderr: errText,
      structuredOutput: false,
      injectedContext: null,
    };
  }

  if (exitCode === 2) {
    const reason = errText.trim();
    return {
      action: 'block',
      message: reason,
      reason: reason || `Blocked by ${event} hook`,
      exitCode,
      stdout: outText,
      stderr: errText,
      structuredOutput: false,
      injectedContext: null,
    };
  }

  let message;
  let structuredOutput = false;
  let blockedReason;
  let isDeny = false;

  if (exitCode === 0 && outText.trim().length > 0) {
    try {
      const parsed = JSON.parse(outText.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        structuredOutput = true;
        const topMsg = coercePrimitiveMessage(parsed.message);
        const hso = parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object' && !Array.isArray(parsed.hookSpecificOutput)
          ? parsed.hookSpecificOutput
          : null;
        const innerMsg = hso ? coercePrimitiveMessage(hso.message) : undefined;
        message = topMsg ?? innerMsg;
        if (hso?.permissionDecision === 'deny') {
          isDeny = true;
          blockedReason = typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason.trim()
            ? hso.permissionDecisionReason
            : undefined;
        }
      }
    } catch {
      // Plain text stdout falls back to yUt plain stdout context injection
    }
  }

  if (isDeny) {
    return {
      action: 'block',
      message: message ?? blockedReason,
      reason: blockedReason || `Blocked by ${event} hook`,
      exitCode,
      stdout: outText,
      stderr: errText,
      structuredOutput: true,
      injectedContext: null,
    };
  }

  let contextBody = null;
  if (exitCode === 0) {
    if (message && message.trim().length > 0) {
      contextBody = message.trim();
    } else if (!structuredOutput && outText.trim().length > 0) {
      contextBody = outText.trim();
    }
  }

  const injectedContext = contextBody !== null
    ? `<hook_result hook_event="${event}">\n${contextBody}\n</hook_result>`
    : null;

  return {
    action: 'allow',
    message,
    exitCode,
    stdout: outText,
    stderr: errText,
    structuredOutput,
    injectedContext,
  };
}

function toSnakeCaseKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const snake = k.replaceAll(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
    out[snake] = v;
  }
  return out;
}

/**
 * Dry-run a hook command locally with snake_case stdin JSON matching lUt/pUt/nUt.
 */
export function runHookDryTest({
  event = 'UserPromptSubmit',
  command,
  matcher = '',
  matcherValue = '',
  inputData = {},
  timeoutSec = 10,
  cwd = process.cwd(),
  sessionId = 'dry-test-session',
} = {}) {
  if (!command || typeof command !== 'string' || !command.trim()) {
    throw new Error('Hook command is required');
  }

  if (matcher) {
    let re;
    try {
      re = new RegExp(matcher);
    } catch (err) {
      throw new Error(`Invalid matcher regex: ${err.message}`);
    }
    if (!re.test(String(matcherValue || ''))) {
      return {
        matched: false,
        action: 'skipped',
        matcher,
        matcherValue: String(matcherValue || ''),
      };
    }
  }

  const payload = toSnakeCaseKeys({
    hookEventName: event,
    sessionId,
    cwd,
    ...inputData,
  });

  const startedAt = Date.now();
  const res = spawnSync(command, [], {
    shell: true,
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: Math.max(1, Number(timeoutSec) || 10) * 1000,
    windowsHide: true,
  });

  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  const errorMsg = res.error && !timedOut ? res.error.message : null;
  const evaluated = evaluateHookOutput({
    event,
    exitCode: typeof res.status === 'number' ? res.status : undefined,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    timedOut,
    error: errorMsg,
  });

  return {
    matched: true,
    event,
    durationMs: Date.now() - startedAt,
    payloadSent: payload,
    ...evaluated,
  };
}

function parseCliArgs(argv) {
  const flags = { timeout: 10 };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') flags.config = argv[++i];
    else if (a === '--event') flags.event = argv[++i];
    else if (a === '--command') flags.command = argv[++i];
    else if (a === '--matcher') flags.matcher = argv[++i];
    else if (a === '--matcher-value') flags.matcherValue = argv[++i];
    else if (a === '--input-json') flags.inputJson = argv[++i];
    else if (a === '--timeout') flags.timeout = Number(argv[++i]);
    else if (a === '--cwd') flags.cwd = argv[++i];
    else pos.push(a);
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

async function main() {
  const { parseAndValidateToml } = await import('./kimi_code_config.mjs');
  const parseTomlFile = (cfgPath) => parseAndValidateToml(fs.readFileSync(cfgPath, 'utf8'));
  const paths = resolvePaths();
  const { cmd, flags } = parseCliArgs(process.argv.slice(2));
  const configPath = flags.config ? path.resolve(flags.config) : paths.kimiCodeConfigToml;

  try {
    switch (cmd) {
      case 'validate': {
        if (!fs.existsSync(configPath)) {
          console.log(JSON.stringify({ valid: true, exists: false, configPath, count: 0, errors: [] }, null, 2));
          return;
        }
        const parsed = parseTomlFile(configPath);
        const res = validateHooksConfig(parsed.hooks);
        console.log(JSON.stringify({ configPath, exists: true, ...res }, null, 2));
        if (!res.valid) process.exit(1);
        break;
      }
      case 'list': {
        if (!fs.existsSync(configPath)) {
          console.log(JSON.stringify({ configPath, exists: false, hooks: [] }, null, 2));
          return;
        }
        const parsed = parseTomlFile(configPath);
        const hooks = Array.isArray(parsed.hooks) ? parsed.hooks : [];
        console.log(JSON.stringify({ configPath, exists: true, count: hooks.length, hooks }, null, 2));
        break;
      }
      case 'test': {
        if (!flags.event || !flags.command) {
          throw new Error('用法: node src/hooks_ext.mjs test --event <Event> --command <cmd> [--input-json <json>]');
        }
        const inputData = flags.inputJson ? JSON.parse(flags.inputJson) : {};
        const res = runHookDryTest({
          event: flags.event,
          command: flags.command,
          matcher: flags.matcher,
          matcherValue: flags.matcherValue,
          inputData,
          timeoutSec: flags.timeout,
          cwd: flags.cwd || process.cwd(),
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      default:
        console.log([
          'hooks_ext.mjs —— Kimi Code 1.5.x [[hooks]] 校验与沙箱演练工具',
          '',
          '  node src/hooks_ext.mjs validate [--config <config.toml>]',
          '  node src/hooks_ext.mjs list [--config <config.toml>]',
          '  node src/hooks_ext.mjs test --event <Event> --command <cmd> [--input-json <json>]',
        ].join('\n'));
    }
  } catch (err) {
    console.error(`[ERROR] ${redactText(err.message)}`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`[ERROR] ${redactText(err.message)}`);
    process.exit(1);
  });
}
