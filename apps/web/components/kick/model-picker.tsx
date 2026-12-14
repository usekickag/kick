"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { KickIcon, Popover, Rounded, TextField } from "@kick/ui";
import type { ModelInfo } from "../../../../packages/core/src/model.ts";
import type { CatalogModel, Effort } from "../../../../packages/core/src/model-catalog.ts";
import { kickRequest, postJson } from "./api";
import type { ProviderInfo } from "../../../../packages/core/src/model-providers.ts";
import { filterModels } from "./model-options";
import { EffortSlider, labels } from "./effort-slider";
import styles from "./kick.module.css";
import ui from "./model-picker.module.css";

type Props = {
  model: ModelInfo;
  connections: ProviderInfo[];
  visible: boolean;
  embedded?: boolean;
  initialProvider?: string;
  action?: ReactNode;
  onSaved: (selection: ModelInfo) => void;
};

type Catalog = { items: CatalogModel[]; expires: number; error?: string };

export function ModelPicker({ model, connections, visible, onSaved, embedded = false, initialProvider, action }: Props) {
  const [open, setOpen] = useState(embedded);
  const [providers, setProviders] = useState(false);
  const [browsing, setBrowsing] = useState(initialProvider);
  const [search, setSearch] = useState("");
  const [catalogs, setCatalogs] = useState(new Map<string, Catalog>());
  const [saving, setSaving] = useState<Effort | true>();
  const busy = saving !== undefined;
  const [error, setError] = useState("");
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pillWidth = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const providerButton = useRef<HTMLButtonElement>(null);

  const selected = connections.find(item => item.id === model.providerId);
  const provider = connections.find(item => open && item.id === browsing) ?? selected;
  const providerId = provider?.id;
  const isActive = providerId === model.providerId;
  const active = catalogs.get(model.providerId)?.items.find(item => item.id === model.name);
  const effort = model.effort && (!active || active.efforts.includes(model.effort)) ? model.effort : active?.defaultEffort;
  const title = (active?.label ?? (model.name || "Choose model")) + (effort ? " · " + labels[effort] : "");
  const catalog = providerId ? catalogs.get(providerId) : undefined;
  const rows = open && catalog ? filterModels(catalog.items, search) : [];
  const query = search.trim();
  const manual = provider?.manual && catalog && !rows.length && query;

  useLayoutEffect(() => {
    const button = trigger.current;
    if (!button) return;
    // Keep the last painted width, including intermediate frames of an interrupted resize.
    const observer = new ResizeObserver(() => {
      pillWidth.current = button.getBoundingClientRect().width;
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const button = trigger.current;
    const from = pillWidth.current;
    if (!button || from === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const to = button.getBoundingClientRect().width;
    if (Math.abs(to - from) < 0.5) return;
    const resize = button.animate([{ width: from + "px" }, { width: to + "px" }], {
      duration: 220, easing: "ease-out",
    });
    return () => resize.cancel();
  }, [title, selected?.icon]);

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  useEffect(() => {
    if (!providerId || (catalog && Date.now() < catalog.expires)) return;
    const controller = new AbortController();
    function update(entry: Catalog) {
      if (!controller.signal.aborted && providerId) setCatalogs(previous => new Map(previous).set(providerId, entry));
    }
    kickRequest<CatalogModel[]>("/models?provider=" + encodeURIComponent(providerId), { signal: controller.signal })
      .then(items => update({ items, expires: Date.now() + 300_000 }))
      .catch(issue => update({
        items: [], expires: Date.now() + 1000, error: issue instanceof Error ? issue.message : "Couldn’t load models.",
      }));
    return () => controller.abort();
  }, [open, providerId, catalog]);

  useLayoutEffect(() => {
    const root = picker.current;
    if (!open || !root || embedded) return;
    input.current?.focus({ preventScroll: true });
    function fit() {
      if (!root) return;
      const { left, top } = root.getBoundingClientRect();
      root.style.setProperty("--popover-left", Math.min(0, innerWidth - left - 272) + "px");
      root.style.setProperty("--picker-limit", Math.max(150, top - 22) + "px");
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(root.closest("form") ?? root);
    window.addEventListener("resize", fit);
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, [open, embedded]);

  useLayoutEffect(() => {
    const box = list.current;
    if (!open || !box) return;
    const selected = box.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    box.scrollTop = 0;
    if (!search && selected && selected.offsetTop + selected.offsetHeight > box.clientHeight - 60) {
      box.scrollTop = Math.max(0, selected.offsetTop - Math.min(135, box.clientHeight / 3));
    }
  }, [open, search, providerId, catalog, model.name]);

  async function save(name: string, level?: Effort) {
    if (busy || !providerId) return;
    if (!level && input.current === document.activeElement) trigger.current?.focus({ preventScroll: true });
    setSaving(level ?? true);
    setError("");
    try {
      const saved = await kickRequest<ModelInfo>("/model", { ...postJson({ providerId, name, effort: level }), method: "PATCH" });
      onSaved(saved);
      if (!level) setSearch("");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t change the model.");
      list.current?.scrollTo(0, 0);
    } finally {
      setSaving(undefined);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      if (embedded && !providers) return;
      event.preventDefault();
      if (providers) {
        setProviders(false);
        providerButton.current?.focus();
      } else {
        setOpen(false);
        trigger.current?.focus();
      }
      return;
    }
    const inSearch = event.target === input.current;
    const menu = providers ? picker.current?.querySelector("fieldset") : list.current;
    if (!inSearch && !menu?.contains(event.target as Node) && !(providers && event.target === providerButton.current)) return;
    const buttons = Array.from(menu?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    if (inSearch && event.key === "Enter") {
      event.preventDefault();
      buttons[0]?.click();
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = inSearch ? (direction > 0 ? 0 : buttons.length - 1) : buttons.indexOf(event.target as HTMLButtonElement) + direction;
      (buttons[next] ?? input.current)?.focus();
    }
  }

  const providerOptionsId = embedded ? "settings-provider-options" : "kick-provider-options";
  const providerButtonNode = provider && <Rounded radius={embedded ? 62 : 10}>
    <button type="button" ref={providerButton} className={ui.provider} data-embedded={embedded || undefined}
      aria-label={`Provider: ${provider.title}`} aria-expanded={open && providers} aria-controls={providerOptionsId}
      onClick={() => setProviders(!providers)}>
      {provider.icon ? <KickIcon name={provider.icon} /> : <span>{provider.title.slice(0, 1)}</span>}
      {embedded && <span className={ui.providerName}>{provider.title}</span>}
      <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true">
        <title>Providers</title>
        <path d="M3.25 4.875 6.5 8.125 9.75 4.875" fill="none" stroke="currentColor"
          strokeWidth="1.08333" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  </Rounded>;
  const searchField = <TextField radius={embedded ? 20 : 10} className={ui.search} ref={input} aria-label="Search models" placeholder="Search"
    autoComplete="off" spellCheck={false} maxLength={200} value={search}
    onChange={event => { setSearch(event.currentTarget.value); setProviders(false); setError(""); }} />;
  const results = <div id={embedded ? "settings-model-options" : "kick-model-options"} className={ui.results}
    aria-busy={busy} ref={list} inert={providers}>
    {open && <>
      {error && <div className={ui.notice} role="alert">{error}</div>}
      {catalog?.error && <div className={ui.notice} role="status">{catalog.error}</div>}
      {rows.map(item => <Rounded key={providerId + "/" + item.id} radius={10}>
        <button type="button" className={ui.row} title={item.id} aria-pressed={isActive && model.name === item.id}
          disabled={busy} onClick={() => {
            if (!isActive || item.id !== model.name) void save(item.id);
          }}>
          <span className={ui.label}>{item.label}{item.free ? " (Free)" : ""}</span>
          {embedded && isActive && model.name === item.id && <span className={ui.inUse}>In use<span className={ui.dot} /></span>}
        </button>
      </Rounded>)}
      {manual ? <Rounded radius={10}>
        <button type="button" className={ui.row} disabled={busy} onClick={() => void save(query)}>
          <span className={ui.label}>{query}</span>
        </button>
      </Rounded> : !rows.length && !catalog?.error && <div className={ui.notice} role="status">
        {catalog ? "No matching models" : "Loading models…"}
      </div>}
    </>}
  </div>;
  const panel = <>
    <div className={ui.header}>
      {providerButtonNode}
      {!embedded && searchField}
      {embedded && action}
    </div>
    {embedded ? <div className={ui.browser}>
      {searchField}
      {results}
    </div> : results}
    {isActive && active && active.efforts.length > 1 && <EffortSlider key={providerId + "/" + model.name}
      levels={active.efforts} effort={typeof saving === "string" ? saving : effort}
      busy={busy} save={level => void save(model.name, level)} />}
    <div className={ui.providerPopup} inert={!open || !providers}>
      <Rounded radius={20}>
        <fieldset id={providerOptionsId} className={ui.providers} aria-label="Providers">
          {connections.map(item => <Rounded key={item.id} radius={10}>
            <button type="button" className={ui.row} aria-pressed={providerId === item.id}
              onClick={() => {
                setBrowsing(item.id);
                setError("");
                setProviders(false);
                if (providerId !== item.id) setSearch("");
                input.current?.focus();
              }}>
              {item.icon && <KickIcon name={item.icon} />}{item.title}
            </button>
          </Rounded>)}
        </fieldset>
      </Rounded>
    </div>
  </>;

  if (embedded) return <Rounded radius={24}><div ref={picker} className={`${ui.panel} ${ui.embedded}`} onKeyDown={onKeyDown}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setProviders(false);
    }}>
    {panel}
  </div></Rounded>;

  return <div ref={picker} className={styles.modelControl} onKeyDown={onKeyDown}
    onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
    <Rounded>
      <button ref={trigger} type="button" className={`${styles.control} ${styles.model} ${ui.trigger}`} title={model.name}
        aria-label={`Model: ${title}`} aria-expanded={open} aria-controls="kick-model-picker" onClick={() => {
          if (!open) {
            setProviders(false);
            setBrowsing(undefined);
            setSearch("");
            setError("");
          }
          setOpen(!open);
        }}>
        {selected?.icon && <KickIcon name={selected.icon} />}
        <span key={model.providerId + "/" + model.name} className={ui.modelLabel}>{title}</span>
      </button>
    </Rounded>
    <Popover id="kick-model-picker" open={open} className={ui.panel} aria-label="Choose model" role="dialog">
      {panel}
    </Popover>
  </div>;
}
