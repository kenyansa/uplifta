> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 11. Brand and UI

The logo lives in [`logo/`](../../logo/) at the repository root:

| File | Use |
|---|---|
| [`logo/uplifta-logo-full.svg`](../../logo/uplifta-logo-full.svg) | **Primary logo:** symbol + divider + "Uplifta" + tagline. Headers, landing pages, sign-in screens, docs, README. |
| [`logo/uplifta-logo.svg`](../../logo/uplifta-logo.svg) | **Symbol only:** favicons, app icons, PWA icons, compact navigation, loading screens. |

The colours, type and rules in this section replace the original brand board, which is no longer in the repository.

Rules for the logo:
- Use these files as they are. Do not redraw, recolour, stretch or re-type the logo.
- The wordmark and tagline are outlined shapes (Plus Jakarta Sans ExtraBold / SemiBold), so no font is needed to display them.
- The logo is designed for light backgrounds (ivory, white). It is not for Forest Green or other dark backgrounds; the arrow and divider disappear there. A dark-background version needs to be designed first.
- Keep clear space around the logo of at least the width of one leg of the U.
- `packages/ui` (step 0.9) copies both files into a `<Logo variant="full" | "symbol">` component; apps import the component, never the file path directly.

### 11.1 Identity

| Element | Decision |
|---|---|
| Brand | Uplifta |
| Logo | Custom "U" with a green upward arrow (progress; the U is the platform and the people it serves). Two ribbons: bright lime-green on the left folding over deep green on the right, with rounded inner corners |
| Tagline | Empowering lives. Enabling change. |
| Personality | Trustworthy · Human · Transparent · Innovative · Empowering (dignity, not dependency) |
| Values shown in UI | Human Centred · Transparent · Collaborative · Impact Focused |

Logo variants in use: **Primary** (`uplifta-logo-full.svg`) and **Symbol** (`uplifta-logo.svg`). A compact version (symbol + wordmark, no tagline) and a dark-background version can be added later if a screen needs them.

### 11.2 Colour tokens (Tailwind theme)

| Token | Hex | Use |
|---|---|---|
| `forest` | `#123C35` | Primary brand: navigation, headers, dark panels |
| `lime` | `#D7F36A` | Primary buttons, highlights, progress |
| `ivory` | `#F5F6F0` | App backgrounds |
| `sage` | `#347D69` | Secondary actions, success states, charts |
| `amber` | `#F0A65A` | Attention indicators, selected impact highlights |
| `danger` | `#B42318` | Errors, failed payments and destructive buttons (delete, reject, reverse). Not part of the brand board; added because an app needs an error colour and amber already means "attention" (D13) |

**Contrast rules (WCAG 2.1 AA):** lime is a background, never a text colour on ivory/white; text on lime is `forest`. Lime text is fine on `forest` (9.8:1); sage is not (2.5:1). Never rely on colour alone for status (pair with icon + label).

### 11.3 Typography

- **Plus Jakarta Sans** for everything branded (Connect, marketing, headings).
- **Inter** allowed for dense data screens in Admin.
- **Tabular numerals** (`font-variant-numeric: tabular-nums`) for amounts, counts and tables. Amounts always show currency code.

### 11.4 UI requirements

- Accessible (WCAG 2.1 AA); mobile-first for Connect and Field; i18n-ready (English and Swahili first; Chichewa and Setswana strings stubbed).
- Field app: < 300 KB JS gzipped initial load; works on low-end Android.
- PII masked by default in Admin; "reveal" requires a reason and is audited. The value comes straight from `vault-svc`, and the gateway keeps no copy (D33, ADR-0011).
- Shared component library in `packages/ui` (buttons, inputs, money display, status badges, data table).
