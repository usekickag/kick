"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ActionButton, KickIcon, Rounded, TextField } from "@kick/ui";
import type { ModelInfo } from "../../../../packages/core/src/model";
import type { ProviderInfo, providerPresets } from "../../../../packages/core/src/model-providers";
import { runPasskeyCeremony } from "../../lib/passkey-client";
import { kickRequest, postJson } from "./api";
import { ModelPicker } from "./model-picker";
import styles from "./settings.module.css";

type ModelSettings = {
  model: ModelInfo | null;
  providers: ProviderInfo[];
  presets: typeof providerPresets;
};

export function ProviderSettings() {
  const [settings, setSettings] = useState<ModelSettings>();
  const [editing, setEditing] = useState(false);
  const [preset, setPreset] = useState("");
  const [browsing, setBrowsing] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    kickRequest<ModelSettings>("/model", { signal: controller.signal }).then(result => {
      setSettings(result);
      const current = result.providers.find(p => p.id === result.model?.providerId);
      setPreset(result.presets.find(p => p.id === current?.icon)?.id ?? result.presets[0]?.id ?? "");
    }, () => {
      if (!controller.signal.aborted) setError("Couldn’t load providers. Reopen this tab to retry.");
    });
    return () => controller.abort();
  }, []);

  async function saveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || busy || !input.current) return;
    setBusy(true);
    setError("");
    try {
      const provider = await kickRequest<ProviderInfo>("/providers", postJson({ preset, apiKey: input.current.value }));
      const providers = settings.providers.filter(p => p.id !== provider.id);
      setSettings({ ...settings, providers: [...providers, provider] });
      setBrowsing(provider.id);
      setNotice(provider.title + " key saved. Select a model to use it.");
      setEditing(false);
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t save the key.");
    } finally {
      setBusy(false);
    }
  }

  const model = settings?.model;
  const active = settings?.providers.find(p => p.id === model?.providerId);
  return <section className={styles.profile} aria-label="Providers & Models">
    <div className={styles.group}>
      <h3>Providers & Models</h3>
      {model && <span className={styles.hint}>{model.name ? active?.title + " · " + model.name : "Choose a model"}</span>}
    </div>
    {settings && (editing ? <form method="post" className={styles.group} onSubmit={saveKey}>
      <div className={styles.presets}>
        {settings.presets.map(({ id, title }) => <Rounded key={id} radius={10}>
          <button type="button" className={styles.row} aria-pressed={preset === id} disabled={busy}
            onClick={() => { setPreset(id); setError(""); }}>
            <KickIcon name={id} />{title}
          </button>
        </Rounded>)}
      </div>
      <TextField key={preset} ref={input} type="password" autoComplete="off" required maxLength={4096}
        aria-label="API key" placeholder="API key" disabled={busy} />
      <span className={styles.hint}>Saving replaces the key for this connection. Keys are encrypted on your server.</span>
      <div className={styles.actions}>
        <ActionButton type="submit" disabled={busy}>{busy ? "Checking…" : "Save key"}</ActionButton>
        <ActionButton disabled={busy} onClick={() => { setEditing(false); setError(""); }}>Cancel</ActionButton>
      </div>
    </form> : <>
      {model && <ModelPicker embedded visible initialProvider={browsing} model={model} connections={settings.providers}
        onSaved={selection => {
          setSettings({ ...settings, model: selection });
          setBrowsing(selection.providerId);
          setNotice("");
        }} />}
      <ActionButton onClick={() => { setEditing(true); setNotice(""); }}>Add or replace API key</ActionButton>
    </>)}
    {error && <span role="alert">{error}</span>}
    {notice && <span className={styles.hint} role="status">{notice}</span>}
  </section>;
}

export function AuthenticationSettings({ save }: { save: () => Promise<boolean> }) {
  const [busy, setBusy] = useState<"password" | "passkey">();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const localIP = ["127.0.0.1", "[::1]"].includes(window.location.hostname);

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = values.get("password");
    setNotice("");
    setError("");
    if (password !== values.get("confirmation")) {
      setError("The new passwords don’t match.");
      return;
    }
    setBusy("password");
    try {
      if (!await save()) return;
      const response = await fetch("/api/session", {
        ...postJson({ current: values.get("current"), password }), method: "PATCH",
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || "Couldn’t change your password.");
      }
      form.reset();
      window.location.replace("/sign-in");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t change your password.");
    } finally {
      setBusy(undefined);
    }
  }

  async function register() {
    setError("");
    setNotice("");
    setBusy("passkey");
    try {
      if (await runPasskeyCeremony(true)) setNotice("Passkey added.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t add a passkey.");
    } finally {
      setBusy(undefined);
    }
  }

  return <section className={styles.profile} aria-label="Authentication">
    <form method="post" className={styles.group} onSubmit={changePassword}>
      <h3>Password</h3>
      <TextField name="current" type="password" required autoComplete="current-password" maxLength={1024}
        aria-label="Current password" placeholder="Current password" disabled={!!busy} />
      <TextField name="password" type="password" required autoComplete="new-password" maxLength={1024}
        aria-label="New password" placeholder="New password" disabled={!!busy} />
      <TextField name="confirmation" type="password" required autoComplete="new-password" maxLength={1024}
        aria-label="Confirm new password" placeholder="Confirm new password" disabled={!!busy} />
      <span className={styles.hint}>Changing your password signs you out on all devices and revokes existing passkeys.</span>
      <ActionButton type="submit" disabled={!!busy}>{busy === "password" ? "Saving…" : "Change password"}</ActionButton>
    </form>
    <div className={styles.group}>
      <h3>Passkeys</h3>
      {localIP ? <span className={styles.hint}>To add a passkey, sign in on{" "}
        <a href={window.location.protocol + "//localhost" + (window.location.port ? ":" + window.location.port : "") + "/sign-in"}
          target="_blank" rel="noreferrer">localhost</a> and choose Add Passkey.</span> :
        <ActionButton disabled={!!busy} onClick={register}>
          <KickIcon name="passkey" />{busy === "passkey" ? "Waiting for device…" : "Add Passkey"}
        </ActionButton>}
    </div>
    {error && <span role="alert">{error}</span>}
    {notice && <span role="status">{notice}</span>}
  </section>;
}
