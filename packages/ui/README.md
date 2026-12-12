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

| Component       | Use                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| `Rounded`       | Apply Kick’s 67% corner smoothing to an existing element.                                                   |
| `KickIcon`      | Render one of Kick’s decorative icons in the current text color.                                            |
| `ActionButton`  | Render a rounded action button with an optional accent treatment.                                           |
| `TextField`     | Render a single-line input with a pill-shaped focus ring at 10% opacity.                                    |
| `Popover`       | Show a controlled, rounded panel above its positioned parent. The caller manages the trigger and dismissal. |
| `MessageBubble` | Render a plain or formatted message with the existing chat tones and optional entrance animation.           |
| `MarkdownTable` | Give a formatted message’s table a scrollable wrapper.                                                      |
| `RetryButton`   | Show the existing chat error treatment with a retry action.                                                 |

Run `bun run --filter @kick/ui build` to type-check the package.
