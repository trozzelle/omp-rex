import path from "node:path";
import os from "node:os";
import {
	generateRexRuleLua,
	luaQuote,
	resolveOmpBinPath,
	resolveRexConfigDir,
	writeRexLuaFileAtomic,
	type RuleGenerationOptions,
	type RuleVariant,
} from "./rex.ts";

export const OMP_LUA_ACTION_NAMES = ["omp_agents", "omp_launch", "omp_send_tail"] as const;
export type OmpLuaActionName = (typeof OMP_LUA_ACTION_NAMES)[number];

export interface OmpLuaGenerationOptions extends RuleGenerationOptions {
	readonly variant?: RuleVariant;
	/** Defaults to true. False emits only the trust rule. */
	readonly includeActions?: boolean;
}

export function resolveOmpLuaFilePath(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	return path.join(resolveRexConfigDir(env, homeDir), "omp.lua");
}

const INIT_LUA_HINT =
	'Load it from ~/.config/rex/init.lua with: require("omp") (replace require("omp-resume") if present), then run `rex config reload`.';

/**
 * Command Palette actions for Rex Lua 5.1. Pane-derived strings are untrusted: single-line display
 * text goes through `sanitize_line`, and text pasted into another terminal goes through
 * `sanitize_paste`, which removes every ESC so pane output cannot close the bracketed paste early.
 * The Lua block holds no backtick and no dollar-brace, so it stays a raw template; the markdown
 * fence character is built with string.rep("\96", n). Bun escapes non-ASCII characters inside raw
 * templates, so the ellipsis and middle dot are substituted from placeholders.
 */
