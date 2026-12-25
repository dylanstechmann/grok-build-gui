'use strict';

/**
 * Mapping from `grok -p --output-format streaming-messages-json` (and legacy
 * `stream-json` / `streaming-json`) NDJSON events to compact UI events.
 * Zero VS Code dependencies so it can be exercised directly with Node.
 */

const TOOL_NAMES = {
  shellToolCall: 'Shell',
  readToolCall: 'Read',
  writeToolCall: 'Write',
  editToolCall: 'Edit',
  searchReplaceToolCall: 'Edit',
  grepToolCall: 'Grep',
  listDirToolCall: 'List',
  webSearchToolCall: 'Web search',
  webFetchToolCall: 'Web fetch',
  taskToolCall: 'Subagent',
  todoWriteToolCall: 'Todo',
};

const FUNCTION_TOOL_NAMES = {
  search_replace: 'Edit',
  edit: 'Edit',
  edit_file: 'Edit',
  write: 'Write',
  write_file: 'Write',
  read: 'Read',
  read_file: 'Read',
  delete: 'Delete',
  delete_file: 'Delete',
  shell: 'Shell',
  bash: 'Shell',
  run_terminal_cmd: 'Shell',
  run_terminal_command: 'Shell',
  grep: 'Grep',
  list_dir: 'List',
  web_search: 'Web search',
  web_fetch: 'Web fetch',
  todo_write: 'Todo',
  task: 'Subagent',
  spawn_subagent: 'Subagent',
  kill_command_or_subagent: 'Stop task',
  get_command_or_subagent_output: 'Task output',
  enter_plan_mode: 'Plan mode',
  exit_plan_mode: 'Plan mode',
  use_tool: 'MCP call',
  search_tool: 'MCP search',
  ask_user_question: 'Question',
};

function parseArguments(value) {
  if (typeof value !== 'string') return value || {};
  try { return JSON.parse(value); } catch (_) { return { arguments: value }; }
}

function prettyToolName(variant) {
  const key = String(variant || 'tool');
  if (TOOL_NAMES[key]) return TOOL_NAMES[key];
  if (FUNCTION_TOOL_NAMES[key]) return FUNCTION_TOOL_NAMES[key];
  if (key.includes('__')) {
    const parts = key.split('__');
    return `${parts[0]}: ${parts.slice(1).join('__').replace(/_/g, ' ')}`;
  }
  const base = key.replace(/ToolCall$/, '').replace(/Tool$/, '').replace(/_/g, ' ');
  const spaced = base.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function toolIdentity(variant, body) {
  const isFunction = variant === 'function' || (body && typeof body.name === 'string' && !TOOL_NAMES[variant]);
  if (isFunction) {
    const id = String((body && body.name) || '');
    return {
      name: prettyToolName(id || 'Tool'),
      args: parseArguments(body && body.arguments) || {},
    };
  }
  return { name: prettyToolName(variant), args: (body && body.args) || body || {} };
}

function tryDecodeByteArray(arr) {
  if (!Array.isArray(arr) || !arr.length) return null;
  if (typeof arr[0] !== 'number') return null;
  try { return Buffer.from(arr).toString('utf8'); } catch (_) { return null; }
}

function extractReadableObjectText(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.output_for_prompt === 'string' && obj.output_for_prompt) return obj.output_for_prompt;
  if (typeof obj.tool_output_for_prompt_concise === 'string' && obj.tool_output_for_prompt_concise) return obj.tool_output_for_prompt_concise;
  if (typeof obj.tool_output_for_prompt === 'string' && obj.tool_output_for_prompt) return obj.tool_output_for_prompt;
  const edits = obj.EditsApplied || obj.editsApplied;
  if (edits && typeof edits === 'object') {
    const t = extractReadableObjectText(edits);
    if (t) return t;
  }
  const fileContent = obj.FileContent || obj.fileContent;
  if (fileContent && typeof fileContent === 'object') {
    if (typeof fileContent.content_concise === 'string') return fileContent.content_concise;
    if (typeof fileContent.content === 'string') return fileContent.content;
    if (typeof fileContent.raw_output === 'string') return fileContent.raw_output;
  }
  if (typeof obj.content_concise === 'string') return obj.content_concise;
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.stdout === 'string') return obj.stdout;
  if (typeof obj.output === 'string') return obj.output;
  if (Array.isArray(obj.output)) {
    const decoded = tryDecodeByteArray(obj.output);
    if (decoded !== null) return decoded;
  }
  if (typeof obj.message === 'string') return obj.message;
  if (typeof obj.error === 'string') return obj.error;
  // Tagged Rust enum payloads like { type: "ReadFile", FileNotFound: "Error: ..." }
  if (typeof obj.type === 'string') {
    const otherKeys = Object.keys(obj).filter((k) => k !== 'type');
    if (otherKeys.length === 1) {
      const inner = obj[otherKeys[0]];
      if (typeof inner === 'string') return inner;
      if (inner && typeof inner === 'object') {
        const nested = extractReadableObjectText(inner);
        if (nested !== null) return nested;
      }
    }
  }
  return null;
}

