# Dashboard screenshots (Firefox headless)

Screenshots diambil dari `http://127.0.0.1:3000` memakai Firefox headless + WebDriver.

Catatan: Firefox headless di environment ini memiliki minimum jendela sekitar 500px. Permintaan viewport 320px resolver menjadi **488px CSS**. Screenshot `*-500.png` therefore represents the smallest mobile-like width obtainable here, not a true 320px device viewport.

## Overview

| Width | Screenshot |
|---|---|
| 488px CSS / 500px window | ![Overview 500](overview-500.png) |
| 756px CSS / 768px window | ![Overview 768](overview-768.png) |
| 1441px | ![Overview 1441](overview-1441.png) |

## Blocks

| Width | Screenshot |
|---|---|
| 488px CSS / 500px window | ![Blocks 500](blocks-500.png) |
| 756px CSS / 768px window | ![Blocks 768](blocks-768.png) |
| 1441px | ![Blocks 1441](blocks-1441.png) |

## Other pages

| Page | 500px window | 1441px |
|---|---|---|
| Workers | ![Workers 500](workers-500.png) | ![Workers 1441](workers-1441.png) |
| Payments | ![Payments 500](payments-500.png) | ![Payments 1441](payments-1441.png) |
| Getting Started | ![Getting Started 500](getting-started-500.png) | ![Getting Started 1441](getting-started-1441.png) |

## Measured layout results

All captures were checked with WebDriver DOM metrics:

- `document.documentElement.scrollWidth === document.documentElement.clientWidth`
- `overflow = false` on every page and width above
- no clipped/interactive elements under 44px on Overview
- no `Last Block Found` card on Overview (removed at user request)
- no `Compact bits` / `0x207fffff` text in the rendered UI
- Pool Luck and Est. Rewards values do not overflow at 488/756/1429/1908px CSS
