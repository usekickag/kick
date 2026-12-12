"use client";

import type { ComponentProps } from "react";
import { Rounded } from "./rounded";
import styles from "./text-field.module.css";

export type TextFieldProps = Omit<ComponentProps<"input">, "type"> & {
  type?: "text" | "email" | "password" | "search" | "tel" | "url";
  radius?: number;
};

export function TextField({ type = "text", radius, className = "", ...props }: TextFieldProps) {
  return <Rounded radius={radius}>
    <input {...props} type={type} className={`${styles.field} ${className}`} />
  </Rounded>;
}
