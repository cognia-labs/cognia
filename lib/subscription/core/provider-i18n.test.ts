import { __resetPluginI18nForTesting, registerPluginI18n } from "@/lib/i18n/plugin-i18n-registry"
import {
  resolveSubscriptionMeterLabel,
  resolveSubscriptionProviderDescription,
  resolveSubscriptionProviderName,
} from "./provider-i18n"

describe("provider-i18n", () => {
  beforeEach(() => {
    __resetPluginI18nForTesting()
  })

  it("resolves plugin provider nameKey and descriptionKey with locale fallback", () => {
    registerPluginI18n({
      pluginId: "acme-sub",
      messages: {
        en: {
          "plugin.acme-sub.providers.plan.name": "Acme Pro Plan",
          "plugin.acme-sub.providers.plan.desc": "Monthly subscription plan",
        },
        "zh-CN": {
          "plugin.acme-sub.providers.plan.name": "Acme 专业套餐",
        },
      },
    })

    const def = {
      pluginId: "acme-sub",
      name: "Fallback Name",
      nameKey: "providers.plan.name",
      description: "Fallback Desc",
      descriptionKey: "providers.plan.desc",
    }

    expect(resolveSubscriptionProviderName(def, "zh-CN")).toBe("Acme 专业套餐")
    expect(resolveSubscriptionProviderDescription(def, "zh-CN")).toBe("Monthly subscription plan")
    expect(resolveSubscriptionProviderName(def, "en")).toBe("Acme Pro Plan")
    expect(
      resolveSubscriptionProviderName(
        { name: "Plain", nameKey: "missing.key", pluginId: "acme-sub" },
        "zh-CN"
      )
    ).toBe("Plain")
  })

  it("resolves meter labels across host next-intl, plugin i18n, literal label, and raw id", () => {
    registerPluginI18n({
      pluginId: "acme-sub",
      messages: {
        en: { "plugin.acme-sub.meter.burst": "Burst Window" },
        "zh-CN": { "plugin.acme-sub.meter.burst": "突发窗口" },
      },
    })

    const hostMessages: Record<string, string> = {
      "subscription.limits.meter.session": "5-hour window",
    }
    const hostTranslator = Object.assign((key: string) => hostMessages[key] ?? key, {
      has: (key: string) => Object.prototype.hasOwnProperty.call(hostMessages, key),
    })

    expect(
      resolveSubscriptionMeterLabel(
        { id: "session", labelKey: "subscription.limits.meter.session" },
        "zh-CN",
        hostTranslator
      )
    ).toBe("5-hour window")

    expect(
      resolveSubscriptionMeterLabel(
        { id: "burst", labelKey: "plugin.acme-sub.meter.burst", label: "Fallback Burst" },
        "zh-CN",
        hostTranslator
      )
    ).toBe("突发窗口")

    expect(
      resolveSubscriptionMeterLabel(
        { id: "burst", labelKey: "meter.burst", label: "Fallback Burst" },
        "en",
        hostTranslator,
        "acme-sub"
      )
    ).toBe("Burst Window")

    expect(
      resolveSubscriptionMeterLabel(
        { id: "pool", labelKey: "plugin.acme-sub.meter.missing", label: "Monthly Pool" },
        "zh-CN",
        hostTranslator
      )
    ).toBe("Monthly Pool")

    expect(resolveSubscriptionMeterLabel({ id: "raw_id" }, "zh-CN", hostTranslator)).toBe("raw_id")
  })
})
