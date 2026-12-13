"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { KickIcon, Rounded, TextField } from "@kick/ui";
import type { KickIconName } from "@kick/ui";
import type { Profile } from "../../../../packages/core/src/profile";
import { kickRequest, KickRequestError, postJson } from "./api";
import { AuthenticationSettings, ProviderSettings } from "./account-settings";
import styles from "./settings.module.css";

const sections = [
  ["profile-memory", "Profile & Memory"],
  ["providers", "Providers & Models"],
  ["integrations", "Integrations"],
  ["skills", "Skills"],
  ["automations", "Automations"],
  ["access", "Agent’s access"],
  ["passkey", "Authentication"],
  ["usage", "Usage"],
] as const satisfies readonly [KickIconName, string][];
type Section = typeof sections[number][0];

function Avatar({ src }: { src?: string }) {
  return <img key={src} className={styles.avatar} src={src || "/figma/profile.png"} alt="" />;
}

async function cropPicture(file: File) {
  if (!["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"].includes(file.type)
    || file.size > 20 * 1024 * 1024) throw new Error("Choose an image up to 20 MB.");
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Couldn’t load the image.");
    const side = Math.min(image.width, image.height);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 256, 256);
    return canvas.toDataURL("image/png");
  } finally {
    image.close();
  }
}

function Identity({ name, pronouns, onCommit }: {
  name: string;
  pronouns?: string;
  onCommit: (changes: Partial<Profile>) => void;
}) {
  const [edit, setEdit] = useState<{ name: string; pronouns?: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const user = pronouns !== undefined;
  const editing = Boolean(edit);

  useLayoutEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  function keyDown(event: KeyboardEvent) {
    if (!edit || event.nativeEvent.isComposing || !["Enter", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") {
      const nextName = edit.name.trim() || name;
      onCommit(user ? { username: nextName, pronouns: edit.pronouns?.trim() || pronouns } : { agentName: nextName });
    }
    setEdit(null);
    pencil.current?.focus({ preventScroll: true });
  }

  return <div className={styles.identity}>
    {edit ? <div className={styles.names} key="editing">
      <input ref={input} aria-label={user ? "Username" : "Agent name"} maxLength={64} value={edit.name}
        onKeyDown={keyDown} onChange={event => setEdit({ ...edit, name: event.target.value })} />
      {user && <>
        <span className={styles.secondary}> · </span>
        <input aria-label="Pronouns" className={styles.secondary} maxLength={64} value={edit.pronouns}
          onKeyDown={keyDown} onChange={event => setEdit({ ...edit, pronouns: event.target.value })} />
      </>}
    </div> : <div className={styles.names} key="display">
      <span>{name}</span>{user && <span className={styles.secondary}> · {pronouns}</span>}
    </div>}
    <button ref={pencil} type="button" className={styles.edit} aria-pressed={editing}
      aria-label={user ? "Edit username and pronouns" : "Edit agent name"}
      onClick={() => edit ? input.current?.focus() : setEdit({ name, pronouns })}>
      <KickIcon name="edit" />
    </button>
  </div>;
}

function ProfilePanel({ profile, change, save, error }: {
  profile: Profile;
  change: (changes: Partial<Profile>) => void;
  save: () => Promise<boolean>;
  error: (message: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    const element = picker.current!;
    const cancel = () => setPicking(false);
    element.addEventListener("cancel", cancel);
    return () => element.removeEventListener("cancel", cancel);
  }, []);

  function commit(changes: Partial<Profile>) {
    change(changes);
    void save();
  }

  async function picture(file?: File) {
    try {
      if (file) commit({ avatar: await cropPicture(file) });
    } catch {
      error("Choose a valid PNG, JPEG, GIF, WebP or AVIF image up to 20 MB.");
    } finally {
      setPicking(false);
    }
  }

  function field(key: "interests" | "occupation" | "bio" | "instructions", label: string) {
    const props = { "aria-label": label, placeholder: label, value: profile[key], onBlur: () => void save() };
    return key === "bio" || key === "instructions"
      ? <Rounded radius={24}><textarea {...props} className={styles.longField} maxLength={key === "bio" ? 2000 : 4000}
          onChange={event => change({ [key]: event.target.value })} /></Rounded>
      : <TextField {...props} maxLength={500} onChange={event => change({ [key]: event.target.value })} />;
  }

  return <div className={styles.profile}>
    <section>
      <div className={styles.heading}>
        <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
          onChange={event => {
            void picture(event.target.files?.[0]);
            event.target.value = "";
          }} />
        <Rounded>
          <button type="button" className={styles.picture} data-picking={picking || undefined}
            aria-label="Change profile picture" onClick={() => {
              setPicking(true);
              picker.current?.click();
            }}>
            <Avatar src={profile.avatar} />
            <span className={styles.dim}><KickIcon name="edit" /></span>
          </button>
        </Rounded>
        <Identity name={profile.username} pronouns={profile.pronouns} onCommit={commit} />
      </div>
      {field("interests", "Interests")}
      {field("occupation", "Occupation")}
      {field("bio", "Write more about yourself...")}
    </section>
    <section>
      <div className={styles.heading}>
        <Rounded><img className={styles.picture} src="/figma/kick-avatar.png" alt="" /></Rounded>
        <Identity name={profile.agentName} onCommit={commit} />
      </div>
      <Rounded><button type="button" className={styles.placeholder} disabled>
        Casual personality <KickIcon name="chevron-down" />
      </button></Rounded>
      <Rounded><button type="button" className={styles.placeholder} disabled>Memory</button></Rounded>
      {field("instructions", "Custom instructions")}
    </section>
  </div>;
}

export function SettingsButton() {
  const [open, setOpen] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState("");
  const dirty = useRef<Partial<Profile>>({});
  const saving = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (profile) return;
    const controller = new AbortController();
    kickRequest<Profile>("/profile", { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setProfile(result);
      setError("");
    }, issue => {
      if (controller.signal.aborted) return;
      if (issue instanceof KickRequestError && issue.status === 401) window.location.replace("/sign-in");
      else setError("Couldn’t load the profile.");
    });
    return () => controller.abort();
  }, [open, profile]);

  useEffect(() => () => clearTimeout(timer.current), []);

  function change(changes: Partial<Profile>) {
    Object.assign(dirty.current, changes);
    setProfile(current => current && { ...current, ...changes });
    clearTimeout(timer.current);
    timer.current = setTimeout(save, 500);
  }

  // Coalesce edits made during an in-flight save without overwriting newer fields.
  async function flush() {
    while (Object.keys(dirty.current).length) {
      const patch = dirty.current;
      dirty.current = {};
      try {
        await kickRequest("/profile", { ...postJson(patch), method: "PATCH", signal: AbortSignal.timeout(8000) });
        setError("");
      } catch {
        dirty.current = { ...patch, ...dirty.current };
        setError("Couldn’t save your changes. Try again.");
        return false;
      }
    }
    return true;
  }

  function save() {
    clearTimeout(timer.current);
    saving.current ??= flush().finally(() => { saving.current = null; });
    return saving.current;
  }

  return <>
    <Rounded>
      <button type="button" className={styles.trigger} aria-label="Settings" aria-haspopup="dialog"
        aria-expanded={open} onClick={() => setOpen(true)}>
        <Avatar src={profile?.avatar} />
      </button>
    </Rounded>
    {open && <Settings error={error} setError={setError} save={save} onClose={() => setOpen(false)}>
      {profile && <ProfilePanel profile={profile} change={change} save={save} error={setError} />}
    </Settings>}
  </>;
}

