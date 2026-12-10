import { TextAttributes } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { For, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { SurfaceWorkspaceResult } from "../rpc/index.js";
import {
  createSurfaceWorkspace, ENDPOINT_SORTS, MARKER_FILTERS, SURFACE_TABS, TESTING_FILTERS, TIP_FILTERS, terminalText, workspacePanels,
  type EndpointSort, type HostAction, type SurfaceWorkspaceModel, type WorkspacePanel, type WorkspaceRow, type WorkspaceSegment, type WorkspaceTab,
} from "../src/view/surface-workspace-model.js";
import { buildRepeaterPrompt, buildSurfaceExplainPrompt, buildTestTipPrompt } from "../src/view/surface-agent.js";
import { clipColumns, columnWidthOf } from "../src/view/text-width.js";
import { IDE_THEME as theme } from "../src/view/ide-theme.js";
import type { Tip } from "../src/surface/tips.js";

type Dialog = {
  select<T>(options: { title: string; options: { title: string; value: T; description?: string }[] }): Promise<T | undefined>;
  prompt(options: { title: string; description?: string; placeholder?: string; value?: string }): Promise<string | undefined>;
};
export interface SurfaceWorkspaceProps {
  target: string;
  load: (revision?: string) => Promise<SurfaceWorkspaceResult>;
  onTargets: () => void;
  onQuit: () => void;
  onPrompt: (prompt: string) => void;
  dialog: Dialog;
  copy: (text: string) => boolean;
  onModel?: (model: SurfaceWorkspaceModel) => void;
}

/**
 * The shared palette has no orange. The evidence-backed marker `!!` sits between the amber of `!`
 * and the coral of `!!!`, so it takes the one colour literal the workspace adds.
 */
const ORANGE = "#FFA657";

/** Every workspace colour resolves here: tones from the model, the rest from the shared palette. */
function toneColor(tone: WorkspaceSegment["tone"], base: string): string {
  switch (tone) {
    case "m3": case "denied": return theme.riskHigh;
    case "m2": return ORANGE;
    case "m1": case "partial": return theme.amber;
    case "muted": case "unknown": return theme.textMuted;
    case "accent": return theme.cyan;
    case "selected": return theme.purple;
    case "ok": return theme.green;
    default: return base;
  }
}

/** Row segments cut to the panel width, so coloured spans never push the border out. */
function clippedSegments(segments: WorkspaceSegment[] | undefined, text: string, width: number): WorkspaceSegment[] {
  const result: WorkspaceSegment[] = [];
  let left = width;
  for (const segment of segments?.length ? segments : [{ text }]) {
    if (left <= 0) break;
    const part = clipColumns(terminalText(segment.text), left);
    if (part) result.push({ text: part, tone: segment.tone });
    left -= columnWidthOf(part);
  }
  return result;
}

const PAD = 1; // the root box's left and right padding: column 0 of a panel's text is screen column 1

/**
 * One coloured run of a row. A run is its own sized text node: `SpanProps` in @opentui/solid 0.8.4
 * carries no colour, and a node sized to its terminal columns starts the next run exactly where it ends.
 */
function Run(r: { text: string; color: string; bold?: boolean }) {
  return <text height={1} width={Math.max(1, columnWidthOf(r.text))} flexShrink={0} fg={r.color} attributes={r.bold ? TextAttributes.BOLD : 0}>{r.text}</text>;
}

/** Native component with injectable host adapters, also rendered by the real OpenTUI tests. */
export function SurfaceWorkspace(props: SurfaceWorkspaceProps) {
  const dims = useTerminalDimensions();
  const [model, setModel] = createSignal<SurfaceWorkspaceModel>();
  const [version, setVersion] = createSignal(0);
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [asking, setAsking] = createSignal(false);
  let disposed = false;
  let pending = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const repaint = () => setVersion((n) => n + 1);
  const current = () => { version(); return model(); };
  const lineWidth = () => Math.max(4, dims().width - 2 * PAD);

  async function refresh(): Promise<void> {
    if (pending || disposed) return;
    if (timer) clearTimeout(timer);
    pending = true;
    try {
      const result = await props.load(model()?.data.revision);
      if (disposed) return;
      if ("error" in result) {
        failures++;
        setError(result.error === "unavailable" ? result.message : `Target not found. Recorded targets: ${result.suggestions.join(", ") || "—"}`);
      } else {
        failures = 0;
        setError("");
        if ("snapshot" in result) {
          if (model()) model()!.update(result);
          else {
            const m = createSurfaceWorkspace(result);
            setModel(m);
            props.onModel?.(m);
          }
          repaint();
        }
      }
    } catch (err) {
      if (!disposed) { failures++; setError(err instanceof Error ? err.message : String(err)); }
    } finally {
      pending = false;
      if (!disposed) {
        // No service subscription exists. Poll only while mounted, with no overlapping calls.
        timer = setTimeout(() => void refresh(), Math.min(30000, 3000 * 2 ** Math.min(failures, 4)));
      }
    }
  }
  onMount(() => void refresh());
  onCleanup(() => { disposed = true; if (timer) clearTimeout(timer); });

  async function chooseTip(m: SurfaceWorkspaceModel): Promise<Tip | undefined> {
    const selected = m.selectedTip();
    if (selected) return selected;
    const links = m.inspector(80).filter((r) => r.ref && m.tips.has(r.ref));
    const tips = [...new Set(links.map((r) => r.ref!))].map((ref) => m.tips.get(ref)!);
    if (!tips.length) { setNotice("No tips on this selection."); return; }
    return props.dialog.select({ title: "Choose the exact tip to test", options: tips.map((tip) => ({ title: tip.technique, description: `${m.nodes.get(tip.onRef)?.name ?? tip.onRef} · ${tip.verdict?.outcome ?? "untested"}`, value: tip })) });
  }
  async function testTip(m: SurfaceWorkspaceModel, additions: boolean): Promise<void> {
    const tip = await chooseTip(m);
    if (!tip) return;
    const node = m.nodes.get(tip.onRef);
    if (!node || node.outOfScope) { setNotice("Out-of-scope nodes cannot be tested."); return; }
    if (tip.verdict?.outcome === "confirmed") { setNotice("Already confirmed — no test prompt sent."); return; }
    const added = additions ? await props.dialog.prompt({ title: "Test the tip — with what you add", description: tip.technique, placeholder: "what else to test · Esc cancels" }) : undefined;
    if (additions && !added?.trim()) return;
    const ref = m.endpoints.get(node.id)?.ref ?? m.functionalities.get(node.id)?.ref ?? node.id;
    props.onPrompt(buildTestTipPrompt({
      target: m.data.snapshot.target, scope: m.data.snapshot.scope, ref,
      ruleId: tip.ruleId, technique: tip.technique, why: tip.why, try: tip.try,
      ...(tip.cwe ? { cwe: tip.cwe } : {}),
      ...(tip.verdict ? { tested: { outcome: tip.verdict.outcome, ...(tip.verdict.note ? { note: tip.verdict.note } : {}) } } : {}),
      stateChanging: tip.stateChanging, needsGoAhead: tip.needsGoAhead,
      evidence: tip.evidence, roles: m.data.roles.map((r) => r.name),
      ...(added ? { additions: added } : {}),
    }));
  }
  /** `f`: the Tips tab filters tips; every other tab filters the marker, testing status or method. */
  async function chooseFilter(m: SurfaceWorkspaceModel): Promise<void> {
    if (m.tab === "Tips") {
      const filter = await props.dialog.select({ title: "Tip filter", options: TIP_FILTERS.map((value) => ({ title: value, value })) });
      if (filter) { m.tipFilter = filter; m.positions.main = { cursor: 0, offset: 0 }; }
      return;
    }
    const field = await props.dialog.select({
      title: "Filter records by",
      options: [
        { title: `Marker · now ${m.filters.marker}`, value: "marker" },
        { title: `Testing status · now ${m.filters.testing}`, value: "testing" },
        { title: `HTTP method · now ${m.filters.method || "any"}`, value: "method" },
        { title: "Clear filters", value: "clear" },
      ],
    });
    if (field === "marker") {
      const marker = await props.dialog.select({ title: "Marker", options: [...MARKER_FILTERS].map((value) => ({ title: value, value })) });
      if (marker) m.setFilters({ marker });
    } else if (field === "testing") {
      const testing = await props.dialog.select({ title: "Testing status", options: [...TESTING_FILTERS].map((value) => ({ title: value || "blank", value })) });
      if (testing) m.setFilters({ testing });
    } else if (field === "method") {
      const method = await props.dialog.prompt({ title: "HTTP method", description: "Exact stored method, for example GET · Esc cancels", value: m.filters.method });
      if (method !== undefined) m.setFilters({ method: method.trim().toUpperCase() });
    } else if (field === "clear") m.clearFilters();
    m.positions.main = { cursor: 0, offset: 0 };
    m.positions.tree = { cursor: 0, offset: 0 };
  }
  /** `S` on the Endpoints tab: the sort field, then its direction. */
  async function chooseSort(m: SurfaceWorkspaceModel): Promise<void> {
    const field = await props.dialog.select({ title: "Sort endpoints by", options: ENDPOINT_SORTS.map((value) => ({ title: value, value })) });
    if (!field) return;
    const direction = await props.dialog.select({ title: "Direction", options: [{ title: "Ascending", value: false }, { title: "Descending", value: true }] });
    m.endpointSort = field as EndpointSort;
    if (direction !== undefined) m.sortDescending = direction;
    m.positions.main = { cursor: 0, offset: 0 };
  }
  async function hostAction(action: HostAction): Promise<void> {
    const m = model();
    if (action === "targets") { props.onTargets(); return; }
    if (action === "quit") { props.onQuit(); return; }
    if (action === "refresh") { await refresh(); return; }
    if (!m) return;
    if (action === "copy" || action === "copy-id") {
      try { setNotice(props.copy(m.copyText(action === "copy-id")) ? "Copied via terminal clipboard (OSC52)." : "Terminal clipboard unavailable; use terminal text selection."); }
      catch { setNotice("Terminal clipboard unavailable; use terminal text selection."); }
      return;
    }
    setAsking(true);
    try {
      if (action === "test" || action === "additions") { await testTip(m, action === "additions"); return; }
      if (action === "filter") { await chooseFilter(m); return; }
      if (action === "sort") { await chooseSort(m); return; }
      const operation = await props.dialog.select({
        title: `Surface operations · ${m.subjectRef()}`,
        options: [
          { title: "Test a tip", value: "test" },
          { title: "Test a tip with additions", value: "additions" },
          { title: "Open request in Burp Repeater (do not send)", value: "repeater" },
          { title: "Explain selection", value: "explain" },
          { title: "Ask a custom question", value: "custom" },
        ],
      });
      if (operation === "test" || operation === "additions") await testTip(m, operation === "additions");
      else if (operation === "repeater" && m.subject()) props.onPrompt(buildRepeaterPrompt({
        target: props.target, ref: m.subjectRef(), evidence: m.relatedObservations().map((o) => o.storedId),
      }));
      else if (operation === "explain") props.onPrompt(buildSurfaceExplainPrompt({
        target: props.target, ref: m.subjectRef(), facts: [m.detailText()], tips: [],
      }));
      else if (operation === "custom") {
        const answer = await props.dialog.prompt({ title: "Ask the agent", description: m.subjectRef(), placeholder: "your question about this selection" });
        if (answer?.trim()) props.onPrompt(`[surface focus: ${props.target} — ${m.subjectRef()}]\n${answer.trim()}`);
      }
    } catch (err) {
      setNotice(`Agent operation unavailable: ${err instanceof Error ? err.message : String(err)}`);
    } finally { if (!disposed) setAsking(false); }
  }

  /** Tabs carry real counts; they wrap onto another line when the terminal is too narrow. */
  const tabLines = createMemo(() => {
    const m = current();
    const count = (tab: WorkspaceTab): string => {
      if (!m) return "";
      if (tab === "Endpoints") return ` (${m.data.endpoints.filter((e) => m.showOutOfScope || !e.outOfScope).length})`;
      if (tab === "Tips") return ` (${m.data.tips.filter((t) => m.showOutOfScope || !m.nodes.get(t.onRef)?.outOfScope).length})`;
      if (tab === "Evidence") return ` (${m.data.snapshot.observations.filter((o) => m.showOutOfScope || !o.outOfScope).length})`;
      return "";
    };
    const lines: { tab: WorkspaceTab; label: string }[][] = [[]];
    let used = 0;
    for (const tab of SURFACE_TABS) {
      const label = `${tab}${count(tab)}`;
      const size = columnWidthOf(label) + 3; // the label cell and its separator
      if (used && used + size - 1 > lineWidth()) { lines.push([]); used = 0; }
      lines[lines.length - 1].push({ tab, label });
      used += size;
    }
    return lines;
  });
  const bodyHeight = () => Math.max(3, dims().height - (8 + tabLines().length));
  /** Panels follow the width: three, then two that follow the focus, then the focused one alone. */
  const panels = createMemo(() => {
    const m = current();
    const shown = workspacePanels(dims().width, m?.focus ?? "main");
    const available = lineWidth();
    const widthOf = (name: WorkspacePanel): number => shown.length === 1 ? available
      : shown.length === 2 ? name === "main" ? available - Math.floor(available * .42) : Math.floor(available * .42)
      : name === "tree" ? Math.max(8, Math.floor(available * .24))
      : name === "inspector" ? Math.max(8, Math.floor(available * .27))
      : available - Math.max(8, Math.floor(available * .24)) - Math.max(8, Math.floor(available * .27));
    let left = PAD;
    return shown.map((name) => { const width = Math.max(8, widthOf(name)); const at = left; left += width; return { name, width, left: at }; });
  });
  const panelWidth = (name: WorkspacePanel) => panels().find((p) => p.name === name)?.width ?? 0;
  const hasHeader = () => { const m = current(); return !!m && !!m.columnHeader("main", Math.max(4, panelWidth("main") - 2)); };
  useKeyboard((key) => {
    if (asking() || key.defaultPrevented) return;
    const m = model();
    if (!m) {
      if (key.name === "escape") { key.preventDefault(); props.onTargets(); }
      if (key.name === "r") { key.preventDefault(); void refresh(); }
      return;
    }
    // Component lifetime owns all workspace keys; modified host shortcuts still pass through.
    if (key.ctrl || key.meta) return;
    key.preventDefault();
    const action = m.key(key, {
      height: Math.max(1, bodyHeight() - (hasHeader() ? 1 : 0)),
      inspectorWidth: Math.max(4, panelWidth("inspector") - 2),
      mainWidth: Math.max(4, panelWidth("main") - 2),
      treeWidth: Math.max(4, panelWidth("tree") - 2),
      panels: panels().map((p) => p.name),
    });
    repaint();
    if (action) void hostAction(action);
  });

  const title = (panel: WorkspacePanel) => panel === "tree" ? "Functionality tree" : panel === "inspector" ? "Inspector" : current()?.tab ?? "Workspace";
  const toolbarHint = () => {
    const m = current();
    if (!m) return "";
    if (m.tab === "Tips") return `tip filter: ${m.tipFilter} [f]`;
    if (m.tab === "Matrix") return `${m.matrixLevel} [v] · role ${m.data.roles.length ? `${m.roleIndex + 1}/${m.data.roles.length}` : "—"} ←→`;
    if (m.tab === "Endpoints") return `sort: ${m.endpointSort}${m.sortDescending ? " ↓" : " ↑"} [S] · route families [b]`;
    if (m.tab === "Graph") return "Enter inspect · [ ] page · ←→ boxes";
    return "↑↓ move · Enter inspect";
  };

  const Panel = (p: { name: WorkspacePanel; width: number; left: number }) => {
    const inner = () => p.width - 2;
    const header = createMemo(() => (p.name === "main" ? current()?.columnHeader("main", inner()) : undefined));
    const contentHeight = createMemo(() => Math.max(1, bodyHeight() - (header() ? 1 : 0)));
    const view = createMemo(() => current()?.window(p.name, contentHeight(), inner()));
    const hasFocus = () => current()?.focus === p.name;
    const border = () => hasFocus() ? theme.cyan : theme.border;
    const headerParts = createMemo(() => clippedSegments(header()?.segments, header()?.text ?? "", inner()));
    return <box width={p.width} height={bodyHeight() + 2} flexShrink={0} flexDirection="column"
      onMouseDown={() => { const m = model(); if (m && !asking() && m.focus !== p.name) { m.focus = p.name; repaint(); } }}
      onMouseScroll={(event) => {
        const m = model(); if (!m || asking()) return;
        m.focus = p.name;
        m.positions[p.name].cursor += event.scroll?.direction === "up" ? -3 : 3;
        repaint();
      }}>
      <text height={1} width={p.width} flexShrink={0} fg={border()} attributes={hasFocus() ? TextAttributes.BOLD : 0}>
        {clipColumns(`┌${hasFocus() ? "●" : "─"} ${title(p.name)} ${"─".repeat(p.width)}`, p.width - 1) + "┐"}
      </text>
      <box flexDirection="column" height={bodyHeight()} flexShrink={0}>
        {header() ? <box height={1} width={inner()} flexDirection="row" flexShrink={0}>
          <For each={headerParts()}>{(segment) => <Run text={segment.text} color={toneColor(segment.tone, theme.textMuted)} bold />}</For>
        </box> : null}
        <For each={view()?.rows ?? []}>{(row, index) => {
          const at = () => (view()?.offset ?? 0) + index();
          // The cursor is the focused panel's row; the selection is the record shared by every panel.
          const cursor = () => hasFocus() && current()?.positions[p.name].cursor === at();
          const base = () => row.dim ? theme.textMuted : row.ref !== undefined && row.ref === current()?.selection ? theme.cyan : theme.text;
          const parts = createMemo(() => clippedSegments(row.segments, row.text, inner()));
          const color = (tone: WorkspaceSegment["tone"]) => row.dim ? theme.textMuted : toneColor(tone, base());
          return <box height={1} width={p.width} flexDirection="row" flexShrink={0}
            backgroundColor={cursor() ? theme.selectedBackground : undefined}
            onMouseDown={(event) => {
              const m = model(); if (!m || asking()) return;
              // Mouse x is an absolute frame column; the row's text starts one border past the panel's left edge.
              m.pick(p.name, at(), row, event.x - p.left - 1); repaint();
            }}>
            <text width={1} height={1} fg={border()}>│</text>
            <box width={inner()} height={1} flexDirection="row" flexShrink={0}>
              <For each={parts()}>{(segment) => <Run text={segment.text} color={color(segment.tone)} bold={cursor() || segment.tone === "selected" || segment.text.startsWith("▌")} />}</For>
            </box>
            <text width={1} height={1} fg={border()}>│</text>
          </box>;
        }}</For>
        {view()?.total === 0 ? <text height={1} width={inner()} fg={theme.textMuted}>{"— no matching records"}</text> : null}
      </box>
      <text height={1} width={p.width} flexShrink={0} fg={border()}>
        {clipColumns(`└─ ${view()?.total ? `${(view()?.offset ?? 0) + 1}–${(view()?.offset ?? 0) + (view()?.rows.length ?? 0)}/${view()?.total}` : "0"}${view()?.remaining ? ` … +${view()?.remaining} more` : ""} ${"─".repeat(p.width)}`, p.width - 1) + "┘"}
      </text>
    </box>;
  };

  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme.background} paddingLeft={PAD} paddingRight={PAD}>
    <text height={1} width="100%" flexShrink={0} fg={theme.cyan} attributes={TextAttributes.BOLD}>
      {clipColumns(`CloseGraph /surface · ${props.target}${current()?.data.readOnly ? " · READ ONLY" : ""}`, lineWidth())}
    </text>
    <text height={1} width="100%" flexShrink={0} fg={theme.textMuted}>
      {clipColumns(terminalText(current()?.countsLine() ?? (error() || "Loading stored surface…")), lineWidth())}
    </text>
    <For each={tabLines()}>{(line) => <box height={1} width="100%" flexDirection="row" flexShrink={0}>
      <For each={line}>{(item) => <box height={1} width={columnWidthOf(item.label) + 3} flexDirection="row" flexShrink={0}>
        <text height={1} width={columnWidthOf(item.label) + 2} flexShrink={0}
          fg={current()?.tab === item.tab ? theme.cyan : theme.textMuted}
          bg={current()?.tab === item.tab ? theme.panelElevated : undefined}
          attributes={current()?.tab === item.tab ? TextAttributes.BOLD : 0}
          onMouseDown={() => { const m = model(); if (!m || asking()) return; m.setTab(item.tab); m.focus = "main"; repaint(); }}>
          {current()?.tab === item.tab ? `[${item.label}]` : ` ${item.label} `}
        </text>
        <text height={1} width={1} fg={theme.borderSubtle}>│</text>
      </box>}</For>
    </box>}</For>
    <box height={1} width="100%" flexDirection="row" flexShrink={0}>
      <text height={1} width="60%" fg={current()?.searching ? theme.cyan : theme.textMuted}
        onMouseDown={() => { const m = model(); if (m && !asking()) { m.searching = true; repaint(); } }}>
        {clipColumns(`${current()?.searching ? "Search > " : "/ Search: "}${current()?.query || "—"} · ${current()?.showOutOfScope ? "scope: all (out of scope shown)" : `scope: in (${current()?.hiddenCount() ?? 0} out of scope hidden)`} [s]`, Math.floor(lineWidth() * .6))}
      </text>
      <text height={1} width="40%" fg={theme.cyan}>{clipColumns(toolbarHint(), Math.floor(lineWidth() * .4))}</text>
    </box>
    {(() => {
      if (!model()) return <box flexGrow={1} flexDirection="column"><text fg={theme.amber}>{terminalText(error() || "Loading recorded surface…")}</text><text>r retry · Esc target picker</text></box>;
      return <box flexDirection="row" height={bodyHeight() + 2} flexShrink={0}>
        <For each={panels()}>{(panel) => <Panel name={panel.name} width={panel.width} left={panel.left} />}</For>
      </box>;
    })()}
    <box height={1} width="100%" flexDirection="row" flexShrink={0}>
      <Run text="!!!" color={theme.riskHigh} />
      <Run text=" Role gap/confirmed  " color={theme.textMuted} />
      <Run text="!!" color={ORANGE} />
      <Run text=" Evidence-backed  " color={theme.textMuted} />
      <Run text="!" color={theme.amber} />
      <text height={1} fg={theme.textMuted}>{` Name-based  ○ Untested${lineWidth() >= 128 ? "  ·  ok reached · denied refused · ~ disagree · ? never exercised" : ""}`}</text>
    </box>
    <text height={1} width="100%" flexShrink={0} fg={error() ? theme.amber : theme.textMuted}>
      {clipColumns(terminalText(error() ? `Refresh failed; showing last loaded data: ${error()}` : notice() || `Selected: ${current()?.subjectRef() ?? "—"} · last ingest ${current()?.data.snapshot.meta.lastIngest || "—"}`), lineWidth())}
    </text>
    <text height={1} width="100%" flexShrink={0} fg={theme.textMuted}>
      {clipColumns(current()?.searching ? "Type to search · Enter finish · Esc leave input (shortcuts are off while typing)"
        : "Tab Focus │ Enter Inspect │ / Search │ g Graph │ t Tips │ m Matrix │ e Evidence │ s Scope │ f Filter │ ? Legend │ Esc Back", lineWidth())}
    </text>
  </box>;
}
