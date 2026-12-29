# Granica outbound estimates

[`pl-granica-waits`](../../feeds/border/pl.jsonc) reads the [Poland to Ukraine table](https://granica.gov.pl/index.php/pl/czasy-oczekiwania/ukraina) every 30 minutes. It covers Medyka (401030), Korczowa (401060) and Hrebenne (303020). Keep passenger cars separate from freight vehicles and combinations above 7,500 kg maximum permissible gross mass. See the [publisher's class restriction](https://granica.gov.pl/index.php/pl/komunikaty/zmiany-organizacyjne-odpraw-pojazdow-w-ruchu-towarowym-w-przejsciach-granicznych-z-ukraina).

A grey or empty cell supplies no observation. A numeric zero is a reading. An explicit suspension closes that queue only. Bus rows and other known crossings help validate the table but contribute no readings.

The [parser](src/formats/granica.ts) accepts one HTML response of at most 2 MB. It matches headers by curated aliases. Unknown or duplicate references, changed class labels, missing rows, invalid waits and uncertain clocks fail the whole parse. Keep HTTP requests in the shared acquisition layer. Do not execute page scripts.

Use the date and crossing update minute in `Europe/Warsaw`. This interpretation follows [Polish time rules](https://eli.gov.pl/api/acts/DU/2022/539/text.html). Reject invalid, missing, ambiguous or future times and any page whose local date differs from the retrieval date. A reading expires two hours after the reported update, even after a successful unchanged poll. Eight daily publications can leave gaps. Static crossings remain available.

## Credit

The catalogue relies on [dataset 1694](https://api.dane.gov.pl/1.4/datasets/1694) for the numerical outbound car and truck estimates. [Publisher documentation](https://granica.gov.pl/index.php/pl/pomoc/us%C5%82uga-sieciowa) describes the same product on the website and service. Resource 19712 describes the interface and grants no blanket rights to the website.

Preserve “Ministerstwo Finansów / Krajowa Administracja Skarbowa; granica.gov.pl; converted to OpenConditions.” with the [licence](https://creativecommons.org/licenses/by/4.0/) and [disclaimer](https://creativecommons.org/licenses/by/4.0/legalcode.en#s5). Retain separate Wikidata CC0 geometry credit and the [revision evidence](src/granica-crossings.ts).