function isGrokToolEnvelope(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (
    typeof obj.output_for_prompt === 'string' ||
    typeof obj.tool_output_for_prompt_concise === 'string' ||
    typeof obj.tool_output_for_prompt === 'string' ||
    (obj.EditsApplied && typeof obj.EditsApplied === 'object') ||
    (obj.editsApplied && typeof obj.editsApplied === 'object') ||
    (obj.FileContent && typeof obj.FileContent === 'object') ||
    (obj.fileContent && typeof obj.fileContent === 'object')
  ) {
    return true;
  }
  // Tagged Rust enum payloads emitted by grok CLI, e.g.
  // { type: "ReadFile", FileNotFound: "Error: ..." } or { type: "Bash", output: [...], exit_code: 0 }
  if (typeof obj.type === 'string' && /^[A-Z][A-Za-z0-9]+$/.test(obj.type)) {
    const otherKeys = Object.keys(obj).filter((k) => k !== 'type');
    if (otherKeys.length === 1 && /^[A-Z]/.test(otherKeys[0])) return true;
    if (Array.isArray(obj.output) && typeof obj.output[0] === 'number') return true;
    if (typeof obj.exit_code === 'number') return true;
  }
  return false;
}

function summarizeWebSearchResult(content) {
  if (!content) return { ok: true, detail: null };
  if (typeof content === 'object' && !Array.isArray(content) && content.type === 'web_search_tool_result_error') {
    return { ok: false, detail: String(content.error_code || content.message || 'Web search failed') };
  }
  if (Array.isArray(content)) {
    const lines = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'web_search_result') {
        const title = item.title || item.url || 'Result';
        lines.push(item.url ? `- ${title} (${item.url})` : `- ${title}`);
      } else {
        const s = summarize(item, 400);
        if (s) lines.push(s);
      }
    }
    return { ok: true, detail: lines.length ? lines.join('\n') : summarize(content) };
  }
  return { ok: true, detail: summarize(content) };
}

function formatImageBlock(block) {
  const mediaType = (block.source && typeof block.source.media_type === 'string' && block.source.media_type)
    || (typeof block.media_type === 'string' && block.media_type)
    || (typeof block.mime_type === 'string' && block.mime_type)
    || 'unknown';
  return `[image: ${mediaType}]`;
}

function summarize(value, limit) {
  if (value === undefined || value === null) return null;
  const max = limit || 4000;
  let text = null;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        const extracted = isGrokToolEnvelope(parsed) ? extractReadableObjectText(parsed) : null;
        text = extracted !== null ? extracted : value;
      } catch (_) {
        text = value;
      }
    } else {
      text = value;
    }
  } else if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (item && item.type === 'text' && typeof item.text === 'string') parts.push(summarize(item.text, max));
      else if (item && item.type === 'image') parts.push(formatImageBlock(item));
      else {
        const s = summarize(item, max);
        if (s) parts.push(s);
      }
    }
    text = parts.join('\n');
  } else if (typeof value === 'object') {
    if (value.type === 'image') {
      text = formatImageBlock(value);
    } else {
      text = extractReadableObjectText(value);
      if (text === null) {
        try { text = JSON.stringify(value); } catch (_) { text = String(value); }
      }
    }
  } else {
    text = String(value);
  }

  if (text === null || text === undefined) return null;
  text = String(text);
  return text.length > max ? text.slice(0, max) + '\n… truncated' : text;
}

function resultOutcome(result) {
  if (!result || typeof result !== 'object') return { ok: null, detail: null };
  if (result.success !== undefined) return { ok: true, detail: summarize(result.success) };
  if (result.error !== undefined) return { ok: false, detail: summarize(result.error) };
  if (result.failure !== undefined) return { ok: false, detail: summarize(result.failure) };
  if (result.spawnError !== undefined) return { ok: false, detail: summarize(result.spawnError) };
  return { ok: null, detail: summarize(result) };
}

function extractContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const input = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0;
  // In `grok usage` turn payloads (`inputTokens` + `cachedReadTokens`),
  // `inputTokens` already includes cached reads — avoid double-counting them.
  const isGrokUsageShape =
    usage.cachedReadTokens !== undefined &&
    usage.input_tokens === undefined &&
    usage.cache_read_input_tokens === undefined;
  const cacheRead = isGrokUsageShape
    ? 0
    : (Number(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens ?? 0) || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? usage.cacheWriteTokens ?? usage.cacheCreationTokens ?? 0) || 0;
  const output = Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0;
  return input + cacheRead + cacheCreate + output;
}

function extractContextWindowFromModelUsage(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  for (const key of Object.keys(modelUsage)) {
    const entry = modelUsage[key];
    if (entry && typeof entry.contextWindow === 'number' && entry.contextWindow > 0) {
      return entry.contextWindow;
    }
  }
  return null;
}

function mergeUsage(base, delta) {
  if (!base || typeof base !== 'object') return delta && typeof delta === 'object' ? { ...delta } : null;
  if (!delta || typeof delta !== 'object') return { ...base };
  const merged = { ...base };
  for (const [key, val] of Object.entries(delta)) {
    if (val === undefined || val === null) continue;
    // Preserve positive token counts from message_start when message_delta zeroes them out.
    if (val === 0 && typeof merged[key] === 'number' && merged[key] > 0) continue;
    merged[key] = val;
  }
  return merged;
}

/**
 * Creates a stateful per-turn NDJSON event mapper.
 * Handles both `streaming-messages-json` (Anthropic-style stream_event + assistant + user + result)
 * and `stream-json` (with or without `--include-partial-messages`), deduplicating trailing whole
 * messages so streamed replies are never doubled.
 */
