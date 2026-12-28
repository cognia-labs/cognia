/**
 * WeChat Official Account's contribution to the vendor-neutral IM framework
 * (ADR-0250 §14, `lib/connectors/vendor-contribution.ts`). Listed in
 * `../_vendors.ts`.
 */

import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"

export const wechatOaContribution: ConnectorVendorContribution = {
  platform: "wechat-oa",
  resumesMultipart: true,
}
