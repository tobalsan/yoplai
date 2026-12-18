# Mage design

## Color and elevation

Use canvas for the app and sidebar, surface for the conversation and raised
for overlays. Use a neutral selected fill for navigation and an ink underline
for the active tab. Orange marks Send, live work and attention dots. Its wash
marks direct-chat user messages and mentions. Use the accent focus ring and
drag hint and keep other controls neutral. Use the status tokens for warnings,
errors and success.

| Token | Light | Dark |
| --- | --- | --- |
| `--canvas` | `#f7f7f5` | `#0b0b0b` |
| `--surface` | `#ffffff` | `#121212` |
| `--raised` | `#ffffff` | `#1a1a1a` |
| `--sunken` | `#f0f0ed` | `#070707` |
| `--hover` | `#f0f0ed` | `#1f1f1f` |
| `--selected` | `#e8e8e4` | `#262626` |
| `--line` | `rgba(11,11,11,.07)` | `rgba(255,255,255,.07)` |
| `--line-control` | `rgba(11,11,11,.14)` | `rgba(255,255,255,.14)` |
| `--ink` | `#0b0b0b` | `#f5f5f3` |
| `--ink-muted` | `#5c5c58` | `#a8a8a3` |
| `--ink-faint` | `#6e6e69` | `#8a8a85` |
| `--accent` | `#f2681c` | Same |
| `--on-accent` | `#0b0b0b` | Same |
| `--accent-ink` | `#b8470a` | `#ff8a4c` |
| `--accent-wash` | `#fdeee4` | `#2a1a10` |
| `--danger` | `#b42318` | `#f47c7c` |
| `--danger-wash` | `#fbe7e5` | `#2a1212` |
| `--warning` | `#8a5a12` | `#e0b064` |
| `--warning-wash` | `#f6eedb` | `#272012` |
| `--success` | `#1f6b45` | `#7fcf9f` |
| `--success-wash` | `#e3f1e8` | `#12251a` |
| `--field` | `rgba(11,11,11,.045)` | `rgba(255,255,255,.06)` |
| `--scrim` | `rgba(11,11,11,.4)` | `rgba(0,0,0,.7)` |
| `--glass` | `rgba(255,255,255,.72)` | `rgba(30,30,30,.72)` |
| `--glass-edge` | `rgba(255,255,255,.85)` | `rgba(255,255,255,.10)` |
| `--glass-rim` | `rgba(11,11,11,.08)` | `rgba(0,0,0,.5)` |
| `--elev-1` | `0 .5px 1px rgba(11,11,11,.06),0 2px 8px -2px rgba(11,11,11,.06)` | `0 .5px 1px rgba(0,0,0,.5),0 2px 8px -2px rgba(0,0,0,.4)` |
| `--elev-2` | `0 1px 2px rgba(11,11,11,.06),0 10px 24px -6px rgba(11,11,11,.12)` | `0 1px 2px rgba(0,0,0,.5),0 10px 24px -6px rgba(0,0,0,.55)` |
| `--elev-3` | `0 2px 4px rgba(11,11,11,.05),0 18px 44px -10px rgba(11,11,11,.18)` | `0 2px 4px rgba(0,0,0,.5),0 18px 44px -10px rgba(0,0,0,.65)` |
| `--on-ink` | `var(--surface)` | Same |
| `--on-danger` | `var(--surface)` | Same |
| `--primary` | `var(--ink)` | Same |
| `--primary-text` | `oklch(from var(--primary) min(l, .5) c h)` | `oklch(from var(--primary) max(l, .74) c h)` |
| `--focus-ring` | `var(--accent-ink)` | `var(--accent)` |

See [tokens.css](tokens.css) for the full palette, derived primary tokens and
temporary legacy aliases.

## Type, space and motion

Use `--font` for system sans and `--mono` for code, paths and tool output.
The mono stack prefers an installed 0xProto Nerd Font Mono and ships 0xProto
Regular and Bold under the SIL OFL 1.1.

| Scale | Size / line height |
| --- | --- |
| `--type-2xs` / `--leading-2xs` | 11 / 14 px |
| `--type-xs` / `--leading-xs` | 12 / 16 px |
| `--type-sm` / `--leading-sm` | 13 / 18 px |
| `--type-md` / `--leading-md` | 14 / 20 px |
| `--type-lg` / `--leading-lg` | 15 / 20 px |
| `--type-xl` / `--leading-xl` | 16 / 24 px |
| `--type-2xl` / `--leading-2xl` | 22 / 28 px |

Use the 4 px grid (`--space-1`–`--space-5` are 4, 8, 12, 16 and 24 px).
Radii are 3, 5, 7 and 10 px, plus `--r-full` for pills. Animate transform and
opacity only with `--ease` or `--snappy`.

## Screen changes

- Match the mockup with app tokens and existing components. Restyle or extend components to match.
- Where the mockup and the design system README disagree, follow the mockup. Use 1.75 icon strokes, the ink tab underline and the ink Stop pill.
- Use tokens for all new colors and retire literals and legacy color aliases in edited rules.
- Preserve working features. Check single-user and multi-user gateways, local and linked agents, desktop and browser, and non-Durable sessions.
- Include a side-by-side PR page with mockup and app captures at desktop and phone widths in light and dark.

Open [batch 1](mockup-batch-1.html) in a browser. Use the toolbar to switch
states or append `?theme=dark`. The chat reference uses access A, Icons and DEV Icon.

## Deployment themes

`$MAGE_HOME/theme.css` loads after the inline design defaults. Override
`--primary` and its paired foreground `--on-ink` for primary controls. Set
`--accent*` for brand roles. Overriding `--ink` changes the default text color
and `--primary`, which defaults to `var(--ink)`. See [theming](../web-ui.md#theming).

Migration: a `theme.css` that sets `--accent` to restyle primary should rename it
to `--primary`; `--accent` now sets the orange brand accent.
