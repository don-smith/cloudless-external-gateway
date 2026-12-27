import { describePackageError, isAbortError, packageErrorCode } from "@cloudless/package-ui-sdk";
import type { Contract, PackageContract, Tool } from "./contract.generated";
import type { Client } from "./settings";
import { action, icon, node, notification, toggle } from "./dom";

type Requests = PackageContract["requests"];
type Mutation = <K extends "external-gateway.package.set" | "external-gateway.tool.set" | "external-gateway.tools.set">(operation: K, payload: Requests[K]["request"]) => Promise<boolean>;
const POLL_MS = 5000;
const READ_MS = 5000;
/** Toggle-all reads at most this many tool pages of one contract before it gives up. */
const TOGGLE_ALL_PAGES = 16;
/** The most changes one `external-gateway.tools.set` accepts. */
const MAX_TOOL_CHANGES = 256;
type ToolChange = Requests["external-gateway.tools.set"]["request"]["changes"][number];

/** Shown beside every contract's tools, because each one gives an AI agent access. */
export const TOOL_REVIEW_NOTE = "Each tool gives an AI agent access. Read what it does before you turn it on.";

/**
 * What one toggle-all click asks for, across every tool of the contract. While any eligible tool
 * is off, it turns every one of them on; otherwise it turns every chosen tool off. A tool whose
 * schema, Provider or major changed is never turned on here: it needs its own deliberate review.
 */
/**
 * The changes toggle-all sends. `turnOn` is the direction the icon showed, so a click never does
 * the opposite of its label; omitted, it turns on while any eligible tool is off. Turning on never
 * re-approves a tool that needs review.
 */
export function toggleAllToolChanges(contract: Contract, tools: readonly Tool[], turnOn?: boolean): ToolChange[] {
  if (contract.provider === null) return [];
  const provider = contract.provider;
  const eligible = tools.filter(tool => tool.eligible);
  const change = (tool: Tool, enabled: boolean): ToolChange => ({ contract: contract.contract, major: contract.major, provider, port: tool.port, fingerprint: tool.fingerprint, enabled });
  const off = eligible.filter(tool => !tool.reviewRequired && !tool.selected);
  if (turnOn ?? off.length > 0) return off.map(tool => change(tool, true));
  return eligible.filter(tool => tool.selected || tool.reviewRequired).map(tool => change(tool, false));
}

/** The Shell's update icon: two arrows on a circle, without its spin. */
function refreshIcon(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "refresh-icon");
  for (const d of ["M20 7v5h-5M4 17v-5h5", "M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9"]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path"); path.setAttribute("d", d); svg.append(path);
  }
  return svg as SVGSVGElement;
}

/** The Agent Package's toggle-all icon: two checks to turn all on, two dashes to turn all off. */
function toggleAllIcon(label: string, turnsOn: boolean, run: () => void): HTMLButtonElement {
  const control = action("", run); control.className = "toggle-all";
  control.setAttribute("aria-label", label); control.title = label;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", turnsOn ? "M3 7l3 3 5-6M3 16l3 3 5-6M14 8h7M14 17h7" : "M3 8h8M3 17h8M14 8h7M14 17h7");
  svg.append(path); control.append(svg); return control;
}