function Settings({ children, error, setError, save, onClose }: {
  children: React.ReactNode;
  error: string;
  setError: (message: string) => void;
  save: () => Promise<boolean>;
  onClose: () => void;
}) {
  const [section, setSection] = useState<Section>("profile-memory");
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current!;
    closeButton.current!.autofocus = true;
    element.showModal();
    return () => element.close();
  }, []);

  async function close(logout = false) {
    const element = dialog.current;
    if (!element || closing.current) return;
    closing.current = true;
    // Keep unsaved changes in the workspace if a second close is requested while offline.
    if (!await save() && !error) {
      closing.current = false;
      return;
    }
    if (logout) {
      try {
        const response = await fetch("/api/session", { method: "DELETE" });
        if (!response.ok) throw new Error();
      } catch {
        setError("Couldn’t log out. Try again.");
        closing.current = false;
        return;
      }
    }
    const animations = element.getAnimations();
    for (const animation of animations) animation.reverse();
    await Promise.allSettled(animations.map(animation => animation.finished));
    if (logout) window.location.replace("/sign-in");
    else if (element.open) onClose();
  }

  return <dialog ref={dialog} className={styles.dialog} aria-label="Settings" closedby="any"
    onCancel={event => { event.preventDefault(); void close(); }}>
    <Rounded radius={24}>
      <div className={styles.panel}>
        <aside className={styles.sidebar}>
          <h2>Settings</h2>
          {sections.map(([key, label]) => <Rounded key={key} radius={10}>
            <button type="button" className={styles.row} title={label} aria-label={label}
              aria-pressed={section === key} onClick={() => setSection(key)}>
              <KickIcon name={key} /><span>{label}</span>
            </button>
          </Rounded>)}
          <Rounded radius={10}>
            <button type="button" className={styles.row} aria-label="Log out" title="Log out"
              onClick={() => void close(true)}>
              <KickIcon name="logout" /><span>Log out...</span>
            </button>
          </Rounded>
        </aside>
        <div className={styles.content}>
          <div className={styles.page} inert={section !== "profile-memory"}>{children}</div>
          {section === "providers" && <ProviderSettings />}
          {section === "passkey" && <AuthenticationSettings save={save} />}
          {error && <span role="alert">{error}</span>}
        </div>
        <Rounded>
          <button ref={closeButton} className={styles.close} type="button" aria-label="Close settings"
            onClick={() => void close()}><KickIcon name="close" /></button>
        </Rounded>
      </div>
    </Rounded>
  </dialog>;
}
