"use client";

import { useEffect, useRef, useState } from "react";
import type { ModelInfo } from "../../../../packages/core/src/model.ts";
import { KickIcon, Popover, Rounded, TextField } from "@kick/ui";
import { kickRequest, postJson } from "./api";
import styles from "./kick.module.css";

export function ModelPicker({ model, visible, refresh }: { model: ModelInfo; visible: boolean; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    input.current?.select();
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  async function save() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      await kickRequest("/model", { ...postJson({ name }), method: "PATCH" });
      refresh();
      close();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t change the model.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      ref={picker}
      className={styles.modelControl}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      <Rounded>
        <button
          ref={trigger}
          type="button"
          className={`${styles.control} ${styles.model}`}
          title={model.name}
          aria-label={`Model: ${model.name}`}
          aria-expanded={open}
          aria-controls="kick-model-picker"
          onClick={() => {
            if (!open) {
              setName(model.provider === "preview" ? "" : model.name);
              setError("");
            }
            setOpen(!open);
          }}
        >
          {model.provider === "openai" && <KickIcon name="openai" />}
          <span>{model.name}</span>
        </button>
      </Rounded>
      <Popover id="kick-model-picker" open={open} fluid>
        <div className={styles.modelEntry}>
          <TextField
            ref={input}
            aria-label="Model ID"
            placeholder="Model ID..."
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            disabled={busy}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save();
              }
            }}
          />
          <Rounded>
            <button
              type="button"
              className={styles.modelApply}
              aria-label="Apply model"
              disabled={busy || !name.trim()}
              onClick={() => void save()}
            >
              <KickIcon name="sign-in-arrow" />
            </button>
          </Rounded>
        </div>
        {error && (
          <span className={styles.pickerNotice} role="alert">
            {error}
          </span>
        )}
      </Popover>
    </div>
  );
}