function createStreamMapper() {
  const blocks = new Map();
  let streamedInMsg = {
    text: false,
    thinking: false,
    toolIds: new Set(),
    toolResultIds: new Set(),
    hadStreamEvents: false,
    hadFinalUsage: false,
    lastContextTokens: 0,
    startUsage: null,
  };
  let streamJsonDeltaBuf = '';
  let streamJsonDeltaChunks = 0;
  let streamJsonSawTimestamp = false;
  const unknownEvents = new Map();
  let unknownTotal = 0;

  function recordUnknown(key) {
    unknownTotal++;
    const label = String(key || 'unknown').slice(0, 64);
    if (unknownEvents.has(label)) {
      unknownEvents.set(label, unknownEvents.get(label) + 1);
    } else if (unknownEvents.size < 32) {
      unknownEvents.set(label, 1);
    }
  }

  function resetStreamJsonBuf() {
    streamJsonDeltaBuf = '';
    streamJsonDeltaChunks = 0;
    streamJsonSawTimestamp = false;
  }

  function resetStreamedInMsg(hadStreamEvents) {
    blocks.clear();
    streamedInMsg = {
      text: false,
      thinking: false,
      toolIds: new Set(),
      toolResultIds: new Set(),
      hadStreamEvents: !!hadStreamEvents,
      hadFinalUsage: false,
      lastContextTokens: 0,
      startUsage: null,
    };
  }

  function map(ev) {
    const out = [];
    if (!ev || typeof ev !== 'object') return out;

    switch (ev.type) {
      case 'system':
        resetStreamJsonBuf();
        if (ev.subtype === 'init') {
          out.push({
            kind: 'system',
            sessionId: ev.session_id,
            model: ev.model,
            permissionMode: ev.permissionMode,
            cwd: ev.cwd,
            auth: ev.apiKeySource,
            skills: Array.isArray(ev.skills) ? ev.skills : undefined,
          });
        }
        break;

      case 'stream_event': {
        resetStreamJsonBuf();
        const se = ev.event;
        if (!se || typeof se !== 'object') break;
        switch (se.type) {
          case 'message_start': {
            resetStreamedInMsg(true);
            const startUsage = se.message && se.message.usage;
            if (startUsage && typeof startUsage === 'object') {
              streamedInMsg.startUsage = { ...startUsage };
              const contextTokens = extractContextTokens(startUsage);
              if (contextTokens > 0) {
                streamedInMsg.lastContextTokens = contextTokens;
                out.push({ kind: 'usage_update', contextTokens, usage: startUsage });
              }
            }
            break;
          }

          case 'content_block_start': {
            streamedInMsg.hadStreamEvents = true;
            const cb = se.content_block || {};
            const hasInput = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0 ? cb.input : null;
            blocks.set(se.index, {
              type: cb.type,
              id: cb.id || null,
              name: cb.name || 'tool',
              partialJson: '',
              hasInput,
            });
            if (cb.type === 'thinking' && cb.thinking) {
              streamedInMsg.thinking = true;
              out.push({ kind: 'thinking_delta', text: cb.thinking });
            } else if (cb.type === 'text' && cb.text) {
              streamedInMsg.text = true;
              out.push({ kind: 'text_delta', text: cb.text });
            } else if (cb.type === 'web_search_tool_result' && cb.tool_use_id) {
              streamedInMsg.toolResultIds.add(cb.tool_use_id);
              const { ok, detail } = summarizeWebSearchResult(cb.content);
              out.push({
                kind: 'tool_end',
                id: cb.tool_use_id,
                name: 'Web search',
                ok,
                result: detail,
              });
            }
            break;
          }

          case 'content_block_delta': {
            streamedInMsg.hadStreamEvents = true;
            const d = se.delta || {};
            const b = blocks.get(se.index);
            if (d.type === 'thinking_delta' && d.thinking) {
              streamedInMsg.thinking = true;
              out.push({ kind: 'thinking_delta', text: d.thinking });
            } else if (d.type === 'text_delta' && d.text) {
              streamedInMsg.text = true;
              out.push({ kind: 'text_delta', text: d.text });
            } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && b) {
              b.partialJson += d.partial_json;
            }
            break;
          }

          case 'content_block_stop': {
            const b = blocks.get(se.index);
            blocks.delete(se.index);
            if (!b) break;
            if (b.type === 'thinking') {
              out.push({ kind: 'thinking_done' });
            } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
              const args = b.partialJson ? parseArguments(b.partialJson) : (b.hasInput || {});
              if (b.id) streamedInMsg.toolIds.add(b.id);
              out.push({
                kind: 'tool_start',
                id: b.id,
                name: prettyToolName(b.name || 'tool'),
                args,
              });
            }
            break;
          }

          case 'message_delta': {
            if (se.usage && typeof se.usage === 'object') {
              const merged = mergeUsage(streamedInMsg.startUsage, se.usage);
              const contextTokens = extractContextTokens(merged);
              if (contextTokens > 0) {
                streamedInMsg.hadFinalUsage = true;
                streamedInMsg.lastContextTokens = contextTokens;
                out.push({ kind: 'usage_update', contextTokens, usage: merged });
              }
            }
            break;
          }

          case 'message_stop':
          case 'ping':
            break;

          default:
            if (se.type) recordUnknown(`stream_event:${se.type}`);
            break;
        }
        break;
      }

      case 'thinking':
        resetStreamJsonBuf();
        if (ev.subtype === 'delta' && ev.text) out.push({ kind: 'thinking_delta', text: ev.text });
        else if (ev.subtype === 'completed') out.push({ kind: 'thinking_done' });
        break;

      case 'thought': {
        resetStreamJsonBuf();
        const thoughtText = typeof ev.text === 'string'
          ? ev.text
          : (typeof ev.thought === 'string' ? ev.thought : (typeof ev.content === 'string' ? ev.content : ''));
        if (ev.subtype === 'completed' || ev.done === true) {
          if (thoughtText) out.push({ kind: 'thinking_delta', text: thoughtText });
          out.push({ kind: 'thinking_done' });
        } else if (thoughtText) {
          out.push({ kind: 'thinking_delta', text: thoughtText });
        }
        break;
      }

      case 'text': {
        resetStreamJsonBuf();
        const textVal = typeof ev.text === 'string'
          ? ev.text
          : (typeof ev.delta === 'string' ? ev.delta : (typeof ev.content === 'string' ? ev.content : ''));
        if (textVal) out.push({ kind: 'text_delta', text: textVal });
        break;
      }

      case 'assistant': {
        const msg = ev.message || {};
        const content = msg.content || [];
        const fromStreamEvents = streamedInMsg.hadStreamEvents;

        if (msg.usage && typeof msg.usage === 'object') {
          const merged = fromStreamEvents
            ? mergeUsage(streamedInMsg.startUsage, msg.usage)
            : msg.usage;
          const contextTokens = extractContextTokens(merged);
          const shouldEmitUsage = contextTokens > 0 && (
            !fromStreamEvents ||
            !streamedInMsg.hadFinalUsage ||
            contextTokens > streamedInMsg.lastContextTokens
          );
          if (shouldEmitUsage) {
            streamedInMsg.hadFinalUsage = true;
            streamedInMsg.lastContextTokens = contextTokens;
            out.push({ kind: 'usage_update', contextTokens, usage: merged });
          }
        }

        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'thinking') {
            const thought = block.thinking || block.text;
            if (!streamedInMsg.thinking && thought) {
              out.push({ kind: 'thinking_delta', text: thought });
              out.push({ kind: 'thinking_done' });
            }
          } else if (block.type === 'text' && block.text) {
            if (fromStreamEvents) {
              if (!streamedInMsg.text) {
                out.push({ kind: 'text_delta', text: block.text });
              }
            } else {
              // In `stream-json --include-partial-messages`, grok emits timestamped delta
              // assistant messages followed by a full assembled assistant message with
              // identical text. Require `streamJsonSawTimestamp` so non-partial multi-step
              // assistant messages that happen to repeat identical text are never dropped.
              if (ev.timestamp_ms !== undefined) streamJsonSawTimestamp = true;
              const isWholeDuplicate =
                streamJsonSawTimestamp &&
                streamJsonDeltaBuf.length > 0 &&
                block.text === streamJsonDeltaBuf &&
                (streamJsonDeltaChunks >= 2 || ev.timestamp_ms === undefined);
              if (isWholeDuplicate) {
                resetStreamJsonBuf();
              } else {
                streamJsonDeltaBuf += block.text;
                streamJsonDeltaChunks += 1;
                out.push({ kind: 'text_delta', text: block.text });
              }
            }
          } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
            resetStreamJsonBuf();
            if (block.id && streamedInMsg.toolIds.has(block.id)) continue;
            if (block.id) streamedInMsg.toolIds.add(block.id);
            out.push({
              kind: 'tool_start',
              id: block.id,
              name: prettyToolName(block.name || 'tool'),
              args: block.input || {},
            });
          } else if (block.type === 'web_search_tool_result' && block.tool_use_id) {
            resetStreamJsonBuf();
            if (streamedInMsg.toolResultIds.has(block.tool_use_id)) continue;
            streamedInMsg.toolResultIds.add(block.tool_use_id);
            const { ok, detail } = summarizeWebSearchResult(block.content);
            out.push({
              kind: 'tool_end',
              id: block.tool_use_id,
              name: 'Web search',
              ok,
              result: detail,
            });
          }
        }
        if (fromStreamEvents) resetStreamedInMsg(false);
        break;
      }

      case 'user': {
        const content = (ev.message && ev.message.content) || [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_result') {
            resetStreamJsonBuf();
            out.push({
              kind: 'tool_end',
              id: block.tool_use_id,
              name: 'Tool',
              ok: block.is_error === true ? false : true,
              result: summarize(block.content),
            });
          }
        }
        break;
      }

      case 'tool_call': {
        resetStreamJsonBuf();
        const call = ev.tool_call || {};
        const variant = Object.keys(call)[0] || 'tool';
        const body = call[variant] || {};
        const identity = toolIdentity(variant, body);
        if (ev.subtype === 'started') {
          out.push({ kind: 'tool_start', id: ev.call_id, name: identity.name, args: identity.args });
        } else if (ev.subtype === 'completed') {
          const { ok, detail } = resultOutcome(body.result);
          out.push({ kind: 'tool_end', id: ev.call_id, name: identity.name, ok, result: detail });
        }
        break;
      }

      case 'result': {
        resetStreamJsonBuf();
        const contextWindow = extractContextWindowFromModelUsage(ev.modelUsage);
        const errors = Array.isArray(ev.errors)
          ? ev.errors.map((e) => summarize(e)).filter(Boolean)
          : [];
        const ok = ev.subtype === 'success' && !ev.is_error;
        const text = ev.result || (!ok && errors.length ? errors.join('\n') : ev.result);
        out.push({
          kind: 'result',
          ok,
          durationMs: ev.duration_ms,
          costUsd: ev.total_cost_usd,
          usage: ev.usage || null,
          contextWindow,
          text,
          errors: errors.length ? errors : undefined,
          sessionId: ev.session_id,
          stopReason: ev.stop_reason || null,
        });
        break;
      }

      case 'end': {
        resetStreamJsonBuf();
        const contextWindow = extractContextWindowFromModelUsage(ev.modelUsage);
        out.push({
          kind: 'result',
          ok: true,
          costUsd: ev.total_cost_usd,
          sessionId: ev.sessionId,
          stopReason: ev.stopReason,
          usage: ev.usage || null,
          contextWindow,
        });
        break;
      }

      default:
        if (ev.type) recordUnknown(ev.type);
        break;
    }
    return out;
  }

  function getUnknownEvents() {
    const types = {};
    for (const [k, v] of unknownEvents.entries()) types[k] = v;
    return { total: unknownTotal, types };
  }

  return { map, getUnknownEvents };
}

function mapStreamEvent(ev) {
  return createStreamMapper().map(ev);
}

module.exports = {
  createStreamMapper,
  mapStreamEvent,
  prettyToolName,
  summarize,
  extractContextTokens,
};
