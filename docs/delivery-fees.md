# Shop default delivery fee

`deliveryBaseFee` is the store default used to prefill later New Order drafts.
It is not a minimum fee. Existing stored defaults retain their values, including
an explicit zero. New shop creation keeps its existing default of 3.

The selected shop's session membership includes `deliveryBaseFee` for all
three roles. Full shop settings require `settings.view`, and changing the default
requires `settings.edit`. The former delivery preview route is retired.
[Session and settings contract](shop-team-api.md)

Each order saves its final delivery fee. Order and shop storage contain no distance
or per-kilometre rate fields. [Reviewed order input](order-input.md)
