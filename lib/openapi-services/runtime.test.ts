import { start } from "./runtime"

const mockProject = jest.fn(async () => 1)
jest.mock("@/lib/external-services/openapi/services", () => ({
  projectOpenApiServices: () => mockProject(),
}))

it("shows the stored imports when a host starts", async () => {
  await start()
  expect(mockProject).toHaveBeenCalledTimes(1)
})
