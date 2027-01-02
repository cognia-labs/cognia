/**
 * Shows the stored imports in the external service catalog once an account is
 * open, on every host that runs conversations or workflows. Calls read the
 * stored import themselves, so nothing waits for this.
 */
export async function start(): Promise<void> {
  const { projectOpenApiServices } = await import("@/lib/external-services/openapi/services")
  await projectOpenApiServices()
}
