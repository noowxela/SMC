# Month toggles

A viewer clicks `November` or `December` to switch a campaign sentiment chart to that month.

## Sub-features

- `month-cola` switches the CocaCola campaign chart.
- `month-pepsi` switches the Pepsi campaign chart.
- `month-product` switches the product chart.

## How to get to it (user POV)

- Scroll to `Campaign Sentiment Analysis` and click `November` or `December`.

## Driving it with verify-web

- `$V browser goto /mainPage.html`; screenshot `month-01-before`.
- `$V browser click 'button.cola_tsa_data_dec'`; screenshot `month-02-cola-dec`; compare the chart SVG (`$V browser eval "document.querySelectorAll('svg *').length"`).

## Gotchas

- History: `fix decembeer typo` (2020) — check button labels when editing.
- Some charts are static images, not D3; only the month-button charts change.
