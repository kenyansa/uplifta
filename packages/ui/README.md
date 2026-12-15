# @uplifta/ui

The brand foundation (CLAUDE.md §11): Tailwind theme, fonts, logo, icons and shared React components.

```sh
npm run ui-kit                             # every component in every state, at localhost:5170/ui-kit/
npm run brand:assets -w @uplifta/ui        # copy logo/ and redraw the icons after the logo changes
npx playwright install --with-deps chromium  # once: the tests run in a real browser
```

In an app's stylesheet, `@import "@uplifta/ui/styles.css";` brings in Tailwind, the fonts and the tokens. Import components from `@uplifta/ui`, and icons from `@uplifta/ui/icons/`.

## Rules

- **Brand colours only.** Tailwind's palette is removed, and ESLint rejects hex and `rgb()` in `.tsx`.
- **Text and background pairs that pass AA** (contrast ratio):

  | Background | Text                                                |
  | ---------- | --------------------------------------------------- |
  | `ivory`    | `forest` 11.2, `danger` 6.1, `sage` 4.5             |
  | `white`    | `forest` 12.2, `danger` 6.6, `sage` 4.9             |
  | `forest`   | `white` 12.2, `ivory` 11.2, `lime` 9.8, `amber` 6.0 |
  | `lime`     | `forest` 9.8, `danger` 5.3                          |
  | `sage`     | `white` 4.9, `ivory` 4.5                            |
  | `amber`    | `forest` 6.0                                        |
  | `danger`   | `white` 6.6, `ivory` 6.1, `lime` 5.3                |

  Sage on forest is 2.5 and fails.

- **The logo** goes on ivory or white only. `<Logo>` adds the clear space the files lack.
- **Status** is a tone (`success`, `danger`, ...), each with its own icon, and always has text.
- **Amounts** go through `<MoneyDisplay>`. For amount inputs use `inputMode="decimal"`, never `type="number"`.
- **New components and states** go on the UI kit page: the contrast tests run on it.