const OMP_ACTIONS_LUA_TEMPLATE = String.raw`
local TERMINAL_CREATOR = "com.superlogical.terminal"
local MAX_TERMINAL_BLOCKS = 64
local PASTE_START = "\27[200~"
local PASTE_END = "\27[201~"

local STATE_ALIASES = {
  blocked = "blocked", waiting = "blocked", input = "blocked", attention = "blocked",
  error = "error", failed = "error", errored = "error",
  working = "working", busy = "working", running = "working",
  done = "done", complete = "done", completed = "done", finished = "done",
  idle = "idle",
}
local STATE_RANKS = { blocked = 1, error = 2, working = 3, done = 4, idle = 5, unknown = 6 }

local function normalize_state(state)
  if type(state) ~= "string" then return "unknown" end
  return STATE_ALIASES[state:lower()] or "unknown"
end

local function state_rank(state)
  return STATE_RANKS[state] or STATE_RANKS.unknown
end

local function short_id(id)
  if type(id) ~= "string" then return "?" end
  return id:sub(-6)
end

-- One display line: control characters and newlines become spaces, runs of spaces collapse.
local function sanitize_line(value, max_bytes)
  local s = tostring(value == nil and "" or value)
  s = s:gsub("\194[\128-\159]", " ")
  s = s:gsub("%c", " ")
  s = s:gsub("%s+", " ")
  s = s:gsub("^ ", "")
  s = s:gsub(" $", "")
  if max_bytes and #s > max_bytes then
    s = s:sub(1, max_bytes)
    s = s:gsub("[\192-\255][\128-\191]*$", "")
    s = s .. "@ELLIPSIS@"
  end
  return s
end

-- Text for a bracketed paste: no ESC survives, so no sequence (including a re-assembled
-- end-of-paste marker) can reach the target terminal. Newlines and tabs are kept.
local function sanitize_paste(text)
  local s = tostring(text == nil and "" or text)
  s = s:gsub("\27%[20[01]~", "")
  s = s:gsub("\r\n", "\n")
  s = s:gsub("\r", "\n")
  s = s:gsub("[%z\1-\8\11\12\14-\31\127]", "")
  s = s:gsub("\194[\128-\159]", "")
  return s
end

local function decode_file_url(url)
  if type(url) ~= "string" then return nil end
  local p = url:match("^file://[^/]*(/.*)$")
  if p == nil then return nil end
  p = p:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end)
  if p == "" or p:find("%c") then return nil end
  return p
end

local function extract_root_status(records)
  if type(records) ~= "table" then return nil end
  for _, record in ipairs(records) do
    if type(record) == "table" and (type(record.id) ~= "string" or record.id == "") then
      return record
    end
  end
  return nil
end

local function terminal_call(method, session_id, block_id, args)
  return rex.call(TERMINAL_CREATOR .. "." .. method, {
    session_id = session_id,
    block_id = block_id,
    args = args or {},
  })
end

local function focus_cross_session(ctx, target)
  if target.session_id ~= ctx.session_id and ctx.client_id ~= nil then
    pcall(rex.client.queue, "session.select", { session_id = target.session_id })
  end
  local _, err = rex.call("session.focus_block", {
    session_id = target.session_id,
    block_id = target.block_id,
  })
  return err
end

-- Terminal blocks across sessions, the action's own session first, capped at
-- MAX_TERMINAL_BLOCKS. With probe_process, blocks that report no omp status are asked for
-- their foreground process so a plain "omp" in a shell still counts.
local function scan_terminal_blocks(ctx, probe_process)
  pcall(rex.call, "session.attach_all", { event_scope = "session" })
  local listed = rex.call("session.list", {})
  local ordered = {}
  if type(listed) == "table" and type(listed.sessions) == "table" then
    for _, s in ipairs(listed.sessions) do
      if type(s) == "table" and type(s.session_id) == "string" and s.session_id == ctx.session_id then
        ordered[#ordered + 1] = s
      end
    end
    for _, s in ipairs(listed.sessions) do
      if type(s) == "table" and type(s.session_id) == "string" and s.session_id ~= ctx.session_id then
        ordered[#ordered + 1] = s
      end
    end
  end

  local entries, truncated = {}, false
  for _, s in ipairs(ordered) do
    if #entries >= MAX_TERMINAL_BLOCKS then truncated = true; break end
    local blocks = rex.call("session.list_blocks", { session_id = s.session_id })
    if type(blocks) == "table" and type(blocks.blocks) == "table" then
      for _, b in ipairs(blocks.blocks) do
        if type(b) == "table" and b.creator_name == TERMINAL_CREATOR and type(b.block_id) == "string" then
          if #entries >= MAX_TERMINAL_BLOCKS then truncated = true; break end
          local status = terminal_call("program_status", s.session_id, b.block_id)
          local root = type(status) == "table" and extract_root_status(status.records) or nil
          local app = root and (root.effective_app or root.app) or nil
          local fg_name = nil
          if probe_process and not (type(app) == "string" and app:lower() == "omp") then
            local proc = terminal_call("process", s.session_id, b.block_id)
            if type(proc) == "table" and type(proc.foreground) == "table" then
              fg_name = proc.foreground.name
            end
          end
          entries[#entries + 1] = {
            idx = #entries + 1,
            session_id = s.session_id,
            session_label = s.label,
            block_id = b.block_id,
            label = b.label,
            root = root,
            app = app,
            fg_name = fg_name,
            state = root and normalize_state(root.state) or "idle",
            updated_at = root and type(root.updated_at) == "string" and root.updated_at or "",
          }
        end
      end
    end
  end
  return entries, truncated
end

local function sort_by_urgency(entries)
  table.sort(entries, function(a, b)
    local ra, rb = state_rank(a.state), state_rank(b.state)
    if ra ~= rb then return ra < rb end
    if a.updated_at ~= b.updated_at then return a.updated_at > b.updated_at end
    return a.idx < b.idx
  end)
end

local function describe_entry(entry)
  local state = entry.state
  if entry.root and state == "blocked" and type(entry.root.kind) == "string" and entry.root.kind ~= "" then
    state = state .. "(" .. sanitize_line(entry.root.kind, 24) .. ")"
  end
  local parts = { state }
  if entry.session_label ~= nil then parts[#parts + 1] = sanitize_line(entry.session_label, 40) end
  parts[#parts + 1] = short_id(entry.block_id)
  local detail = entry.root and (entry.root.message or entry.root.title) or nil
  if detail ~= nil then
    detail = sanitize_line(detail, 80)
    if detail ~= "" then parts[#parts + 1] = detail end
  end
  return table.concat(parts, " @MIDDOT@ ")
end

local function entry_title(entry)
  local title = sanitize_line(entry.label, 80)
  if title == "" then title = "terminal " .. short_id(entry.block_id) end
  return title
end

local function last_lines(text, count)
  local lines = {}
  -- Rex's Lua panics on a method call over a parenthesized concatenation in a for header.
  local padded = tostring(text or "") .. "\n"
  for line in padded:gmatch("(.-)\n") do
    lines[#lines + 1] = line
  end
  while #lines > 0 and lines[#lines]:match("^%s*$") do
    lines[#lines] = nil
  end
  if #lines == 0 then return "" end
  return table.concat(lines, "\n", math.max(1, #lines - count + 1), #lines)
end

local function safe_fence(text)
  local longest = 0
  for run in text:gmatch("\96+") do
    if #run > longest then longest = #run end
  end
  return string.rep("\96", math.max(3, longest + 1))
end

local function resolve_cwd(ctx)
  if ctx.session_id == nil or ctx.block_id == nil then return nil end
  local proc = terminal_call("process", ctx.session_id, ctx.block_id)
  if type(proc) == "table" and type(proc.foreground) == "table" then
    local cwd = proc.foreground.cwd
    if type(cwd) == "string" and cwd:sub(1, 1) == "/" and not cwd:find("%c") then return cwd end
  end
  local pwd = terminal_call("pwd", ctx.session_id, ctx.block_id)
  if type(pwd) == "table" then return decode_file_url(pwd.pwd) end
  return nil
end

local function warn_unanswered(action, why)
  if why ~= "cancelled" then
    rex.log("warn", action .. ": prompt ended without an answer (" .. tostring(why) .. ")")
  end
end

rex.action{
  name = "omp_agents",
  title = "OMP: Jump to Agent@ELLIPSIS@",
  category = "OMP",
  description = "List terminal agents across sessions, blocked first, and focus the one you choose.",
  keywords = "omp agent blocked radar jump focus",
  args = { blocked_only = "boolean?" },
  run = function(ctx, args)
    local entries = scan_terminal_blocks(ctx, false)
    local agents = {}
    for _, entry in ipairs(entries) do
      if entry.root ~= nil and entry.block_id ~= ctx.block_id
        and (not args.blocked_only or entry.state == "blocked") then
        agents[#agents + 1] = entry
      end
    end
    if #agents == 0 then return { count = 0 } end
    sort_by_urgency(agents)

    local items = {}
    for i, entry in ipairs(agents) do
      items[i] = {
        id = tostring(i),
        title = entry_title(entry),
        subtitle = describe_entry(entry),
        detail = entry.state,
        icon = "terminal",
      }
    end
    local picked, why = rex.ui.pick{
      title = args.blocked_only and "Blocked OMP agents" or "OMP agents",
      placeholder = "Filter agents",
      items = items,
    }
    if picked == nil then
      warn_unanswered("omp_agents", why)
      return
    end
    local target = agents[tonumber(picked)]
    if target == nil then return end
    local err = focus_cross_session(ctx, target)
    if err ~= nil then error(err, 0) end
    return { count = #agents, block_id = target.block_id }
  end,
}

rex.action{
  name = "omp_launch",
  title = "OMP: Launch Here@ELLIPSIS@",
  category = "OMP",
  description = "Start omp in the focused pane's working directory.",
  keywords = "omp launch open split tab float",
  args = { placement = "string?" },
  run = function(ctx, args)
    local placement = args.placement
    if placement ~= nil and placement ~= "split-right" and placement ~= "split-below"
      and placement ~= "window" and placement ~= "float" then
      error("omp_launch: placement must be split-right, split-below, window or float", 0)
    end
    local cwd = resolve_cwd(ctx)
    if placement == nil then
      local picked, why = rex.ui.pick{
        title = "Launch OMP",
        placeholder = "Where should omp open?",
        items = {
          { id = "split-right", title = "Split right", subtitle = sanitize_line(cwd or "default directory", 100), icon = "terminal" },
          { id = "split-below", title = "Split below", subtitle = sanitize_line(cwd or "default directory", 100), icon = "terminal" },
          { id = "window", title = "New window", icon = "plus" },
          { id = "float", title = "Floating pane", icon = "star" },
        },
      }
      if picked == nil then
        warn_unanswered("omp_launch", why)
        return
      end
      placement = picked
    end

    local opts = { command = { OMP_BIN } }
    if cwd ~= nil then opts.cwd = cwd end
    local layout = rex.layout.block{
      flavor = "com.superlogical.terminal.shell",
      label = "omp",
      options = opts,
    }

    local created, err
    if placement == "split-right" then
      created, err = rex.session.new_split{ anchor_id = ctx.block_id, direction = "horizontal", side = "after", focus = true, layout = layout }
    elseif placement == "split-below" then
      created, err = rex.session.new_split{ anchor_id = ctx.block_id, direction = "vertical", side = "after", focus = true, layout = layout }
    elseif placement == "window" then
      created, err = rex.session.new_window{ focus = true, layout = layout }
    else
      created, err = rex.session.new_layer{ bounds = { 0.1, 0.1, 0.8, 0.8 }, focus = true, layout = layout }
    end
    if created == nil then error(err or "omp_launch: could not create the pane", 0) end
    return { placement = placement, cwd = cwd }
  end,
}

rex.action{
  name = "omp_send_tail",
  title = "OMP: Send Pane Tail to OMP@ELLIPSIS@",
  category = "OMP",
  description = "Paste the last lines of this pane into an omp pane without submitting them.",
  keywords = "omp send tail output logs context",
  args = { lines = "integer?", note = "string?", target_block_id = "string?" },
  run = function(ctx, args)
    if ctx.session_id == nil or ctx.block_id == nil then
      error("omp_send_tail: no focused terminal block", 0)
    end
    local count = math.floor(tonumber(args.lines) or 80)
    if count < 1 then count = 1 elseif count > 500 then count = 500 end

    local formatted, ferr = terminal_call("format", ctx.session_id, ctx.block_id,
      { trim = true, unwrap = true, max_bytes = 32768 })
    if formatted == nil then error(ferr or "omp_send_tail: could not read the pane", 0) end
    local tail = last_lines(formatted.content, count)
    if tail == "" then return { sent = false, reason = "empty" } end

    local entries = scan_terminal_blocks(ctx, true)
    local candidates = {}
    for _, entry in ipairs(entries) do
      local app = type(entry.app) == "string" and entry.app:lower() or nil
      local fg = type(entry.fg_name) == "string" and entry.fg_name:lower() or nil
      if entry.block_id ~= ctx.block_id and (app == "omp" or fg == "omp") then
        candidates[#candidates + 1] = entry
      end
    end

    local target
    if args.target_block_id ~= nil then
      for _, entry in ipairs(candidates) do
        if entry.block_id == args.target_block_id then target = entry; break end
      end
      if target == nil then error("omp_send_tail: no live omp pane has that block id", 0) end
    else
      if #candidates == 0 then error("omp_send_tail: no other omp pane found", 0) end
      local items = {}
      for i, entry in ipairs(candidates) do
        items[i] = {
          id = tostring(i),
          title = entry_title(entry),
          subtitle = describe_entry(entry),
          detail = entry.state,
          icon = "terminal",
        }
      end
      local picked, why = rex.ui.pick{
        title = "Send pane tail to which OMP pane?",
        placeholder = "Filter OMP panes",
        items = items,
      }
      if picked == nil then
        warn_unanswered("omp_send_tail", why)
        return
      end
      target = candidates[tonumber(picked)]
      if target == nil then return end
    end

    local note = args.note
    if note == nil then
      local text, why = rex.ui.input{
        title = "Note for OMP (optional)",
        placeholder = "What should omp look at?",
        confirm = "Send",
      }
      if text == nil then
        warn_unanswered("omp_send_tail", why)
        return
      end
      note = text
    end

    local source = sanitize_line(ctx.block_id, 80)
    local body = sanitize_paste(tail)
    local fence = safe_fence(body)
    local parts = {}
    local clean_note = sanitize_paste(note)
    if clean_note:match("%S") then parts[#parts + 1] = clean_note .. "\n\n" end
    parts[#parts + 1] = "Terminal output (last " .. count .. " lines of pane " .. short_id(source) .. "):\n"
    parts[#parts + 1] = fence .. "\n" .. body .. "\n" .. fence .. "\n"
    local payload = table.concat(parts)

    local _, werr = terminal_call("write", target.session_id, target.block_id,
      { data = PASTE_START .. sanitize_paste(payload) .. PASTE_END })
    if werr ~= nil then error(werr, 0) end
    local err = focus_cross_session(ctx, target)
    if err ~= nil then error(err, 0) end
    return { sent = true, lines = count, target_block_id = target.block_id }
  end,
}

-- Key bindings are not set by default. Uncomment to bind the actions:
-- rex.bind("alt+cmd+a", "omp_agents")
-- rex.bind("alt+cmd+b", "omp_agents", { blocked_only = true })
-- rex.bind("alt+cmd+l", "omp_launch")
-- rex.bind("alt+cmd+t", "omp_send_tail")
`;

