# Knotplane interface contract

Knotplane is a compact, dark operations console. It uses quiet neutral surfaces
and reserves high-contrast light actions for a user's primary, reversible next
step. Status colour always accompanies readable text or an icon label.

## Tokens and themes

`public/styles.css` owns the `--kp-*` tokens. `--kp-base` is the canvas,
`--kp-panel` is a raised surface, `--kp-raised` is a nested surface, and
`--kp-control` is the field surface. `--kp-control-border` is reserved for an
enabled text control and has 3.46:1 contrast against that surface, exceeding the 3:1
requirement. Use
`--kp-line` for structural and decorative separators instead. Each surface uses `--kp-fg` for primary
content, `--kp-secondary` for supporting copy, and `--kp-muted` for metadata.

`--kp-info`, `--kp-good`, `--kp-warning`, and `--kp-bad` are semantic feedback
roles. Use their soft companions for a background and keep text on those
surfaces at the matching foreground role. Do not introduce a raw palette value
for shared UI. Brand artwork and a one-off visualisation are the only usual
exceptions.

The operations console currently supports the dark theme only. The setup and
sign-in journey follows the operating system light or dark preference by
overriding the same `--kp-*` roles in one scoped selector. A future console
theme must follow that pattern and must not add a second set of component
colours or modify individual component rules.

Dialog backdrops use `--kp-backdrop` and dialog elevation uses
`--kp-dialog-shadow`. The shared dialog primitive and the account and GitHub
dialogs consume these roles, so a theme change does not create a separate
overlay palette.

## Shared parts

| Part | Use | States |
| --- | --- | --- |
| `.button` / `.tiny` | An explicit action | Default, hover, focus, disabled, pending text from the action |
| `.button.primary` | The single primary action within a region | Default, hover, focus, disabled, pending |
| `input`, `select`, `textarea` | A user-provided value | Default, hover, focus, disabled, server error beside the field |
| `.panel`, `.platform-card` | A persistent bounded section | Raised surface with its matching foreground |
| Dialog | A focused, interrupting choice or form | Accessible name, initial focus, contained Tab order, Escape, close and return focus |
| `.platform-inline-error`, `.form-error` | An actionable failure | Error foreground and surface, never status colour alone |

Spacing uses `--kp-space-1` through `--kp-space-6`. `--kp-text-meta`,
`--kp-text-label`, `--kp-text-body`, and `--kp-text-title` provide the shared
small-to-section typography scale. Controls use `--kp-radius-control` and
persistent surfaces use `--kp-radius-surface`.
Use the global visible focus ring. Do not remove it for mouse styling.

## Existing exceptions

The dependency graph canvas and public status page have intentionally local
layout rules. Their surfaces, controls, form fields, alerts, dialogs, and
backdrops consume the shared `--kp-*` roles. Dense operations views can use
bordered sections without turning every reading area into a card.

The canvas has a narrow visual-semantic exception: node-type icons, the
matching resource handle, and topology edge strokes use local literal colours
to distinguish service kinds and connection kinds independently of status.
Those literals must not be used for canvas surfaces, controls, text, errors,
or modal UI. `canvas.css` retains `overflow:clip` on the canvas viewport so
the scene does not leak beyond its layout boundary.

`public/styles.css` keeps the rules before `/* Calm workspace refresh */` as a
legacy compatibility layer for the original dashboard and canvas DOM. They are
not a source for new component styles: the current dashboard contract starts
at that marker, where all UI colours and shadows must reference `--kp-*`
roles. The two `#000` values in that range are CSS mask stops used for image
compositing, not visible UI palette values; the asset test permits only those
two literals. This lets the old layout continue to render while preventing new
shared UI from reintroducing a parallel palette.

Feedback backgrounds and outlines use the matching semantic pairs
(`--kp-bad-soft` / `--kp-bad-border` and `--kp-warning-soft` /
`--kp-warning-border`). Passkey and GitHub connection flows consume the same
pairs as the dashboard rather than defining translucent error or warning
colours locally.

## Verification

Run the core checks after a UI change.

```sh
npm run typecheck:web
npm run build:web
node --test --experimental-strip-types test/dashboard-notices.test.ts test/platform-assets.test.ts test/passkey-assets.test.ts
KNOTPLANE_E2E=1 KNOTPLANE_E2E_SETUP_LINK=1 KNOTPLANE_E2E_EXECUTABLE="$(node -p "require('playwright-core').chromium.executablePath()")" node test/e2e/setup-link.mjs
KNOTPLANE_E2E=1 KNOTPLANE_E2E_STATUS_PAGE=1 KNOTPLANE_E2E_EXECUTABLE="$(node -p "require('playwright-core').chromium.executablePath()")" node test/e2e/status-page.mjs
```

Review the actual route at 390px and a desktop viewport. Exercise entry,
completion, error, and empty states. Verify focus, text/background contrast,
and the dialog lifecycle rather than relying on a stylesheet-only check.
