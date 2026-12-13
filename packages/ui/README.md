# Kick UI

`@kick/ui` is Kick’s React workspace library. It ships TypeScript, CSS Modules, and the existing icon SVGs. Add `"@kick/ui": "workspace:*"` to a workspace app and import from the package root.

```tsx
import { ActionButton, KickIcon, MessageBubble } from "@kick/ui";

function Example() {
  return (
    <>
      <ActionButton accent type="submit" aria-label="Sign in">
        <KickIcon name="sign-in-arrow" />
      </ActionButton>
      <MessageBubble tone="user">Hello, Kick.</MessageBubble>
    </>
  );
}
```

| Component | Use |
| --- | --- |
| `Rounded` | Apply Kick’s 67% corner smoothing to an existing element. |
| `KickIcon` | Render one of Kick’s decorative icons in the current text color. |
| `ActionButton` | Render a rounded action button with an optional accent treatment. |
| `TextField` | Render a single-line input with a pill-shaped focus ring at 10% opacity. |
| `Popover` | Show a controlled, rounded panel above its positioned parent. The caller manages the trigger and dismissal. |
| `WarningDialog` | Ask for confirmation with Continue and Cancel. Cancel receives initial focus. |
| `MessageBubble` | Render a plain or formatted message with the existing chat tones and optional entrance animation. |
| `MarkdownTable` | Give a formatted message’s table a scrollable wrapper. |
| `RetryButton` | Show the existing chat error treatment with a retry action. |

## Warning dialog

Mount the dialog when confirmation is needed. Pass the question as text and unmount the dialog in both callbacks. Continue calls `onConfirm`. Cancel, Escape, and a backdrop click call `onCancel`. The chosen callback runs once the exit animation finishes, or immediately with reduced motion.

```tsx
import { WarningDialog } from "@kick/ui";
import type { WarningDialogProps } from "@kick/ui";

function DeleteWarning({ open, onConfirm, onCancel }: Omit<WarningDialogProps, "children"> & { open: boolean }) {
  if (!open) return null;
  return (
    <WarningDialog onConfirm={onConfirm} onCancel={onCancel}>
      Are you sure you wanna delete this message?
    </WarningDialog>
  );
}
```

## Development

Run `bun run --filter @kick/ui build` to type-check the package.