/** Retains only the displayed summary page and one tool page, never an all-Provider catalog. */
export function catalogView(root: HTMLElement, client: Client, mutate: Mutation) {
  let alive = true;
  let generation = 0;
  let active: AbortController | undefined;
  let queued = false;
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let cursor: string | undefined;
  let nextCursor: string | null = null;
  let contracts: readonly Contract[] = [];
  let expanded: string | undefined;
  let selected: string | undefined;
  let offset = 0;
  let nextOffset: number | null = null;
  let tools: readonly Tool[] = [];
  let manualRevision = 0;
  let successKey = "refreshed:0";
  const error = node("p"); error.setAttribute("role", "alert");
  const message = notification("Catalog notification");
  message.show("loading", [node("p", "Loading Packages…")], false);
  const rows = node("section");
  const pages = node("nav"); pages.setAttribute("aria-label", "Catalog pages");
  const heading = node("div"); heading.className = "section-title";
  const actions = node("div"); actions.className = "actions";
  const info = node("section"); info.hidden = true;
  info.append(node("p", "All tokens share the same Package and exact tool permissions. Package enable selects no tools; added tools stay off. Writes act as the local Workspace Person. Disable Package removes every saved tool choice, including other pages. This page refreshes every five seconds while open."));
  const refreshButton = icon("Refresh available Packages", "", () => { void refresh(true); });
  refreshButton.replaceChildren(refreshIcon());
  const showBusy = () => { refreshButton.disabled = !!active || paused; refreshButton.setAttribute("aria-busy", String(!!active)); };
  actions.append(icon("About shared access", "ⓘ", () => { info.hidden = !info.hidden; }), refreshButton);
  heading.append(actions);
  const confirmation = node("dialog"); confirmation.setAttribute("aria-label", "Confirm Package disable");
  const closeConfirmation = () => { confirmation.close(); confirmation.replaceChildren(); };
  const confirmDisable = (provider: string | null, list: readonly Contract[], title: string) => {
    confirmation.replaceChildren(node("h3", `Disable ${title}?`), node("p", "This removes every saved tool permission for this Package, including other pages. Re-enabling does not restore them."), action("Cancel disable", closeConfirmation), action("Disable Package", () => { closeConfirmation(); void mutate("external-gateway.package.set", { provider, enabled: false, contracts: choices(list) }); }));
    confirmation.showModal();
  };
  root.append(heading, info, message.element, error, rows, pages, confirmation);
  const eligible = (c: Contract) => c.available && c.provider !== null && c.guideEligibility === "eligible";
  const enabledGroup = (group: readonly Contract[]) => group.some(c => c.selected);
  const choices = (list: readonly Contract[]) => list.map(c => ({ contract: c.contract, major: c.major }));
  function render() {
    rows.replaceChildren(); pages.replaceChildren();
    const groups = new Map<string, Contract[]>();
    for (const contract of contracts) {
      const key = contract.provider ?? contract.contract;
      groups.set(key, [...(groups.get(key) ?? []), contract]);
    }
    for (const group of groups.values()) {
      const first = group[0];
      const title = first.displayName ?? (first.available ? "Unnamed Package" : "Unavailable Provider");
      const section = node("section"); section.className = "package";
      const heading = node("div"); heading.className = "package-row";
      const open = expanded === (first.provider ?? first.contract) && enabledGroup(group);
      const titleButton = action("", () => {
        expanded = open ? undefined : first.provider ?? first.contract;
        selected = open ? undefined : group.find(c => c.selected && eligible(c))?.contract;
        offset = 0; tools = []; render(); navigate();
      }, !enabledGroup(group));
      titleButton.className = "package-title";
      titleButton.setAttribute("aria-label", `${open ? "Hide" : "Show"} ${title} tools`);
      titleButton.setAttribute("aria-expanded", String(open));
      const chevron = node("span", open ? "⌄" : "›"); chevron.setAttribute("aria-hidden", "true");
      titleButton.append(chevron, node("span", title));
      const titleHeading = node("h3"); titleHeading.append(titleButton); heading.append(titleHeading);
      const allowed = group.filter(eligible);
      const enabled = group.some(c => c.selected);
      heading.append(toggle(`Enable ${title} access`, enabled, () => {
        if (enabled) confirmDisable(first.provider, group, title);
        else if (first.provider) void (async () => {
          if (await mutate("external-gateway.package.set", { provider: first.provider, enabled: true, contracts: choices(allowed) }) && alive) {
            expanded = first.provider!; selected = allowed[0]?.contract; offset = 0; tools = []; navigate();
          }
        })();
      }, !enabled && allowed.length === 0));
      section.append(heading);
      for (const contract of group) {
        const row = node("section");
        if (open) row.append(node("h4", `${contract.contract} · major ${contract.major}`));
        if (!contract.available) row.append(node("p", "Provider unavailable. Retained choices can be removed."));
        else if (contract.guideEligibility !== "eligible") row.append(node("p", "Missing runtime guide: this contract cannot be enabled."));
        else {
          if (contract.selected && !contract.hostEnabled) row.append(node("p", "Host selection missing. Review and explicitly re-enable; it is never repaired automatically."));
          if (open && enabled && !contract.selected) row.append(action(`Enable contract · ${contract.contract}`, () => { void mutate("external-gateway.package.set", { provider: contract.provider, enabled: true, contracts: choices([contract]) }); }));
          if (open && group.length > 1) {
            const choose = action(`Show contract · ${contract.contract}`, () => { selected = contract.contract; offset = 0; tools = []; render(); navigate(); }, !contract.selected);
            choose.setAttribute("aria-pressed", String(selected === contract.contract)); row.append(choose);
          }
          if (open && contract.selected && !contract.hostEnabled) row.append(action(`Review access · ${contract.contract}`, () => { void mutate("external-gateway.package.set", { provider: contract.provider, enabled: true, contracts: choices([contract]) }); }));
        }
        if (!contract.available && contract.provider === null && (contract.selected || contract.hostEnabled)) row.append(action(open ? `Remove unavailable · ${contract.contract}` : "Remove unavailable choices", () => { confirmDisable(contract.provider, [contract], contract.contract); }));
        if (open && contract.contract === selected && eligible(contract) && contract.selected && contract.hostEnabled) {
          row.append(node("p", "Guide included automatically when any operation is selected. All tokens share every selection; writes act as the local Workspace Person and can have lasting effects. Streams remain live until closed or denied."));
          if (tools.some(tool => tool.eligible)) {
            const turnsOn = tools.some(tool => tool.eligible && !tool.reviewRequired && !tool.selected) || nextOffset !== null;
            const bar = node("div"); bar.className = "toggle-all-line";
            const note = node("p", TOOL_REVIEW_NOTE); note.className = "tool-note";
            bar.append(note, toggleAllIcon(`${turnsOn ? "Turn on" : "Turn off"} all ${contract.contract} tools`, turnsOn, () => { void toggleAll(contract, turnsOn); }));
            row.append(bar);
          }
          const list = node("ul"); list.className = "tool-list";
          for (const tool of tools) {
            const line = node("li"); line.className = "tool-row";
            const shape = tool.kind === "command" ? "Write" : tool.kind === "event" ? "Event" : tool.delivery === "stream" ? "Streaming query" : "Read";
            const text = node("div"); text.className = "tool-text";
            const heading = node("div"); heading.className = "tool-heading";
            const name = node("code", tool.port); name.className = "tool-name";
            const kind = node("span", shape); kind.className = "tool-kind";
            heading.append(name, kind);
            if (tool.reviewRequired) { const review = node("span", "Review required: schema, Provider or major changed. Re-enable explicitly."); review.className = "tool-review"; heading.append(review); }
            text.append(heading);
            if (tool.description) { const description = node("p", tool.description); description.className = "tool-description"; text.append(description); }
            line.append(text);
            if (tool.eligible) {
              const controls = node("div"); controls.className = "tool-controls";
              controls.append(toggle(`${tool.reviewRequired ? "Review and enable" : tool.selected ? "Disable" : "Enable"} ${shape.toLowerCase()} ${tool.port}`, tool.selected && !tool.reviewRequired, () => { void mutate("external-gateway.tool.set", { contract: contract.contract, major: contract.major, provider: contract.provider!, port: tool.port, fingerprint: tool.fingerprint, enabled: tool.reviewRequired || !tool.selected }); }));
              if (tool.reviewRequired) controls.append(action(`Disable ${tool.port}`, () => { void mutate("external-gateway.tool.set", { contract: contract.contract, major: contract.major, provider: contract.provider!, port: tool.port, fingerprint: tool.fingerprint, enabled: false }); }));
              line.append(controls);
            } else { const why = node("small", tool.port === "runtime.guide" ? "Required guide" : "Unsupported shape"); why.className = "tool-fixed"; line.append(why); }
            list.append(line);
          }
          if (tools.length) row.append(list);
          if (offset) row.append(action("First tools", () => { offset = 0; navigate(); }));
          if (nextOffset !== null) row.append(action("Next tools", () => { offset = nextOffset!; navigate(); }));
        }
        section.append(row);
      }
      rows.append(section);
    }
    if (!contracts.length) rows.append(node("p", "No contracts on this page."));
    if (cursor) pages.append(action("First contracts", () => { cursor = undefined; expanded = undefined; selected = undefined; tools = []; navigate(); }));
    if (nextCursor) pages.append(action("Next contracts", () => { cursor = nextCursor!; expanded = undefined; selected = undefined; tools = []; navigate(); }));
  }
  /** Reads every tool page of `contract`, then applies toggle-all in one request. */
  async function toggleAll(contract: Contract, turnOn: boolean) {
    const all: Tool[] = [];
    let at: number | null = 0;
    try {
      for (let page = 0; at !== null; page++) {
        if (page === TOGGLE_ALL_PAGES) throw new Error("Too many tools to change at once. Choose them one at a time.");
        const detail: { tools: readonly Tool[]; nextOffset: number | null } = await client.request("external-gateway.catalog.page", { contract: contract.contract, offset: at });
        all.push(...detail.tools); at = detail.nextOffset;
      }
    } catch (cause) {
      if (alive && !isAbortError(cause)) error.textContent = cause instanceof Error && !packageErrorCode(cause) ? cause.message : describePackageError(cause);
      return;
    }
    const changes = toggleAllToolChanges(contract, all, turnOn);
    if (changes.length > MAX_TOOL_CHANGES) {
      if (alive) error.textContent = "Too many tools to change at once. Choose them one at a time.";
      return;
    }
    if (changes.length > 0 && alive) await mutate("external-gateway.tools.set", { changes });
  }
  function navigate() {
    generation++;
    clearTimeout(timer);
    clearTimeout(deadline);
    if (active) { queued = true; active.abort(); }
    else void refresh();
  }
  async function refresh(manual = false) {
    if (!alive || paused) return;
    if (active) return;
    clearTimeout(timer);
    const controller = new AbortController(); active = controller; showBusy();
    const manualKey = manual ? `refreshed:${++manualRevision}` : undefined;
    if (manualKey) message.show(`loading:${manualRevision}`, [node("p", "Refreshing Packages…")], false);
    const version = generation;
    const timeout = setTimeout(() => {
      controller.abort();
      if (alive && version === generation) {
        error.textContent = "Catalog read timed out. Refresh to try again.";
        message.show("unavailable", [node("p", "Catalog unavailable. Displayed choices may be stale.")], false);
      }
    }, READ_MS);
    deadline = timeout;
    try {
      let page;
      try { page = await client.request("external-gateway.catalog.page", cursor ? { cursor } : {}, { signal: controller.signal }); }
      catch (cause) {
        if (controller.signal.aborted || packageErrorCode(cause) !== "port_catalog_changed") throw cause;
        cursor = undefined; expanded = undefined; selected = undefined; offset = 0;
        page = await client.request("external-gateway.catalog.page", {}, { signal: controller.signal });
      }
      if (!alive || version !== generation || controller.signal.aborted) return;
      let detail: { tools: readonly Tool[]; nextOffset: number | null } = { tools: [], nextOffset: null };
      if (selected && page.contracts.some(c => c.contract === selected && eligible(c) && c.selected && c.hostEnabled)) {
        detail = await client.request("external-gateway.catalog.page", { contract: selected, offset }, { signal: controller.signal });
      }
      if (!alive || version !== generation || controller.signal.aborted) return;
      contracts = page.contracts; nextCursor = page.nextCursor; tools = detail.tools; nextOffset = detail.nextOffset;
      if (manualKey) successKey = manualKey;
      error.textContent = ""; message.show(successKey, [node("p", "Catalog refreshed. New tools remain off.")]); render();
    } catch (cause) {
      if (alive && version === generation) {
        error.textContent = controller.signal.aborted || isAbortError(cause) ? "Catalog read timed out. Refresh to try again." : describePackageError(cause);
        message.show("unavailable", [node("p", "Catalog unavailable. Displayed choices may be stale.")], false);
      }
    } finally {
      clearTimeout(timeout); active = undefined; showBusy();
      if (alive && !paused) {
        if (queued) { queued = false; void refresh(); }
        else timer = setTimeout(() => { void refresh(); }, POLL_MS);
      }
    }
  }
  void refresh();
  return {
    pause: () => { paused = true; generation++; clearTimeout(timer); clearTimeout(deadline); active?.abort(); showBusy(); },
    resume: () => { paused = false; showBusy(); if (active) queued = true; else void refresh(); },
    stop: () => { alive = false; generation++; clearTimeout(timer); clearTimeout(deadline); active?.abort(); contracts = []; tools = []; closeConfirmation(); },
  };
}