const OMP_ACTIONS_LUA_BODY = OMP_ACTIONS_LUA_TEMPLATE.replaceAll("@ELLIPSIS@", "\u2026").replaceAll(
	"@MIDDOT@",
	"\u00b7",
);

export function renderOmpLua(options: OmpLuaGenerationOptions = {}): {
	readonly lua: string;
	readonly initLuaHint: string;
} {
	const { variant = "full", includeActions, ...ruleOptions } = options;
	const rule = generateRexRuleLua(variant, ruleOptions)
		.replace('require("omp-resume")', 'require("omp")')
		.replace("`/rex rule --write`", "`/rex lua --write`");
	if (includeActions === false) return { lua: rule, initLuaHint: INIT_LUA_HINT };

	const ompBin = resolveOmpBinPath(ruleOptions.ompBinPath);
	const lua = [
		rule,
		"-- OMP actions for the Rex Command Palette (Rex Lua 5.1).",
		`local OMP_BIN = ${luaQuote(ompBin)}`,
		OMP_ACTIONS_LUA_BODY,
	].join("\n");
	return { lua, initLuaHint: INIT_LUA_HINT };
}

export function writeOmpLuaFile(
	options: OmpLuaGenerationOptions & {
		readonly targetPath?: string;
		readonly env?: Readonly<NodeJS.ProcessEnv>;
		readonly homeDir?: string;
	} = {},
): { readonly path: string; readonly initLuaPath: string } {
	const { targetPath, env = process.env, homeDir = os.homedir(), ...renderOptions } = options;
	const destPath = writeRexLuaFileAtomic(
		targetPath ?? resolveOmpLuaFilePath(env, homeDir),
		renderOmpLua(renderOptions).lua,
	);
	return {
		path: destPath,
		initLuaPath: path.join(resolveRexConfigDir(env, homeDir), "init.lua"),
	};
}
