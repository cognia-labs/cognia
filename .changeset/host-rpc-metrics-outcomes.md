---
"cognia-next": patch
---

Host `/metrics` now keeps the latency of completed requests, 202 acknowledgements and errors apart, so fast failures no longer make the completed requests look faster, and refusals are counted by reason: only a full brain bridge counts as saturation, while rate-limited devices and unavailable dependencies are counted separately. `cognia_rpc_saturated_total` is replaced by `cognia_rpc_rejections_total{reason}`, and the old `cognia_rpc_calls_total` / `cognia_rpc_errors_total` counters, which missed most failures, are removed. The base compose suite's observability profile can now scrape the Host: run `./metrics-operator-token.sh` once to create the token that cognia-server and Prometheus share.
