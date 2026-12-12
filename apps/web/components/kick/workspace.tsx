"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { KickIcon, Rounded } from "@kick/ui";
import styles from "./kick.module.css";

const tabs = [
  { id: "kick", label: "Kick", href: "/" },
  { id: "teams", label: "Teams", href: "/teams" },
  { id: "saves", label: "Saves", href: "/saves" },
] as const;

export function Workspace({ children }: { children?: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const tab = tabs.find(({ href }) => href === path)?.id ?? "kick";
  const strip = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const previousPath = useRef(path);
  const outgoingFade = useRef<Animation | null>(null);
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const container = strip.current;
    const selected = container?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!container || !selected) return;
    const labels = [...container.querySelectorAll<HTMLElement>("[data-tab-label]")];
    function measure() {
      if (!container) return;
      const stripStyle = getComputedStyle(container);
      const gap = Number.parseFloat(stripStyle.columnGap);
      const iconSpace = Number.parseFloat(stripStyle.getPropertyValue("--tab-icon-space"));
      let left = 0;
      for (const label of labels) {
        const link = label.parentElement;
        if (!link) continue;
        const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(link);
        const width =
          label.getBoundingClientRect().width +
          Number.parseFloat(paddingInlineStart) +
          Number.parseFloat(paddingInlineEnd);
        if (link === selected) {
          const target = { left, width: width + iconSpace };
          setPill((previous) =>
            previous?.left === target.left && previous.width === target.width ? previous : target,
          );
          break;
        }
        left += width + gap;
      }
    }

    measure();
    const observer = new ResizeObserver(measure);
    for (const label of labels) observer.observe(label);
    return () => observer.disconnect();
  }, [tab]);

  useLayoutEffect(() => {
    if (previousPath.current === path) return;
    previousPath.current = path;
    outgoingFade.current?.cancel();
    outgoingFade.current = null;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const fade = view.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 170, easing: "ease-out" });
    return () => fade?.cancel();
  }, [path]);

  function navigate(event: { preventDefault(): void }, href: string) {
    const element = view.current;
    if (!element?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const opacity = getComputedStyle(element).opacity;
    outgoingFade.current?.cancel();
    outgoingFade.current = null;
    if (href === path) return;

    event.preventDefault();
    const fade = element.animate([{ opacity }, { opacity: 0 }], {
      duration: 90,
      easing: "ease-in",
      fill: "forwards",
    });
    outgoingFade.current = fade;
    const fallback = setTimeout(() => {
      if (outgoingFade.current !== fade) return;
      fade.cancel();
      outgoingFade.current = null;
    }, 450);
    void fade.finished.then(
      () => {
        if (outgoingFade.current === fade) router.push(href);
      },
      () => clearTimeout(fallback),
    );
  }

  useLayoutEffect(
    () => () => {
      const fade = outgoingFade.current;
      outgoingFade.current = null;
      fade?.cancel();
    },
    [],
  );

  return (
    <main className={styles.workspace}>
      <div className={styles.navigationPosition}>
        <Rounded>
          <nav className={styles.navigation} aria-label="Main navigation">
            <div ref={strip} className={styles.tabs}>
              {pill && (
                <div
                  aria-hidden="true"
                  className={styles.pillPosition}
                  style={{ width: pill.width, transform: `translateX(${pill.left}px)` }}
                >
                  <Rounded>
                    <div className={styles.pill} data-tab={tab} />
                  </Rounded>
                </div>
              )}
              {tabs.map(({ id, label, href }) => (
                <Rounded key={id}>
                  <Link
                    href={href}
                    aria-current={tab === id ? "page" : undefined}
                    className={styles.tab}
                    onNavigate={(event) => navigate(event, href)}
                  >
                    <span className={styles.tabLeading} aria-hidden="true">
                      <span className={styles.tabIcon}>
                        <KickIcon name={id} />
                      </span>
                    </span>
                    <span data-tab-label>{label}</span>
                  </Link>
                </Rounded>
              ))}
            </div>
            <Rounded>
              <Link href="/sign-in" className={styles.profile} aria-label="Account" />
            </Rounded>
          </nav>
        </Rounded>
      </div>
      <div ref={view} className={styles.tabView} data-tab-view>
        {children}
      </div>
    </main>
  );
}
