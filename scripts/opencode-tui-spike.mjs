#!/usr/bin/env node
/**
 * Focused OpenCode 2.5.1 SPIKE probe for S7 (TUI / dispatcher / routing).
 *
 * This script collects reproducible, version-pinned evidence for the five S7
 * questions: TUI plugin packaging/loading contract, /dogent keymap slash
 * arguments, active-session/agent identity source, targeted-prompt /
 * isolated-session routing options, and question-cancel semantics.
 *
 * It is evidence-first: it reports static SDK/type observations from the pinned
 * @opencode-ai/plugin package present in this workspace and prints a manual
 * runtime checklist for behavior that cannot be proven from types alone.
 * It never claims undocumented runtime behavior as verified.
 *
 * Usage:
 *   node scripts/opencode-tui-spike.mjs
 *   OPENCODE_BIN=/path/to/opencode node scripts/opencode-tui-spike.mjs
 *
 * Exit code: 0 when the probe completes (observations/limits are reported).
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXPECTED_PLUGIN_VERSION = "2.5.1";

const CANDIDATE_PLUGIN_ROOTS = [
  join(ROOT, "node_modules/@opencode-ai/plugin"),
  join(ROOT, "node_modules/@opencode/.ignored_plugin"),
];

function readText(path) {
  return readFileSync(path, "utf8");
}

function exists(path) {
  return existsSync(path);
}

function findPluginRoot() {
  for (const candidate of CANDIDATE_PLUGIN_ROOTS) {
    if (exists(join(candidate, "package.json"))) return candidate;
  }
  return null;
}

function lineMatches(text, pattern) {
  return text.split("\n").filter((line) => pattern.test(line)).slice(0, 20);
}

function has(text, needle) {
  return text.includes(needle);
}

function printSection(title) {
  process.stdout.write(`\n== ${title} ==\n`);
}

function printKV(label, value) {
  process.stdout.write(`- ${label}: ${value}\n`);
}

function printList(label, items) {
  process.stdout.write(`- ${label}:\n`);
  for (const item of items) process.stdout.write(`  - ${item}\n`);
}

function opencodeVersion() {
  const bin = process.env.OPENCODE_BIN ?? "opencode";
  const result = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 });
  if (result.error) return { bin, version: null, error: String(result.error.message ?? result.error) };
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { bin, version: text || null, error: result.status === 0 ? null : `exit ${result.status}` };
}

function observeTuiPackaging(pluginRoot, pkg) {
  const exports = pkg.exports ?? {};
  const tuiIndex = join(pluginRoot, "dist/tui/index.d.ts");
  const tuiPlugin = join(pluginRoot, "dist/tui/plugin.d.ts");
  const tuiContext = join(pluginRoot, "dist/tui/context.d.ts");
  const indexText = exists(tuiIndex) ? readText(tuiIndex) : "";
  const pluginText = exists(tuiPlugin) ? readText(tuiPlugin) : "";
  const contextText = exists(tuiContext) ? readText(tuiContext) : "";
  return {
    exportKeys: Object.keys(exports),
    hasTuiExport: Object.prototype.hasOwnProperty.call(exports, "./tui"),
    hasRootExport: Object.prototype.hasOwnProperty.call(exports, "."),
    tuiIndexExists: exists(tuiIndex),
    tuiPluginExists: exists(tuiPlugin),
    tuiContextExists: exists(tuiContext),
    tuiDefine: has(pluginText, "export declare function define"),
    tuiSetupContext: has(pluginText, "readonly setup: (context: Context)"),
    contextHasKeymap: has(contextText, "readonly keymap: Keymap"),
    contextHasDialog: has(contextText, "readonly dialog: Dialog"),
    contextHasToast: has(contextText, "readonly toast: Toast"),
    contextHasSlot: has(contextText, "readonly slot:"),
    contextHasDataSession: has(contextText, "readonly session:"),
    contextHasLocation: has(contextText, "readonly location: LocationRef | undefined"),
    contextHasClient: has(contextText, "readonly client: OpenCodeClient"),
    tuiIndexExports: lineMatches(indexText, /^export /).map((l) => l.trim()),
  };
}

function observeSlashArgs(pluginRoot) {
  const contextPath = join(pluginRoot, "dist/tui/context.d.ts");
  const text = exists(contextPath) ? readText(contextPath) : "";
  return {
    file: contextPath,
    exists: exists(contextPath),
    hasKeymapLayer: has(text, "layer(factory: () => KeymapLayer): void"),
    hasSlash: has(text, "readonly slash?: {"),
    hasSlashName: has(text, "readonly name: string;"),
    hasSlashAliases: has(text, "readonly aliases?: string[];"),
    hasSlashArguments: has(text, "readonly arguments?: true;"),
    hasRunInput: has(text, "readonly run: (input?: string, event?: KeyEvent) => void | false | Promise<void>;"),
    hasDispatch: has(text, "dispatch(id: string, input?: string): void;"),
  };
}

function observeIdentity(pluginRoot) {
  const contextPath = join(pluginRoot, "dist/tui/context.d.ts");
  const text = exists(contextPath) ? readText(contextPath) : "";
  return {
    file: contextPath,
    exists: exists(contextPath),
    hasRouteSession: has(text, 'readonly type: "session";') && has(text, "readonly sessionID: string;"),
    hasRouterCurrent: has(text, "current(): Route;"),
    hasTabsList: has(text, "readonly active: boolean;") && has(text, "readonly sessionID: string;"),
    hasDataSessionGet: has(text, "get(sessionID: string): SessionInfo | undefined;"),
    hasDataSessionStatus: has(text, 'status(sessionID: string): "idle" | "running";'),
    hasLocationDefault: has(text, "default(): LocationRef;"),
    hasActiveAgentField: /activeAgent|currentAgent/.test(text),
    hasCurrentSessionField: /currentSession|activeSessionID/.test(text),
  };
}

function observeRouting(pluginRoot) {
  const promiseSession = join(pluginRoot, "dist/promise/session.d.ts");
  const clientTypes = join(ROOT, "node_modules/@opencode/client/dist/promise/generated/types.d.ts");
  const clientClient = join(ROOT, "node_modules/@opencode/client/dist/promise/client.d.ts");
  const sessionText = exists(promiseSession) ? readText(promiseSession) : "";
  const typesText = exists(clientTypes) ? readText(clientTypes) : "";
  const clientText = exists(clientClient) ? readText(clientClient) : "";
  const pickType = (name) => {
    const marker = `export type ${name} = {`;
    const start = typesText.indexOf(marker);
    if (start === -1) return null;
    const end = typesText.indexOf("};", start);
    return end === -1 ? typesText.slice(start, start + 300) : typesText.slice(start, end + 2);
  };
  return {
    sessionDomainFile: promiseSession,
    sessionDomainHasSwitchAgent: has(sessionText, '"switchAgent"'),
    sessionDomainHasPrompt: has(sessionText, '"prompt"'),
    sessionDomainHasCommand: has(sessionText, '"command"'),
    sessionDomainHasCreate: has(sessionText, '"create"'),
    clientHasActive: has(clientText, "active:"),
    clientHasSwitchAgent: has(clientText, "switchAgent:"),
    clientHasPrompt: has(clientText, "prompt:"),
    clientHasCommand: has(clientText, "command:"),
    clientHasCreate: has(clientText, "create:"),
    switchAgentInput: pickType("SessionSwitchAgentInput"),
    promptInput: pickType("SessionPromptInput"),
    createInput: pickType("SessionCreateInput"),
    commandInput: pickType("SessionCommandInput"),
  };
}

function observeQuestionCancel(pluginRoot) {
  const tuiContext = join(pluginRoot, "dist/tui/context.d.ts");
  const clientTypes = join(ROOT, "node_modules/@opencode/client/dist/promise/generated/types.d.ts");
  const tuiText = exists(tuiContext) ? readText(tuiContext) : "";
  const typesText = exists(clientTypes) ? readText(clientTypes) : "";
  const pickType = (name) => {
    const marker = `export type ${name} = {`;
    const start = typesText.indexOf(marker);
    if (start === -1) return null;
    const end = typesText.indexOf("};", start);
    return end === -1 ? typesText.slice(start, start + 300) : typesText.slice(start, end + 2);
  };
  return {
    tuiHasFormCancel: has(tuiText, "cancel(input: SessionFormCancelInput, location?: LocationRef): Promise<void>;"),
    tuiHasFormReply: has(tuiText, "reply(input: SessionFormReplyInput, location?: LocationRef): Promise<void>;"),
    tuiHasDialogSelect: has(tuiText, "select<Value>(options: DialogSelectOptions<Value>): Promise<Value | undefined>;"),
    tuiHasDialogPrompt: has(tuiText, "prompt(options: DialogPromptOptions): Promise<string | undefined>;"),
    tuiHasDialogConfirm: has(tuiText, "confirm(options: DialogConfirmOptions): Promise<boolean | undefined>;"),
    formCancelInput: pickType("SessionFormCancelInput"),
    formReplyInput: pickType("SessionFormReplyInput"),
  };
}

function main() {
  printSection("S7 SPIKE 7 (T-091) OpenCode 2.5.1 TUI/dispatcher/routing/question probe");
  printKV("date", new Date().toISOString());
  printKV("node", process.version);
  printKV("cwd", process.cwd());

  const oc = opencodeVersion();
  printKV("opencode_bin", oc.bin);
  printKV("opencode_version_observed", oc.version ?? `NOT OBSERVED (${oc.error ?? "unknown"})`);

  const pluginRoot = findPluginRoot();
  printKV("plugin_root", pluginRoot ?? "NOT FOUND");
  if (!pluginRoot) {
    printKV("result", "NOT OBSERVED (pinned @opencode-ai/plugin package not found)");
    printManualChecklist();
    process.exit(0);
  }

  const pkg = JSON.parse(readText(join(pluginRoot, "package.json")));
  printKV("plugin_name", pkg.name ?? "unknown");
  printKV("plugin_version", pkg.version ?? "unknown");
  printKV("plugin_version_matches_expected_2_5_1", String(pkg.version === EXPECTED_PLUGIN_VERSION));

  const packaging = observeTuiPackaging(pluginRoot, pkg);
  printSection("1) TUI packaging/loading contract (static SDK observation)");
  printKV("root_export_present", String(packaging.hasRootExport));
  printKV("tui_export_present", String(packaging.hasTuiExport));
  printList("package_exports", packaging.exportKeys);
  printKV("dist/tui/index.d.ts_exists", String(packaging.tuiIndexExists));
  printKV("dist/tui/plugin.d.ts_exists", String(packaging.tuiPluginExists));
  printKV("dist/tui/context.d.ts_exists", String(packaging.tuiContextExists));
  printKV("tui_define_present", String(packaging.tuiDefine));
  printKV("tui_setup_context_present", String(packaging.tuiSetupContext));
  printKV("tui_context_has_keymap", String(packaging.contextHasKeymap));
  printKV("tui_context_has_dialog", String(packaging.contextHasDialog));
  printKV("tui_context_has_toast", String(packaging.contextHasToast));
  printKV("tui_context_has_slot", String(packaging.contextHasSlot));
  printKV("tui_context_has_data_session", String(packaging.contextHasDataSession));
  printKV("tui_context_has_location", String(packaging.contextHasLocation));
  printKV("tui_context_has_client", String(packaging.contextHasClient));
  printList("tui_index_exports", packaging.tuiIndexExports);
  printKV("runtime_loader_contract_observed", "NOT OBSERVED (static types only; no live TUI plugin load performed)");

  const slash = observeSlashArgs(pluginRoot);
  printSection("2) /dogent keymap slash arguments (static SDK observation)");
  printKV("context_file_exists", String(slash.exists));
  printKV("keymap.layer_present", String(slash.hasKeymapLayer));
  printKV("slash_object_present", String(slash.hasSlash));
  printKV("slash.name_present", String(slash.hasSlashName));
  printKV("slash.aliases_present", String(slash.hasSlashAliases));
  printKV("slash.arguments_true_present", String(slash.hasSlashArguments));
  printKV("run_input_signature_present", String(slash.hasRunInput));
  printKV("dispatch_id_input_present", String(slash.hasDispatch));
  printKV("runtime_slash_argument_delivery_observed", "NOT OBSERVED (requires live TUI keymap dispatch)");

  const identity = observeIdentity(pluginRoot);
  printSection("3) Active session/agent identity source (static SDK observation)");
  printKV("router.current_returns_route", String(identity.hasRouterCurrent));
  printKV("route_has_session_variant", String(identity.hasRouteSession));
  printKV("tabs_list_has_active_session", String(identity.hasTabsList));
  printKV("data.session.get_present", String(identity.hasDataSessionGet));
  printKV("data.session.status_present", String(identity.hasDataSessionStatus));
  printKV("data.location.default_present", String(identity.hasLocationDefault));
  printKV("explicit_active_agent_field_present", String(identity.hasActiveAgentField));
  printKV("explicit_current_session_field_present", String(identity.hasCurrentSessionField));
  printKV("runtime_active_agent_identity_observed", "NOT OBSERVED (no direct active-agent field in TUI context types; runtime source not verified)");

  const routing = observeRouting(pluginRoot);
  printSection("4) Targeted prompt / isolated-session routing options (static SDK observation)");
  printKV("session_domain_has_switchAgent", String(routing.sessionDomainHasSwitchAgent));
  printKV("session_domain_has_prompt", String(routing.sessionDomainHasPrompt));
  printKV("session_domain_has_command", String(routing.sessionDomainHasCommand));
  printKV("session_domain_has_create", String(routing.sessionDomainHasCreate));
  printKV("client_has_session.active", String(routing.clientHasActive));
  printKV("client_has_session.switchAgent", String(routing.clientHasSwitchAgent));
  printKV("client_has_session.prompt", String(routing.clientHasPrompt));
  printKV("client_has_session.command", String(routing.clientHasCommand));
  printKV("client_has_session.create", String(routing.clientHasCreate));
  printList("input_shapes", [
    `SessionSwitchAgentInput=${routing.switchAgentInput ? routing.switchAgentInput.replace(/\s+/g, " ") : "NOT FOUND"}`,
    `SessionPromptInput=${routing.promptInput ? routing.promptInput.replace(/\s+/g, " ").slice(0, 300) + "..." : "NOT FOUND"}`,
    `SessionCreateInput=${routing.createInput ? routing.createInput.replace(/\s+/g, " ").slice(0, 300) + "..." : "NOT FOUND"}`,
    `SessionCommandInput=${routing.commandInput ? routing.commandInput.replace(/\s+/g, " ").slice(0, 300) + "..." : "NOT FOUND"}`,
  ]);
  printKV("runtime_switchAgent_disruption_observed", "NOT OBSERVED (requires live session)");
  printKV("runtime_targeted_prompt_isolation_observed", "NOT OBSERVED (requires live session)");

  const cancel = observeQuestionCancel(pluginRoot);
  printSection("5) Question/form cancel semantics (static SDK observation)");
  printKV("tui_data_session_form_cancel_present", String(cancel.tuiHasFormCancel));
  printKV("tui_data_session_form_reply_present", String(cancel.tuiHasFormReply));
  printKV("tui_dialog_select_present", String(cancel.tuiHasDialogSelect));
  printKV("tui_dialog_prompt_returns_undefined_on_cancel_shape", String(cancel.tuiHasDialogPrompt));
  printKV("tui_dialog_confirm_returns_undefined_on_cancel_shape", String(cancel.tuiHasDialogConfirm));
  printList("form_input_shapes", [
    `SessionFormCancelInput=${cancel.formCancelInput ? cancel.formCancelInput.replace(/\s+/g, " ") : "NOT FOUND"}`,
    `SessionFormReplyInput=${cancel.formReplyInput ? cancel.formReplyInput.replace(/\s+/g, " ") : "NOT FOUND"}`,
  ]);
  printKV("runtime_question_tool_cancel_observed", "NOT OBSERVED (requires live TUI question interaction)");

  printManualChecklist();
  printSection("Result");
  printKV("status", "COMPLETED_STATIC_PROBE");
  printKV("limits", "Runtime TUI behavior NOT OBSERVED in this probe; see manual checklist and SPIKE.md UNKNOWN/NOT OBSERVED notes.");
}

function printManualChecklist() {
  printSection("Manual runtime checklist (record as OBSERVED/NOT OBSERVED in SPIKE.md)");
  printList("checks", [
    "Load a project TUI plugin component alongside the server plugin in OpenCode 2.5.1 and record the actual package/export/file layout required by the host.",
    "Register a keymap layer with a slash command (name 'dogent', arguments: true) and confirm how raw arguments are delivered to run(input,...).",
    "Confirm the active session identity source available to TUI plugin code (router.current session route, tabs active item, or other) and whether active agent identity is exposed.",
    "Compare routing options for a wrong-agent /dogent action: session.switchAgent, session.prompt on current session, session.command, and creating an isolated session via session.create + prompt; record whether switchAgent disrupts the visible user agent.",
    "Trigger a question/form/dialog cancellation in TUI and record the actual cancel result/exception/undefined behavior; do not guess.",
  ]);
}

main();
